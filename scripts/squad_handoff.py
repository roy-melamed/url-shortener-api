"""Inspect an assigned OpenCode turn and keep work-scoped provider holds on this VM."""

import argparse
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

AGENTS = ("dwight", "jim", "michael", "pam", "ryan")
HERDR = Path.home() / ".local/bin/herdr"


class Blocked(RuntimeError):
    pass


PROJECT = Path(__file__).resolve().parents[1]
SESSION_DB = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "opencode/opencode.db"
STATE_DIR = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "squad-handoffs"


def work_key(value):
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]*-[0-9]+", value):
        raise argparse.ArgumentTypeError("use the canonical Jira issue key")
    return value.upper()


def refusal(finish, kind, code):
    # Only structured terminal fields qualify. A tool result, prompt or display
    # string may legitimately quote a policy error from a different turn.
    for value in (code, finish):
        if isinstance(value, str) and value.lower().replace("_", "-") in {
            "content-filter", "content-policy-violation", "safety", "refusal",
            "prohibited-content", "cyber-policy"
        }:
            return value
    if kind in ("provider.content-filter", "provider.refusal", "provider.safety"):
        return kind
    return None


def inspect_turn(db, agent, session, turn):
    origin = db.execute(
        """SELECT m.seq FROM session_message m JOIN session_v2 s ON s.id=m.session_id
           WHERE m.session_id=? AND m.id=? AND m.type IN ('user','synthetic')
             AND s.agent=? AND s.directory=? AND s.parent_id IS NULL""",
        (session, turn, agent, str(PROJECT)),
    ).fetchone()
    if not origin:
        raise Blocked("request does not belong to the live role and project session")
    rows = db.execute(
        """SELECT id, type, json_extract(data,'$.finish'), json_extract(data,'$.error.type'),
                  coalesce(json_extract(data,'$.error.code'),
                      CASE WHEN json_valid(json_extract(data,'$.error.response.body'))
                           THEN json_extract(json_extract(data,'$.error.response.body'),'$.error.code')
                      END), json_extract(data,'$.outcome')
           FROM session_message WHERE session_id=? AND seq>? ORDER BY seq""",
        (session, origin[0]),
    )
    for message, typ, finish, kind, code, outcome in rows:
        if typ in ("user", "synthetic"):
            return {"outcome": "unconfirmed"}
        if typ in ("assistant", "idle"):
            reason = refusal(finish, kind, code)
            if reason:
                return {"outcome": "provider-refusal", "reason": reason, "evidence": message}
        if typ == "idle":
            return {"outcome": "settled" if outcome == "succeeded" else "other-stop",
                    "evidence": message}
    return {"outcome": "pending"}


def open_ledger(directory):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(directory / "holds.sqlite")
    db.execute("""CREATE TABLE IF NOT EXISTS holds (
        session TEXT NOT NULL, turn TEXT NOT NULL, work TEXT NOT NULL, agent TEXT NOT NULL,
        pane TEXT NOT NULL, evidence TEXT NOT NULL, reason TEXT NOT NULL,
        recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(session, turn))""")
    db.execute("""CREATE TABLE IF NOT EXISTS handoffs (
        work TEXT NOT NULL, worker TEXT NOT NULL, operation TEXT NOT NULL,
        sender_session TEXT NOT NULL, sender_pane TEXT NOT NULL, sender_call TEXT NOT NULL,
        job TEXT NOT NULL UNIQUE, worker_session TEXT NOT NULL, worker_turn TEXT,
        followup TEXT, outcome TEXT NOT NULL DEFAULT 'arming',
        PRIMARY KEY(work, worker, operation))""")
    return db


def observe(source, ledger, agent, pane, session, turn, work):
    result = inspect_turn(source, agent, session, turn)
    if result["outcome"] == "provider-refusal":
        with ledger:
            inserted = ledger.execute(
                """INSERT INTO holds(session,turn,work,agent,pane,evidence,reason)
                   VALUES(?,?,?,?,?,?,?) ON CONFLICT(session,turn) DO NOTHING""",
                (session, turn, work, agent, pane, result["evidence"], result["reason"]),
            )
            if not inserted.rowcount:
                original, = ledger.execute(
                    "SELECT work FROM holds WHERE session=? AND turn=?", (session, turn)
                ).fetchone()
                if original != work:
                    raise Blocked(f"this refusal is already attributed to {original}")
            result["recorded"] = bool(inserted.rowcount)
    return dict(result, work=work, agent=agent, session=session, turn=turn, pane=pane)


