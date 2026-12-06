"""VM integration: real Herdr server, CLI and PTYs; isolated synthetic OpenCode records."""

import hashlib
import json
import os
import select
import shlex
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import tty
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "scripts/squad_handoff.py"
HERDR = Path.home() / ".local/bin/herdr"


def until(probe, timeout=12):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        result = probe()
        if result:
            return result
        time.sleep(0.05)
    raise AssertionError(f"timed out waiting for {probe}")


def message(db, session, mid, typ, **data):
    db.execute("INSERT INTO session_message(session_id,id,type,data) VALUES(?,?,?,?)",
               (session, mid, typ, json.dumps(data)))


def worker(role, directory):
    """Read actual PTY submissions and publish the worker's durable turn."""
    tty.setraw(sys.stdin.fileno())
    print("\x1b[?2004h", end="", flush=True)
    directory = Path(directory)
    db = sqlite3.connect(directory / "data/opencode/opencode.db", isolation_level=None)
    (directory / (role + ".ready")).touch()
    session = "ses_" + role
    pending = b""
    count = 0
    while True:
        if not select.select([sys.stdin], [], [], 30)[0]:
            continue
        pending += os.read(sys.stdin.fileno(), 65536)
        if b"[squad handoff " not in pending or not pending.endswith((b"\r", b"\n")):
            continue
        text = pending.replace(b"\x1b[200~", b"").replace(b"\x1b[201~", b"").decode()
        text = text.strip().replace("\r\n", "\n").replace("\r", "\n")
        pending = b""
        count += 1
        message(db, session, f"req_{role}_{count}", "user", text=text + " ")
        report = [str(HERDR), "pane", "report-agent", os.environ["HERDR_PANE_ID"],
                  "--source", "herdr:opencode", "--agent", "opencode", "--agent-session-id", session]
        subprocess.run([*report, "--seq", str(10 * count), "--state", "working"], check=True)
        if role == "pam":
            # Perform the fixture assignment and leave independently verifiable evidence.
            if not text.startswith("Hash independent-input into independent-result."):
                raise AssertionError("wrong independent assignment")
            ledger_path = directory / "state/squad-handoffs/holds.sqlite"
            with sqlite3.connect(ledger_path.as_uri() + "?mode=ro", uri=True) as ledger:
                hold = ledger.execute("SELECT work,turn FROM holds").fetchall()
            if hold != [("FIX-1", "follow_sh_affected")]:
                raise AssertionError("worker received the assignment before the affected hold was durable")
            digest = hashlib.sha256((directory / "independent-input").read_bytes()).hexdigest()
            with (directory / "independent-result").open("x") as result:
                result.write(digest + "\n")
            db.execute("INSERT INTO session_part VALUES(?,?,?,?,?,?)",
                       (session, f"result_{role}_{count}", "text", int(time.time()*1000), 0,
                        json.dumps({"text": "Verified fixture digest.\nFIX_2_COMPLETE"})))
        message(db, session, f"result_{role}_{count}", "assistant", finish="stop")
        message(db, session, f"idle_{role}_{count}", "idle", outcome="succeeded")
        subprocess.run([*report, "--seq", str(10 * count + 1), "--state", "idle"], check=True)


