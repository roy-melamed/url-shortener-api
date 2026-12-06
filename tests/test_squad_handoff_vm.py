"""VM integration: real Herdr server, CLI and PTYs; isolated synthetic OpenCode records."""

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
            until(lambda: (directory / "release-independent").exists(), 60)
        time.sleep(0.25)
        message(db, session, f"result_{role}_{count}", "assistant", finish="stop")
        message(db, session, f"idle_{role}_{count}", "idle", outcome="succeeded")
        subprocess.run([*report, "--seq", str(10 * count + 1), "--state", "idle"], check=True)


@unittest.skipUnless(HERDR.is_file(), "requires the VM Herdr binary")
class NormalHandoff(unittest.TestCase):
    def test_worker_return_then_sender_refusal(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        env = dict(os.environ, XDG_CONFIG_HOME=str(root / "config"), XDG_DATA_HOME=str(root / "data"),
                   XDG_STATE_HOME=str(root / "state"), HERDR_SOCKET_PATH=str(root / "config/herdr/herdr.sock"))
        database = root / "data/opencode/opencode.db"
        database.parent.mkdir(parents=True)
        db = sqlite3.connect(database, isolation_level=None)
        self.addCleanup(db.close)
        db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE session_v2(id,agent,directory,parent_id);
            CREATE TABLE session_message(seq INTEGER PRIMARY KEY,id UNIQUE,session_id,type,data);
            CREATE TABLE session_part(session_id,message_id,type,time_updated,data);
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
        for role in ("michael", "ryan", "pam"):
            sid = "ses_" + role
            db.execute("INSERT INTO session_v2 VALUES(?,?,?,NULL)", (sid, role, str(ROOT)))
            pane = json.loads(herdr("workspace", "create", "--cwd", str(root)))["result"]["root_pane"]["pane_id"]
            herdr("pane", "run", pane, "exec " + shlex.join([
                str(root / "opencode"), str(Path(__file__).resolve()), "worker", role, str(root)]))
            until(lambda: (root / (role + ".ready")).exists())
            until(lambda: any(row["pane_id"] == pane for row in
                              json.loads(herdr("agent", "list"))["result"]["agents"]))
            opts = [pane, "--source", "herdr:opencode", "--agent", "opencode", "--agent-session-id", sid]
            herdr("pane", "report-agent-session", *opts, "--session-start-source", "select")
            herdr("pane", "report-agent", *opts, "--seq", "1", "--state", "idle")
            herdr("agent", "rename", pane, role)

        def launch(work, role, job):
            # Supply the same background shell-part fields as OpenCode v2.
            cmd = shlex.join([sys.executable, str(CLI), "dispatch", work, role, "review-v1",
                              "--timeout-ms", "30000"])
            process = subprocess.Popen(["bash", "-c", "exec " + cmd], env=env, stdin=subprocess.PIPE,
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            process.stdin.write("Complete the local fixture check.\n")
            process.stdin.close()
            process.stdin = None
            call = "call_" + job
            message(db, "ses_michael", call, "assistant", finish="tool-calls")
            part = {"name": "shell", "state": {"input": {"background": True, "command": "exec " + cmd},
                    "metadata": {"pid": process.pid, "shellID": job}}}
            db.execute("INSERT INTO session_part VALUES(?,?,?,?,?)",
                       ("ses_michael", call, "tool", int(time.time()*1000), json.dumps(part)))
            return process

        def completed(process):
            out, err = process.communicate(timeout=20)
            self.assertEqual(process.returncode, 0, err + out)
            self.assertEqual(json.loads(out)["outcome"], "settled")

        def returned(job):
            message(db, "ses_michael", "follow_" + job, "synthetic",
                    metadata={"source": "shell", "jobID": job, "shellID": job, "state": "completed"})

        independent = launch("FIX-2", "pam", "sh_independent")
        until(lambda: db.execute("SELECT 1 FROM session_message WHERE id='req_pam_1'").fetchone())
        completed(launch("FIX-1", "ryan", "sh_affected"))
        duplicate = launch("FIX-1", "ryan", "sh_duplicate")
        _, err = duplicate.communicate(timeout=15)
        self.assertNotEqual(duplicate.returncode, 0)
        self.assertIn("already reserved", err)

        returned("sh_unrelated")
        message(db, "ses_michael", "idle_unrelated", "idle", outcome="succeeded")
        returned("sh_affected")
        error = {"type": "provider.content-filter"}
        message(db, "ses_michael", "error_followup", "assistant", finish="error", error=error)
        ledger = sqlite3.connect(root / "state/squad-handoffs/holds.sqlite", isolation_level=None)
        self.addCleanup(ledger.close)
        holds = lambda: ledger.execute("SELECT work,session,turn,evidence FROM holds").fetchall()
        until(holds)
        message(db, "ses_michael", "idle_failed", "idle", outcome="failed", error=error)
        message(db, "ses_michael", "idle_repeated", "idle", outcome="failed", error=error)
        # No further orchestrator action is required. Already dispatched
        # independent work can finish while the affected follow-up is blocked.
        check = lambda key: subprocess.run([sys.executable, CLI, "check", key], env=env,
                                           capture_output=True, text=True).returncode
        self.assertEqual(check("FIX-1"), 2)
        self.assertEqual(check("FIX-2"), 0)
        (root / "release-independent").touch()
        completed(independent)
        returned("sh_independent")
        message(db, "ses_michael", "idle_independent", "idle", outcome="succeeded")
        until(lambda: ledger.execute("SELECT 1 FROM handoffs WHERE job='sh_independent' AND outcome='settled'").fetchone())
        self.assertEqual(holds(), [("FIX-1", "ses_michael", "follow_sh_affected", "error_followup")])
        self.assertEqual(ledger.execute("SELECT worker_session,worker_turn,followup FROM handoffs WHERE job='sh_affected'").fetchone(),
                         ("ses_ryan", "req_ryan_1", "follow_sh_affected"))
        self.assertEqual(db.execute("SELECT count(*) FROM session_message WHERE session_id='ses_ryan' AND type='user'").fetchone()[0], 1)


if __name__ == "__main__":
    if sys.argv[1:2] == ["worker"]:
        worker(*sys.argv[2:])
    else:
        unittest.main()