def monitor(source, ledger, agent, pane, session, turn, work, wait_seconds):
    deadline = time.monotonic() + wait_seconds
    while True:
        result = observe(source, ledger, agent, pane, session, turn, work)
        remaining = deadline - time.monotonic()
        if result["outcome"] != "pending" or remaining <= 0:
            return result
        time.sleep(min(2, remaining))


def held_work(ledger, work, dependencies):
    keys = [work, *dependencies]
    slots = ",".join("?" for _ in keys)
    return [r[0] for r in ledger.execute(
        f"SELECT DISTINCT work FROM holds WHERE work IN ({slots}) ORDER BY work", keys
    )]


def assigned(role):
    reply = subprocess.run([str(HERDR), "agent", "get", role], capture_output=True,
                           text=True, check=True, timeout=30)
    row = json.loads(reply.stdout)["result"]["agent"]
    if row["name"] != role or row["agent"] != "opencode":
        raise Blocked("assigned pane identity unavailable")
    return row


def shell_job(source, session):
    # The documented exec invocation retains the shell PID. OpenCode publishes
    # it together with the job ID when the shell tool enters background mode.
    since = int(time.time() * 1000) - 30000
    deadline = time.monotonic() + 10
    while True:
        rows = source.execute("""
            SELECT p.message_id,json_extract(p.data,'$.state.metadata.shellID')
            FROM session_part p JOIN session_v2 s ON s.id=p.session_id
            WHERE p.session_id=? AND s.agent='michael' AND s.directory=? AND s.parent_id IS NULL
              AND p.type='tool' AND p.time_updated>=? AND json_extract(p.data,'$.name')='shell'
              AND json_extract(p.data,'$.state.input.background')=1
              AND json_extract(p.data,'$.state.metadata.pid')=?
        """, (session, str(PROJECT), since, os.getpid())).fetchall()
        if len(rows) == 1 and rows[0][1]:
            return rows[0]
        if len(rows) > 1 or time.monotonic() >= deadline:
            raise Blocked("could not bind this process to one Michael background shell job")
        time.sleep(0.1)


def follow(source, ledger, job):
    work, sender, pane, call = ledger.execute(
        "SELECT work,sender_session,sender_pane,sender_call FROM handoffs WHERE job=?", (job,)
    ).fetchone()
    start, = source.execute("SELECT seq FROM session_message WHERE session_id=? AND id=?",
                            (sender, call)).fetchone()
    with ledger:
        ledger.execute("UPDATE handoffs SET outcome='armed' WHERE job=? AND outcome='arming'", (job,))
    # A background result is emitted after the dispatch process exits. This
    # process has its own session and no inherited shell pipes.
    while True:
        if not SESSION_DB.is_file():
            raise Blocked("OpenCode session database is unavailable")
        row = source.execute("""
            SELECT id FROM session_message WHERE session_id=? AND seq>? AND type='synthetic'
              AND json_extract(data,'$.metadata.source')='shell'
              AND json_extract(data,'$.metadata.jobID')=?
              AND json_extract(data,'$.metadata.shellID')=? ORDER BY seq LIMIT 1
        """, (sender, start, job, job)).fetchone()
        if row:
            break
        time.sleep(1)
    turn = row[0]
    with ledger:
        ledger.execute("UPDATE handoffs SET followup=? WHERE job=?", (turn, job))
    while True:
        if not SESSION_DB.is_file():
            raise Blocked("OpenCode session database is unavailable")
        result = observe(source, ledger, "michael", pane, sender, turn, work)
        if result["outcome"] != "pending":
            with ledger:
                ledger.execute("UPDATE handoffs SET outcome=? WHERE job=?", (result["outcome"], job))
            return
        time.sleep(1)


