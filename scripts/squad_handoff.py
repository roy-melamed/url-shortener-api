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
WORKERS = tuple(role for role in AGENTS if role != "michael")
HERDR = Path.home() / ".local/bin/herdr"


class Blocked(RuntimeError):
    pass


PROJECT = Path(__file__).resolve().parents[1]
SESSION_DB = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "opencode/opencode.db"
STATE_DIR = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "squad-handoffs"


def work_key(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]*-[0-9]+", value):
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
        sender_outcome TEXT, worker_start INTEGER, worker_pane TEXT, assignment TEXT, cli_status INTEGER,
        reconcile_epoch INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(work, operation))""")
    db.execute("""CREATE TABLE IF NOT EXISTS continuations (
        trigger_job TEXT PRIMARY KEY, job TEXT NOT NULL UNIQUE, worker_pane TEXT NOT NULL,
        ready_until REAL NOT NULL, assignment TEXT NOT NULL)""")
    columns = {row[1] for row in db.execute("PRAGMA table_info(handoffs)")}
    if not {"sender_outcome", "worker_start", "worker_pane", "assignment",
            "cli_status", "reconcile_epoch"} <= columns:
        db.close()
        raise Blocked("unsupported handoff ledger schema; no automatic migration")
    primary = [row[1] for row in sorted(db.execute("PRAGMA table_info(handoffs)"),
                                      key=lambda row: row[5]) if row[5]]
    if primary != ["work", "operation"]:
        db.close()
        raise Blocked("unsupported handoff ledger key; no automatic migration")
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


def ready_worker(source, role):
    row = assigned(role)
    session = row["agent_session"]["value"]
    if not source.execute("""
        SELECT 1 FROM session_v2 WHERE id=? AND agent=? AND directory=? AND parent_id IS NULL
    """, (session, role, str(PROJECT))).fetchone():
        raise Blocked("worker session identity mismatch")
    latest = source.execute("""
        SELECT type FROM session_message WHERE session_id=? AND type IN ('user','synthetic','assistant','idle')
        ORDER BY seq DESC LIMIT 1
    """, (session,)).fetchone()
    if row["agent_status"] not in ("idle", "done") or latest not in (None, ("idle",)):
        raise Blocked("worker pane is unavailable")
    return row["pane_id"], session


def independent_assignment(path, trigger_work, trigger_dependencies):
    plan = json.loads(path.read_text())
    required = {"work", "worker", "operation", "depends_on", "prompt", "completion_marker"}
    if not isinstance(plan, dict) or set(plan) != required or not isinstance(plan["depends_on"], list):
        raise Blocked("independent assignment must provide work, worker, operation, depends_on, prompt and completion_marker")
    for key in required - {"depends_on"}:
        if not isinstance(plan[key], str) or not plan[key].strip():
            raise Blocked(f"independent assignment requires a nonempty {key}")
        plan[key] = plan[key].strip()
    plan["work"] = work_key(plan["work"])
    plan["depends_on"] = [work_key(key) for key in plan["depends_on"]]
    if plan["worker"] not in WORKERS or "\n" in plan["completion_marker"]:
        raise Blocked("independent assignment needs a squad worker and a single-line completion marker")
    if (plan["work"] in {trigger_work, *trigger_dependencies}
            or trigger_work in plan["depends_on"] or plan["work"] in plan["depends_on"]):
        raise Blocked("continuation must be independent of the triggering work and its prerequisites")
    return plan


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


def reserve(ledger, work, worker, operation, sender, call, job, worker_id, outcome):
    # Work/operation remains reserved across roles and restarts, including
    # withheld or uncertain submissions; reassignment requires a separate,
    # explicitly authorized disposition which this fixture does not provide.
    saved = ledger.execute("""
        INSERT INTO handoffs(work,worker,operation,sender_session,sender_pane,sender_call,
                             job,worker_session,outcome) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(work,operation) DO NOTHING
    """, (work, worker, operation, sender["agent_session"]["value"], sender["pane_id"], call,
          job, worker_id, outcome))
    if not saved.rowcount:
        raise Blocked("handoff already reserved; inspect its existing receipt")


def submit(source, ledger, work, role, binding, job, prompt, timeout_ms):
    pane, session = binding
    if ready_worker(source, role) != binding:
        raise Blocked("worker binding changed; no assignment submitted")
    start, = source.execute("SELECT coalesce(max(seq),0) FROM session_message WHERE session_id=?",
                            (session,)).fetchone()
    assignment = f"{prompt}\n\n[squad handoff {job}]"
    with ledger:
        updated = ledger.execute(
            "UPDATE handoffs SET worker_start=?,worker_pane=?,assignment=?,outcome='unconfirmed' "
            "WHERE job=? AND worker_session=? AND worker_start IS NULL",
            (start, pane, assignment, job, session))
        if updated.rowcount != 1:
            raise Blocked("handoff already submitted or identity mismatch")
    # A failed or ambiguous submission keeps its reservation. Never resend.
    try:
        reply = subprocess.run([str(HERDR), "agent", "prompt", pane, assignment,
                                "--wait", "--timeout", str(timeout_ms)], capture_output=True,
                               timeout=timeout_ms / 1000 + 10)
    except (subprocess.SubprocessError, OSError):
        reconcile_worker(source, ledger, job)
        raise Blocked("submission outcome uncertain; inspect the reserved handoff") from None
    with ledger:
        ledger.execute("UPDATE handoffs SET cli_status=? WHERE job=?", (reply.returncode, job))
    result = reconcile_worker(source, ledger, job, wait_seconds=3)
    return reply.returncode, result


def reconcile_worker(source, ledger, job, wait_seconds=0):
    """Observe only the original submitted worker turn; never submit again."""
    with ledger:
        ledger.execute("BEGIN IMMEDIATE")
        row = ledger.execute(
            "SELECT work,worker,worker_session,worker_start,assignment,worker_turn,worker_pane "
            "FROM handoffs WHERE job=?", (job,)).fetchone()
        if not row:
            raise Blocked("unknown handoff")
        work, role, session, start, assignment, recorded, pane = row
        if start is None or assignment is None:
            raise Blocked("no durable submission identity")
        ledger.execute(
            "UPDATE handoffs SET reconcile_epoch=reconcile_epoch+1,outcome='unconfirmed' WHERE job=?",
            (job,))
        epoch, = ledger.execute("SELECT reconcile_epoch FROM handoffs WHERE job=?", (job,)).fetchone()

    def matching_receipts():
        return source.execute("""
            SELECT id FROM session_message WHERE session_id=? AND seq>? AND type='user'
              AND rtrim(replace(json_extract(data,'$.text'),char(13),''),char(32,9,10))=?
        """, (session, start, assignment)).fetchall()

    # Preliminary observation may wait, but never publishes or records a hold.
    receipts = matching_receipts()
    if len(receipts) == 1 and (recorded is None or receipts[0][0] == recorded):
        turn = receipts[0][0]
        deadline = time.monotonic() + wait_seconds
        while True:
            observed = inspect_turn(source, role, session, turn)
            remaining = deadline - time.monotonic()
            if observed["outcome"] != "pending" or remaining <= 0:
                break
            time.sleep(min(2, remaining))

    # Serialize publication, fence older observations, and independently
    # re-read both cardinality and terminal evidence immediately before write.
    with ledger:
        ledger.execute("BEGIN IMMEDIATE")
        current = ledger.execute(
            "SELECT reconcile_epoch,worker_turn,outcome FROM handoffs WHERE job=?", (job,)
        ).fetchone()
        if current is None:
            raise Blocked("unknown handoff")
        if current[0] != epoch:
            # A newer observer owns publication; its outcome is not this
            # caller's independently verified receipt and terminal evidence.
            return {"outcome": "superseded"}
        receipts = matching_receipts()
        if len(receipts) != 1 or (current[1] is not None and receipts[0][0] != current[1]):
            ledger.execute("UPDATE handoffs SET outcome='unconfirmed' WHERE job=?", (job,))
            return {"outcome": "unconfirmed"}
        turn = receipts[0][0]
        result = inspect_turn(source, role, session, turn)
        if matching_receipts() != [(turn,)]:
            ledger.execute("UPDATE handoffs SET outcome='unconfirmed' WHERE job=?", (job,))
            return {"outcome": "unconfirmed"}
        if result["outcome"] == "provider-refusal":
            inserted = ledger.execute(
                """INSERT INTO holds(session,turn,work,agent,pane,evidence,reason)
                   VALUES(?,?,?,?,?,?,?) ON CONFLICT(session,turn) DO NOTHING""",
                (session, turn, work, role, pane, result["evidence"], result["reason"]),
            )
            if not inserted.rowcount:
                original, = ledger.execute(
                    "SELECT work FROM holds WHERE session=? AND turn=?", (session, turn)
                ).fetchone()
                if original != work:
                    raise Blocked(f"this refusal is already attributed to {original}")
            result["recorded"] = bool(inserted.rowcount)
        ledger.execute("UPDATE handoffs SET worker_turn=?,outcome=? WHERE job=? AND reconcile_epoch=?",
                       (turn, result["outcome"], job, epoch))
        return dict(result, work=work, agent=role, session=session, turn=turn, pane=pane)


def has_final_marker(source, session, turn, idle, marker):
    # The marker must be in the final assistant response before the successful
    # idle record, not in the request or an intermediate tool call.
    last = source.execute("""
        SELECT id,json_extract(data,'$.finish') FROM session_message WHERE session_id=? AND type='assistant'
          AND seq BETWEEN (SELECT seq FROM session_message WHERE session_id=? AND id=?)
                      AND (SELECT seq FROM session_message WHERE session_id=? AND id=?)
        ORDER BY seq DESC LIMIT 1
    """, (session, session, turn, session, idle)).fetchone()
    if not last or last[1] != "stop":
        return False
    parts = source.execute("""
        SELECT json_extract(data,'$.text') FROM session_part
        WHERE session_id=? AND type='text' AND message_id=? ORDER BY ordinal
    """, (session, last[0])).fetchall()
    text = "".join(part for part, in parts if isinstance(part, str)).strip()
    return bool(text) and text.splitlines()[-1].strip() == marker


def continue_independent(source, ledger, trigger_job, followup, timeout_ms):
    with ledger:
        ledger.execute("BEGIN IMMEDIATE")
        row = ledger.execute("""
            SELECT c.job,c.worker_pane,c.ready_until,c.assignment,h.worker_session
            FROM continuations c JOIN handoffs h ON h.job=c.job
            WHERE c.trigger_job=? AND h.outcome='queued'
        """, (trigger_job,)).fetchone()
        if not row:
            return
        job, pane, ready_until, assignment, session = row
        # The current pane-only transport cannot atomically enforce session,
        # expiry, holds and a verified transitive dependency closure at send.
        # Never submit a detached continuation until such a boundary exists.
        ledger.execute("UPDATE handoffs SET outcome='withheld',followup=? WHERE job=?",
                       (followup, job))


def follow(source, ledger, job, timeout_ms):
    work, sender, pane, call = ledger.execute(
        "SELECT work,sender_session,sender_pane,sender_call FROM handoffs WHERE job=?", (job,)
    ).fetchone()
    start, = source.execute("SELECT seq FROM session_message WHERE session_id=? AND id=?",
                            (sender, call)).fetchone()
    with ledger:
        armed = ledger.execute("UPDATE handoffs SET outcome='armed' WHERE job=? AND outcome='arming'", (job,))
        if not armed.rowcount:
            return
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
                ledger.execute("UPDATE handoffs SET sender_outcome=? WHERE job=?",
                               (result["outcome"], job))
            if result["outcome"] == "provider-refusal":
                continue_independent(source, ledger, job, turn, timeout_ms)
            else:
                with ledger:
                    ledger.execute("""
                        UPDATE handoffs SET outcome='withheld' WHERE outcome='queued'
                          AND job=(SELECT job FROM continuations WHERE trigger_job=?)
                    """, (job,))
            return
        time.sleep(1)


def dispatch(source, ledger, args):
    prompt = sys.stdin.read().strip()
    if not prompt or args.timeout_ms <= 0:
        raise Blocked("dispatch requires a worker assignment and a positive timeout")
    sender = assigned("michael")
    sender_id = sender["agent_session"]["value"]
    call, job = shell_job(source, sender_id)
    binding = ready_worker(source, args.worker)
    plan = None
    if args.on_refusal:
        plan = independent_assignment(args.on_refusal, args.work, args.depends_on)
        next_pane, next_session = ready_worker(source, plan["worker"])
    with ledger:
        ledger.execute("BEGIN IMMEDIATE")
        if held_work(ledger, args.work, args.depends_on):
            raise Blocked("work or prerequisite is on hold")
        reserve(ledger, args.work, args.worker, args.operation, sender, call, job, binding[1], "arming")
        if plan:
            if held_work(ledger, plan["work"], plan["depends_on"]):
                raise Blocked("independent work or prerequisite is on hold")
            next_job = f"independent:{job}"
            reserve(ledger, plan["work"], plan["worker"], plan["operation"], sender, call,
                    next_job, next_session, "queued")
            ledger.execute("INSERT INTO continuations VALUES(?,?,?,?,?)",
                           (job, next_job, next_pane, time.time() + args.timeout_ms / 1000 + 300,
                            json.dumps(plan)))
    observer = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "_follow", job, str(args.timeout_ms)],
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, start_new_session=True)
    deadline = time.monotonic() + 10
    while ledger.execute("SELECT outcome FROM handoffs WHERE job=?", (job,)).fetchone()[0] != "armed":
        if observer.poll() is not None or time.monotonic() >= deadline:
            raise Blocked("follow-up observer failed to arm; no assignment submitted")
        time.sleep(0.05)
    code, result = submit(source, ledger, args.work, args.worker, binding, job, prompt, args.timeout_ms)
    print(json.dumps(dict(result, sender_session=sender_id, sender_call=call, job=job)))
    return 0 if code == 0 and evidenced_settlement(
        result, args.work, args.worker, binding[1]) else 2


def evidenced_settlement(result, work, worker, session):
    """A CLI success requires this call's exact receipt and terminal evidence."""
    return (type(result) is dict and result.get("outcome") == "settled"
            and result.get("work") == work and result.get("agent") == worker
            and result.get("session") == session
            and all(isinstance(result.get(key), str) and bool(result[key].strip())
                    for key in ("turn", "evidence")))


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
    send.add_argument("worker", choices=WORKERS)
    send.add_argument("operation", help="stable stage and revision for this assignment")
    send.add_argument("--depends-on", type=work_key, action="append", default=[])
    send.add_argument("--timeout-ms", type=int, default=300000)
    send.add_argument("--on-refusal", type=Path, help="JSON for one verified independent assignment")
    watcher = commands.add_parser("_follow", help=argparse.SUPPRESS)
    watcher.add_argument("job")
    watcher.add_argument("timeout_ms", type=int)
    reconcile = commands.add_parser("reconcile", help="read back the original worker receipt without resubmission")
    reconcile.add_argument("job")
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
                    follow(source, ledger, args.job, args.timeout_ms)
                except Exception:
                    with ledger:
                        ledger.execute("UPDATE handoffs SET outcome='observer-error' WHERE job=? AND outcome='armed'",
                                       (args.job,))
                    raise
                return 0
            if args.action == "reconcile":
                result = reconcile_worker(source, ledger, args.job)
                print(json.dumps(result))
                identity = ledger.execute(
                    "SELECT work,worker,worker_session FROM handoffs WHERE job=?", (args.job,)
                ).fetchone()
                return 0 if identity and evidenced_settlement(result, *identity) else 2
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
    except (Blocked, argparse.ArgumentTypeError, sqlite3.Error, OSError, KeyError, TypeError,
            ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"handoff inspection unavailable: {error}")
