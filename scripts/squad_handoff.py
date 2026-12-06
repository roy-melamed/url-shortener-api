"""Inspect an assigned OpenCode turn and keep work-scoped provider holds on this VM."""

import argparse
import json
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
SESSION_DB = Path.home() / ".local/share/opencode/opencode.db"
STATE_DIR = Path.home() / ".local/state/squad-handoffs"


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
    args = parser.parse_args()
    ledger = open_ledger(STATE_DIR)
    try:
        if args.action == "check":
            holds = held_work(ledger, args.work, args.depends_on)
            print(json.dumps({"work": args.work, "held_by": holds}))
            return 2 if holds else 0
        reply = subprocess.run([str(HERDR), "agent", "get", args.agent], capture_output=True,
                               text=True, check=True, timeout=30)
        row = json.loads(reply.stdout)["result"]["agent"]
        if row["name"] != args.agent or row["agent"] != "opencode":
            raise Blocked("assigned pane identity unavailable")
        session = row["agent_session"]["value"]
        source = sqlite3.connect(SESSION_DB.as_uri() + "?mode=ro", uri=True)
        try:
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