def dispatch(source, ledger, args):
    prompt = sys.stdin.read().strip()
    if not prompt or args.timeout_ms <= 0:
        raise Blocked("dispatch requires a worker assignment and a positive timeout")
    sender = assigned("michael")
    worker = assigned(args.worker)
    sender_id = sender["agent_session"]["value"]
    worker_id = worker["agent_session"]["value"]
    call, job = shell_job(source, sender_id)
    if not source.execute("""
        SELECT 1 FROM session_v2 WHERE id=? AND agent=? AND directory=? AND parent_id IS NULL
    """, (worker_id, args.worker, str(PROJECT))).fetchone():
        raise Blocked("worker session identity mismatch")
    if worker["agent_status"] not in ("idle", "done"):
        raise Blocked("worker pane is unavailable")
    with ledger:
        ledger.execute("BEGIN IMMEDIATE")
        if held_work(ledger, args.work, args.depends_on):
            raise Blocked("work or prerequisite is on hold")
        saved = ledger.execute("""
            INSERT INTO handoffs(work,worker,operation,sender_session,sender_pane,sender_call,
                                 job,worker_session) VALUES(?,?,?,?,?,?,?,?)
            ON CONFLICT(work,worker,operation) DO NOTHING
        """, (args.work, args.worker, args.operation, sender_id, sender["pane_id"], call,
              job, worker_id))
        if not saved.rowcount:
            raise Blocked("handoff already reserved; inspect its existing receipt")
    observer = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "_follow", job],
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, start_new_session=True)
    deadline = time.monotonic() + 10
    while ledger.execute("SELECT outcome FROM handoffs WHERE job=?", (job,)).fetchone()[0] != "armed":
        if observer.poll() is not None or time.monotonic() >= deadline:
            raise Blocked("follow-up observer failed to arm; no assignment submitted")
        time.sleep(0.05)
    current = assigned(args.worker)
    if (current["pane_id"] != worker["pane_id"] or current["agent_session"]["value"] != worker_id
            or current["agent_status"] not in ("idle", "done")):
        raise Blocked("worker binding or availability changed; no assignment submitted")
    marker = f"[squad handoff {job}]"
    assignment = f"{prompt}\n\n{marker}"
    # A failed or ambiguous submission keeps its reservation. Never resend.
    reply = subprocess.run([str(HERDR), "agent", "prompt", worker["pane_id"], assignment,
                            "--wait", "--timeout", str(args.timeout_ms)],
                           capture_output=True, timeout=args.timeout_ms / 1000 + 10)
    receipt = source.execute("""
        SELECT id FROM session_message WHERE session_id=? AND type='user'
          AND rtrim(replace(json_extract(data,'$.text'),char(13),''),char(32,9,10))=?
        ORDER BY seq LIMIT 1
    """, (worker_id, assignment)).fetchone()
    if not receipt:
        raise Blocked("delivery unconfirmed; inspect the reserved handoff")
    with ledger:
        ledger.execute("UPDATE handoffs SET worker_turn=? WHERE job=?", (receipt[0], job))
    result = observe(source, ledger, args.worker, worker["pane_id"], worker_id, receipt[0], args.work)
    print(json.dumps(dict(result, sender_session=sender_id, sender_call=call, job=job)))
    return 0 if reply.returncode == 0 and result["outcome"] == "settled" else 2


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    record = commands.add_parser("observe", help="inspect an exact user or background-result turn")
    record.add_argument("agent", choices=sorted(AGENTS))
    record.add_argument("work", type=work_key)
    record.add_argument("turn", help="OpenCode initiating message ID")
    record.add_argument("--wait-seconds", type=int, default=0,
                        help="observe this bound turn outside the model until it settles or times out")
    check = commands.add_parser("check", help="check a candidate and its prerequisites for holds")
    check.add_argument("work", type=work_key)
    check.add_argument("--depends-on", type=work_key, action="append", default=[])
    send = commands.add_parser("dispatch", help="submit a worker handoff and arm follow-up observation")
    send.add_argument("work", type=work_key)
    send.add_argument("worker", choices=[role for role in AGENTS if role != "michael"])
    send.add_argument("operation", help="stable stage and revision for this assignment")
    send.add_argument("--depends-on", type=work_key, action="append", default=[])
    send.add_argument("--timeout-ms", type=int, default=300000)
    watcher = commands.add_parser("_follow", help=argparse.SUPPRESS)
    watcher.add_argument("job")
    args = parser.parse_args()
    ledger = open_ledger(STATE_DIR)
    try:
        if args.action == "check":
            holds = held_work(ledger, args.work, args.depends_on)
            print(json.dumps({"work": args.work, "held_by": holds}))
            return 2 if holds else 0
        source = sqlite3.connect(SESSION_DB.as_uri() + "?mode=ro", uri=True)
        try:
            if args.action == "dispatch":
                return dispatch(source, ledger, args)
            if args.action == "_follow":
                try:
                    follow(source, ledger, args.job)
                except Exception:
                    with ledger:
                        ledger.execute("UPDATE handoffs SET outcome='observer-error' WHERE job=?", (args.job,))
                    raise
                return 0
            row = assigned(args.agent)
            session = row["agent_session"]["value"]
            result = monitor(source, ledger, args.agent, row["pane_id"], session,
                             args.turn, args.work, args.wait_seconds)
        finally:
            source.close()
        print(json.dumps(result))
        return 0 if result["outcome"] == "settled" else 2
    finally:
        ledger.close()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (Blocked, sqlite3.Error, OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"handoff inspection unavailable: {error}")