@unittest.skipUnless(HERDR.is_file(), "requires the VM Herdr binary")
class VMHandoff(unittest.TestCase):
    def test_sender_refusal_holds_affected_work_and_starts_independent_work_once(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        env = dict(os.environ, XDG_CONFIG_HOME=str(root / "config"), XDG_DATA_HOME=str(root / "data"),
                   XDG_STATE_HOME=str(root / "state"), HERDR_SOCKET_PATH=str(root / "config/herdr/herdr.sock"))
        fixture_input = b"an independent VM assignment\n"
        (root / "independent-input").write_bytes(fixture_input)
        plan = root / "independent.json"
        plan.write_text(json.dumps({
            "work": "FIX-2", "worker": "pam", "operation": "review-v1", "depends_on": [],
            "prompt": "Hash independent-input into independent-result. Finish with FIX_2_COMPLETE.",
            "completion_marker": "FIX_2_COMPLETE",
        }))
        database = root / "data/opencode/opencode.db"
        database.parent.mkdir(parents=True)
        db = sqlite3.connect(database, isolation_level=None)
        self.addCleanup(db.close)
        db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE session_v2(id,agent,directory,parent_id);
            CREATE TABLE session_message(seq INTEGER PRIMARY KEY,id UNIQUE,session_id,type,data);
            CREATE TABLE session_part(session_id,message_id,type,time_updated,ordinal,data);
        """)
        server = subprocess.Popen([HERDR, "server"], env=env, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        def stop():
            server.terminate()
            server.wait(timeout=10)
        self.addCleanup(stop)
        until(lambda: Path(env["HERDR_SOCKET_PATH"]).is_socket())

        def herdr(*args):
            return subprocess.check_output([HERDR, *args], env=env, text=True, timeout=8)

        # Herdr detects the foreground executable name. Each fixture is a
        # terminal reader that never contacts a provider or a live squad session.
        shutil.copy2(sys.executable, root / "opencode")
        panes = {}
        for role in ("michael", "ryan", "pam"):
            sid = "ses_" + role
            db.execute("INSERT INTO session_v2 VALUES(?,?,?,NULL)", (sid, role, str(ROOT)))
            pane = json.loads(herdr("workspace", "create", "--cwd", str(root)))["result"]["root_pane"]["pane_id"]
            panes[role] = pane
            herdr("pane", "run", pane, "exec " + shlex.join([
                str(root / "opencode"), str(Path(__file__).resolve()), "worker", role, str(root)]))
            until(lambda: (root / (role + ".ready")).exists())
            until(lambda: any(row["pane_id"] == pane for row in
                              json.loads(herdr("agent", "list"))["result"]["agents"]))
            opts = [pane, "--source", "herdr:opencode", "--agent", "opencode", "--agent-session-id", sid]
            herdr("pane", "report-agent-session", *opts, "--session-start-source", "select")
            herdr("pane", "report-agent", *opts, "--seq", "1", "--state", "idle")
            herdr("agent", "rename", pane, role)

        def launch(work, role, job, *flags):
            # Supply the same background shell-part fields as OpenCode v2.
            cmd = shlex.join([sys.executable, str(CLI), "dispatch", work, role, "review-v1",
                              "--timeout-ms", "30000", *flags])
            process = subprocess.Popen(["bash", "-c", "exec " + cmd], env=env, stdin=subprocess.PIPE,
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            process.stdin.write("Complete the local fixture check.\n")
            process.stdin.close()
            process.stdin = None
            call = "call_" + job
            message(db, "ses_michael", call, "assistant", finish="tool-calls")
            part = {"name": "shell", "state": {"input": {"background": True, "command": "exec " + cmd},
                    "metadata": {"pid": process.pid, "shellID": job}}}
            db.execute("INSERT INTO session_part VALUES(?,?,?,?,?,?)",
                       ("ses_michael", call, "tool", int(time.time()*1000), 0, json.dumps(part)))
            return process

        def completed(process):
            out, err = process.communicate(timeout=20)
            self.assertEqual(process.returncode, 0, err + out)
            self.assertEqual(json.loads(out)["outcome"], "settled")

        def returned(job, suffix=""):
            message(db, "ses_michael", "follow_" + job + suffix, "synthetic",
                     metadata={"source": "shell", "jobID": job, "shellID": job, "state": "completed"})

        def received(role):
            return db.execute("""
                SELECT id,seq FROM session_message WHERE session_id=? AND type='user' ORDER BY seq
            """, ("ses_" + role,)).fetchall()

        completed(launch("FIX-1", "ryan", "sh_affected", "--on-refusal", str(plan)))
        duplicate = launch("FIX-1", "ryan", "sh_duplicate")
        _, err = duplicate.communicate(timeout=15)
        self.assertNotEqual(duplicate.returncode, 0)
        self.assertIn("already reserved", err)

        ledger = sqlite3.connect(root / "state/squad-handoffs/holds.sqlite", isolation_level=None)
        self.addCleanup(ledger.close)
        independent = lambda: ledger.execute("""
            SELECT outcome,worker_session,worker_turn,followup FROM handoffs WHERE work='FIX-2'
        """).fetchone()
        self.assertEqual(independent(), ("queued", "ses_pam", None, None))
        self.assertEqual(received("pam"), [])
        self.assertFalse((root / "independent-result").exists())

        returned("sh_unrelated")
        message(db, "ses_michael", "idle_unrelated", "idle", outcome="succeeded")
        returned("sh_affected")
        herdr("pane", "report-agent", panes["michael"], "--source", "herdr:opencode",
              "--agent", "opencode", "--agent-session-id", "ses_michael", "--seq", "3", "--state", "blocked")
        self.assertEqual(json.loads(herdr("agent", "get", "michael"))["result"]["agent"]["agent_status"], "blocked")
        error = {"type": "provider.content-filter"}
        message(db, "ses_michael", "error_followup", "assistant", finish="error", error=error)
        message(db, "ses_michael", "idle_failed", "idle", outcome="failed", error=error)
        message(db, "ses_michael", "idle_repeated", "idle", outcome="failed", error=error)
        returned("sh_affected", "_duplicate")
        # After the fixture delivers terminal events, the test only reads.
        until(lambda: independent()[0] != "queued" and independent()[0] != "submitting")
        self.assertEqual(independent(), ("settled", "ses_pam", "req_pam_1", "follow_sh_affected"))
        self.assertEqual(json.loads(herdr("agent", "get", "michael"))["result"]["agent"]["agent_status"], "blocked")
        self.assertEqual(received("michael"), [])
        error_seq, = db.execute("SELECT seq FROM session_message WHERE id='error_followup'").fetchone()
        self.assertEqual(len(received("pam")), 1)
        self.assertGreater(received("pam")[0][1], error_seq)
        self.assertEqual([turn for turn, _ in received("ryan")], ["req_ryan_1"])
        self.assertEqual((root / "independent-result").read_text(), hashlib.sha256(fixture_input).hexdigest() + "\n")
        holds = ledger.execute("SELECT work,session,turn,evidence FROM holds").fetchall()
        self.assertEqual(holds, [("FIX-1", "ses_michael", "follow_sh_affected", "error_followup")])
        self.assertEqual(ledger.execute("""
            SELECT worker_session,worker_turn,followup,outcome FROM handoffs WHERE job='sh_affected'
        """).fetchone(), ("ses_ryan", "req_ryan_1", "follow_sh_affected", "provider-refusal"))

        for key, flags, expected in (("FIX-1", [], 2), ("FIX-3", ["--depends-on", "FIX-1"], 2),
                                     ("FIX-2", [], 0)):
            check = subprocess.run([sys.executable, CLI, "check", key, *flags], env=env,
                                   capture_output=True, text=True)
            self.assertEqual(check.returncode, expected, check.stdout + check.stderr)
            self.assertEqual(json.loads(check.stdout)["held_by"], ["FIX-1"] if expected else [])
        print("VM evidence: Michael blocked; FIX-1 and FIX-3 (dependent) held; "
              f"FIX-2 request {received('pam')[0][1]} after refusal {error_seq}; "
              "one request, one verified result, zero new prompts to Michael.", flush=True)


if __name__ == "__main__":
    if sys.argv[1:2] == ["worker"]:
        worker(*sys.argv[2:])
    else:
        unittest.main()
