import json
import io
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from contextlib import redirect_stdout
import subprocess

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import squad_handoff as handoff


class HandoffTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.state = Path(self.directory.name)
        self.ledger = handoff.open_ledger(self.state)
        self.addCleanup(self.ledger.close)
        self.source = sqlite3.connect(":memory:")
        self.addCleanup(self.source.close)
        self.source.executescript("""
            CREATE TABLE session_v2(id,agent,directory,parent_id);
            CREATE TABLE session_message(id,session_id,type,seq INTEGER PRIMARY KEY,data);
        """)
        for role in ("michael", "ryan"):
            self.source.execute("INSERT INTO session_v2 VALUES(?,?,?,NULL)",
                                (role, role, str(handoff.PROJECT)))
        self.add("receipt", "synthetic", text="provider.content-filter quoted in a receipt")

    def add(self, message, typ, role="michael", **data):
        self.source.execute("INSERT INTO session_message VALUES(?,?,?,NULL,?)",
                            (message, role, typ, json.dumps(data)))

    def observe(self, ledger=None, work="URL-36"):
        return handoff.observe(self.source, ledger or self.ledger, "michael", "pane",
                               "michael", "receipt", work)

    def test_assistant_and_idle_error_one_hold_across_reopen(self):
        error = {"type": "provider.content-filter", "response": {"body": json.dumps({
            "error": {"code": "cyber_policy", "message": "private response"}
        })}}
        self.add("failed", "assistant", finish="error", error=error)
        self.add("idle", "idle", outcome="failed", error=error)
        self.add("request", "user", role="ryan")
        self.add("done", "idle", role="ryan", outcome="succeeded")
        ryan = handoff.observe(self.source, self.ledger, "ryan", "other-pane",
                               "ryan", "request", "URL-36")
        self.assertEqual(ryan["outcome"], "settled")
        result = self.observe()
        self.assertEqual((result["reason"], result["evidence"], result["recorded"]),
                         ("cyber_policy", "failed", True))
        reopened = handoff.open_ledger(self.state)
        self.addCleanup(reopened.close)
        self.assertFalse(self.observe(reopened)["recorded"])
        self.assertEqual(reopened.execute("SELECT count(*) FROM holds").fetchone()[0], 1)
        self.assertNotIn("private response", str(reopened.execute("SELECT * FROM holds").fetchall()))
        self.assertEqual(handoff.held_work(reopened, "URL-36", []), ["URL-36"])
        self.assertEqual(handoff.held_work(reopened, "URL-77", ["URL-36"]), ["URL-36"])
        self.assertEqual(handoff.held_work(reopened, "URL-77", []), [])
        with self.assertRaises(handoff.Blocked):
            self.observe(reopened, "URL-77")

    def test_provider_neutral_terminal_reason(self):
        self.add("stop", "assistant", finish="SAFETY")
        self.assertEqual(self.observe()["reason"], "SAFETY")

    def test_pending_observer_picks_up_later_refusal(self):
        args = (self.source, self.ledger, "michael", "pane", "michael", "receipt", "URL-36")
        self.assertEqual(handoff.monitor(*args, 0)["outcome"], "pending")
        with patch.object(handoff.time, "sleep",
                          side_effect=lambda _: self.add("end", "assistant", finish="refusal")):
            self.assertTrue(handoff.monitor(*args, 30)["recorded"])
        self.assertFalse(handoff.monitor(*args, 0)["recorded"])

    def test_idle_only_normalized_error(self):
        self.add("end", "idle", outcome="failed",
                 error={"type": "provider.content-filter", "response": {"body": "non-JSON"}})
        self.assertEqual(self.observe()["evidence"], "end")

    def test_quota_and_quoted_refusal_are_not_policy_holds(self):
        self.add("step", "assistant", finish="tool-calls", content="cyber_policy")
        self.add("end", "idle", outcome="failed", error={"type": "provider.rate-limit"})
        self.assertEqual(self.observe()["outcome"], "other-stop")
        self.assertEqual(handoff.held_work(self.ledger, "URL-36", []), [])

    def test_never_borrow_a_later_turn_or_another_session(self):
        self.add("next", "user")
        self.add("later", "assistant", finish="refusal")
        self.assertEqual(self.observe()["outcome"], "unconfirmed")
        with self.assertRaises(handoff.Blocked):
            handoff.inspect_turn(self.source, "ryan", "ryan", "receipt")
        with self.assertRaises(handoff.Blocked):
            handoff.inspect_turn(self.source, "ryan", "michael", "receipt")

    def test_withheld_and_uncertain_reservations_are_never_reassigned(self):
        sender = {"pane_id": "pane", "agent_session": {"value": "michael"}}
        key = (self.ledger, "FIX-2", "pam", "review-v1", sender, "call")
        with self.ledger:
            handoff.reserve(*key, "unused", "pam-session", "withheld")
            self.ledger.execute("INSERT INTO continuations VALUES(?,?,?,?,?)",
                                ("original", "unused", "pam-pane", 1, "{}"))
        with self.assertRaises(handoff.Blocked), self.ledger:
            handoff.reserve(*key, "new", "pam-session", "unconfirmed")
        reopened = handoff.open_ledger(self.state)
        self.addCleanup(reopened.close)
        with self.assertRaises(handoff.Blocked), reopened:
            handoff.reserve(reopened, "FIX-2", "ryan", "review-v1", sender, "call",
                            "duplicate", "another-session", "arming")
        self.assertEqual(self.ledger.execute("SELECT job,outcome FROM handoffs").fetchall(),
                         [("unused", "withheld")])

    def test_held_dependency_withholds_queued_assignment_before_submission(self):
        self.add("error", "assistant", finish="refusal")
        self.observe(work="FIX-1")
        sender = {"pane_id": "pane", "agent_session": {"value": "michael"}}
        with self.ledger:
            handoff.reserve(self.ledger, "FIX-2", "pam", "review-v1", sender, "call",
                            "next", "pam-session", "queued")
            plan = {"work": "FIX-2", "depends_on": ["FIX-1"]}
            self.ledger.execute("INSERT INTO continuations VALUES(?,?,?,?,?)",
                                ("trigger", "next", "pam-pane", handoff.time.time() + 60, json.dumps(plan)))
        with patch.object(handoff, "submit") as submit:
            handoff.continue_independent(self.source, self.ledger, "trigger", "receipt", 1000)
            submit.assert_not_called()
        self.assertEqual(self.ledger.execute("SELECT outcome FROM handoffs").fetchone(), ("withheld",))

    def reserve_worker(self, job="job"):
        sender = {"pane_id": "sender-pane", "agent_session": {"value": "michael"}}
        with self.ledger:
            handoff.reserve(self.ledger, "FIX-1", "ryan", "rev-1", sender,
                            "call", job, "ryan", "armed")

    def test_sender_success_cannot_settle_missing_worker_receipt(self):
        self.add("call", "assistant", finish="tool-calls")
        self.add("follow", "synthetic", metadata={"source": "shell", "jobID": "job", "shellID": "job"})
        self.add("sender-idle", "idle", outcome="succeeded")
        self.reserve_worker()
        with self.ledger:
            self.ledger.execute("UPDATE handoffs SET outcome='arming' WHERE job='job'")
        fake = self.state / "session.db"
        fake.touch()
        with patch.object(handoff, "SESSION_DB", fake):
            handoff.follow(self.source, self.ledger, "job", 10)
        self.assertEqual(self.ledger.execute(
            "SELECT worker_turn,outcome,sender_outcome,followup FROM handoffs WHERE job='job'"
        ).fetchone(), (None, "armed", "settled", "follow"))

    def test_timeout_late_exact_worker_refusal_reconciles_without_resend(self):
        self.reserve_worker()
        with patch.object(handoff, "ready_worker", return_value=("worker-pane", "ryan")), \
             patch.object(handoff.subprocess, "run", side_effect=subprocess.TimeoutExpired("herdr", 1)) as send:
            with self.assertRaisesRegex(handoff.Blocked, "uncertain"):
                handoff.submit(self.source, self.ledger, "FIX-1", "ryan",
                               ("worker-pane", "ryan"), "job", "fixture", 10)
        self.assertEqual(send.call_count, 1)
        self.assertEqual(self.ledger.execute(
            "SELECT worker_turn,outcome FROM handoffs WHERE job='job'").fetchone(), (None, "unconfirmed"))
        self.add("late", "user", role="ryan", text="fixture\n\n[squad handoff job]")
        self.add("refused", "assistant", role="ryan", finish="refusal")
        result = handoff.reconcile_worker(self.source, self.ledger, "job")
        self.assertEqual(result["outcome"], "provider-refusal")
        self.assertEqual(self.ledger.execute(
            "SELECT worker_turn,outcome FROM handoffs WHERE job='job'").fetchone(),
            ("late", "provider-refusal"))
        self.assertEqual(handoff.held_work(self.ledger, "FIX-1", []), ["FIX-1"])
        self.assertEqual(send.call_count, 1)

    def test_multiple_matching_receipts_never_settle(self):
        self.reserve_worker()
        with self.ledger:
            self.ledger.execute("UPDATE handoffs SET worker_start=0,assignment=? WHERE job='job'",
                                ("fixture\n\n[squad handoff job]",))
        for message in ("one", "two"):
            self.add(message, "user", role="ryan", text="fixture\n\n[squad handoff job]")
        self.assertEqual(handoff.reconcile_worker(self.source, self.ledger, "job")["outcome"],
                         "unconfirmed")
        self.assertEqual(self.ledger.execute(
            "SELECT worker_turn,outcome FROM handoffs WHERE job='job'").fetchone(),
            (None, "unconfirmed"))

    def test_stale_success_cannot_overwrite_newer_ambiguous_reconciliation(self):
        self.reserve_worker()
        with self.ledger:
            self.ledger.execute(
                "UPDATE handoffs SET worker_start=0,worker_pane='pane',assignment=? WHERE job='job'",
                ("fixture\n\n[squad handoff job]",))
        self.add("first", "user", role="ryan", text="fixture\n\n[squad handoff job]")
        self.add("first-idle", "idle", role="ryan", outcome="succeeded")
        second = handoff.open_ledger(self.state)
        self.addCleanup(second.close)
        original = handoff.inspect_turn
        observed = []

        def interleave(*args, **kwargs):
            first = original(*args, **kwargs)
            self.assertEqual(first["outcome"], "settled")
            self.add("duplicate", "user", role="ryan", text="fixture\n\n[squad handoff job]")
            observed.append(handoff.reconcile_worker(self.source, second, "job")["outcome"])
            self.assertEqual(observed, ["unconfirmed"])
            return first

        with patch.object(handoff, "inspect_turn", side_effect=interleave):
            result = handoff.reconcile_worker(self.source, self.ledger, "job")
        self.assertEqual(result["outcome"], "superseded")
        self.assertEqual(self.ledger.execute(
            "SELECT outcome FROM handoffs WHERE job='job'").fetchone(), ("unconfirmed",))

    def test_superseded_caller_cannot_borrow_successful_successor_after_duplicate(self):
        self.reserve_worker()
        with self.ledger:
            self.ledger.execute(
                "UPDATE handoffs SET worker_start=0,worker_pane='pane',assignment=? WHERE job='job'",
                ("fixture\n\n[squad handoff job]",))
        self.add("first", "user", role="ryan", text="fixture\n\n[squad handoff job]")
        self.add("first-idle", "idle", role="ryan", outcome="succeeded")
        successor = handoff.open_ledger(self.state)
        self.addCleanup(successor.close)
        original = handoff.inspect_turn
        injected = []
        successor_result = []

        def interleave(*args):
            result = original(*args)
            if not injected:
                injected.append(True)
                successor_result.append(handoff.reconcile_worker(self.source, successor, "job"))
                self.assertEqual(successor_result[0]["outcome"], "settled")
                self.assertEqual(successor_result[0]["turn"], "first")
                self.add("duplicate", "user", role="ryan", text="fixture\n\n[squad handoff job]")
            return result

        with patch.object(handoff, "inspect_turn", side_effect=interleave), \
             patch.object(handoff.subprocess, "run") as send:
            result = handoff.reconcile_worker(self.source, self.ledger, "job")
            send.assert_not_called()
        self.assertEqual(result, {"outcome": "superseded"})
        # The stale caller must not publish over the successor's existing row.
        self.assertEqual(self.ledger.execute(
            "SELECT worker_turn,outcome FROM handoffs WHERE job='job'").fetchone(),
            ("first", "settled"))
        self.assertEqual(handoff.reconcile_worker(self.source, self.ledger, "job")["outcome"],
                         "unconfirmed")
        self.assertEqual(self.ledger.execute("SELECT count(*) FROM handoffs").fetchone(), (1,))

    def test_receipt_still_unique_but_terminal_changes_before_publication(self):
        self.reserve_worker()
        with self.ledger:
            self.ledger.execute(
                "UPDATE handoffs SET worker_start=0,worker_pane='pane',assignment=? WHERE job='job'",
                ("fixture\n\n[squad handoff job]",))
        self.add("first", "user", role="ryan", text="fixture\n\n[squad handoff job]")
        self.add("first-idle", "idle", role="ryan", outcome="succeeded")
        original = handoff.inspect_turn
        changed = []

        def interleave(*args):
            result = original(*args)
            if not changed:
                changed.append(True)
                self.source.execute(
                    "UPDATE session_message SET data=? WHERE id='first-idle'",
                    (json.dumps({"outcome": "failed"}),))
            return result

        with patch.object(handoff, "inspect_turn", side_effect=interleave):
            result = handoff.reconcile_worker(self.source, self.ledger, "job")
        self.assertEqual(result["outcome"], "other-stop")
        self.assertEqual(self.ledger.execute(
            "SELECT outcome FROM handoffs WHERE job='job'").fetchone(), ("other-stop",))

    def test_newer_unresolved_epoch_fences_old_success(self):
        self.reserve_worker()
        with self.ledger:
            self.ledger.execute(
                "UPDATE handoffs SET worker_start=0,worker_pane='pane',assignment=? WHERE job='job'",
                ("fixture\n\n[squad handoff job]",))
        self.add("first", "user", role="ryan", text="fixture\n\n[squad handoff job]")
        self.add("first-idle", "idle", role="ryan", outcome="succeeded")
        other = handoff.open_ledger(self.state)
        self.addCleanup(other.close)
        original = handoff.inspect_turn

        def interleave(*args):
            result = original(*args)
            with other:
                other.execute("UPDATE handoffs SET reconcile_epoch=reconcile_epoch+1,"
                              "outcome='unconfirmed' WHERE job='job'")
            return result

        with patch.object(handoff, "inspect_turn", side_effect=interleave):
            result = handoff.reconcile_worker(self.source, self.ledger, "job")
        self.assertEqual(result["outcome"], "superseded")
        self.assertEqual(self.ledger.execute(
            "SELECT outcome FROM handoffs WHERE job='job'").fetchone(), ("unconfirmed",))

    def test_nonzero_cli_with_and_without_exact_terminal_evidence(self):
        for with_evidence in (False, True):
            with self.subTest(evidence=with_evidence), tempfile.TemporaryDirectory() as tmp:
                ledger = handoff.open_ledger(Path(tmp))
                self.addCleanup(ledger.close)
                sender = {"pane_id": "pane", "agent_session": {"value": "michael"}}
                with ledger:
                    handoff.reserve(ledger, "FIX-4", "ryan", "v1", sender, "call",
                                    "other", "ryan", "armed")
                def runner(*args, **kwargs):
                    if with_evidence:
                        self.add("exact", "user", role="ryan", text="work\n\n[squad handoff other]")
                        self.add("worker-idle", "idle", role="ryan", outcome="succeeded")
                    return SimpleNamespace(returncode=7)
                with patch.object(handoff, "ready_worker", return_value=("pane", "ryan")), \
                     patch.object(handoff.subprocess, "run", side_effect=runner):
                    code, result = handoff.submit(self.source, ledger, "FIX-4", "ryan",
                                                  ("pane", "ryan"), "other", "work", 10)
                self.assertEqual(code, 7)
                self.assertEqual(result["outcome"], "settled" if with_evidence else "unconfirmed")
                self.assertEqual(ledger.execute("SELECT cli_status FROM handoffs").fetchone(), (7,))

    def test_dispatch_cli_requires_evidence_and_rejects_superseded(self):
        valid = {"outcome": "settled", "work": "FIX-1", "agent": "ryan",
                 "session": "ryan", "turn": "worker-turn", "evidence": "worker-idle"}
        for result, expected in (({"outcome": "settled"}, 2),
                                 ({"outcome": "superseded"}, 2),
                                 (dict(valid, session="wrong"), 2),
                                 (dict(valid, evidence=""), 2),
                                 (valid, 0)):
            with self.subTest(result=result), tempfile.TemporaryDirectory() as tmp:
                ledger = handoff.open_ledger(Path(tmp))
                self.addCleanup(ledger.close)
                sender = {"pane_id": "sender-pane", "agent_session": {"value": "michael"}}
                args = SimpleNamespace(work="FIX-1", worker="ryan", operation="v1",
                                       timeout_ms=10, on_refusal=None, depends_on=[])
                def observer(*args, **kwargs):
                    with ledger:
                        ledger.execute("UPDATE handoffs SET outcome='armed' WHERE job='job'")
                    return SimpleNamespace(poll=lambda: None)
                output = io.StringIO()
                with patch.object(handoff.sys, "stdin", io.StringIO("fixture")), \
                     patch.object(handoff, "assigned", return_value=sender), \
                     patch.object(handoff, "shell_job", return_value=("call", "job")), \
                     patch.object(handoff, "ready_worker", return_value=("pane", "ryan")), \
                     patch.object(handoff.subprocess, "Popen", side_effect=observer), \
                     patch.object(handoff, "submit", return_value=(0, result)) as submit, \
                     redirect_stdout(output):
                    self.assertEqual(handoff.dispatch(self.source, ledger, args), expected)
                submit.assert_called_once()
                self.assertEqual(json.loads(output.getvalue())["outcome"], result["outcome"])
                self.assertEqual(ledger.execute("SELECT count(*) FROM handoffs").fetchone(), (1,))

    def test_reconcile_cli_requires_evidence_and_rejects_superseded(self):
        valid = {"outcome": "settled", "work": "FIX-1", "agent": "ryan",
                 "session": "ryan", "turn": "worker-turn", "evidence": "worker-idle"}
        for result, expected in (({"outcome": "settled"}, 2),
                                 ({"outcome": "superseded"}, 2),
                                 (dict(valid, agent="pam"), 2),
                                 (dict(valid, turn=""), 2),
                                 (valid, 0)):
            with self.subTest(result=result), tempfile.TemporaryDirectory() as tmp:
                ledger = handoff.open_ledger(Path(tmp))
                sender = {"pane_id": "sender-pane", "agent_session": {"value": "michael"}}
                with ledger:
                    handoff.reserve(ledger, "FIX-1", "ryan", "v1", sender,
                                    "call", "job", "ryan", "armed")
                output = io.StringIO()
                fake_source = SimpleNamespace(close=lambda: None)
                with patch.object(handoff.sys, "argv", ["squad_handoff.py", "reconcile", "job"]), \
                     patch.object(handoff, "open_ledger", return_value=ledger), \
                     patch.object(handoff.sqlite3, "connect", return_value=fake_source), \
                     patch.object(handoff, "reconcile_worker", return_value=result), \
                     redirect_stdout(output):
                    self.assertEqual(handoff.main(), expected)
                self.assertEqual(json.loads(output.getvalue()), result)

    def test_all_detached_continuations_withheld_without_transport_boundary(self):
        sender = {"pane_id": "pane", "agent_session": {"value": "michael"}}
        with self.ledger:
            handoff.reserve(self.ledger, "FIX-2", "pam", "v1", sender, "call", "next", "pam", "queued")
            self.ledger.execute("INSERT INTO continuations VALUES(?,?,?,?,?)",
                                ("trigger", "next", "pam-pane", handoff.time.time() + 60,
                                 json.dumps({"work": "FIX-2", "depends_on": []})))
        with patch.object(handoff, "submit") as send, patch.object(handoff, "ready_worker") as ready:
            handoff.continue_independent(self.source, self.ledger, "trigger", "follow", 10)
            send.assert_not_called()
            ready.assert_not_called()
        self.assertEqual(self.ledger.execute("SELECT outcome FROM handoffs").fetchone(), ("withheld",))

    def test_detached_race_scenarios_do_not_even_attempt_availability_or_send(self):
        scenarios = ("late-hold", "expiry", "session-change", "pane-change",
                     "availability-change", "held-grandparent", "unknown-closure")
        for scenario in scenarios:
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as tmp:
                ledger = handoff.open_ledger(Path(tmp))
                self.addCleanup(ledger.close)
                sender = {"pane_id": "pane", "agent_session": {"value": "michael"}}
                with ledger:
                    handoff.reserve(ledger, "FIX-2", "pam", "v1", sender, "call",
                                    "next", "pam-session", "queued")
                    ledger.execute("INSERT INTO continuations VALUES(?,?,?,?,?)",
                                   ("trigger", "next", "old-pane",
                                    0 if scenario == "expiry" else handoff.time.time() + 60,
                                    json.dumps({"work": "FIX-2", "depends_on": []})))
                if scenario in ("late-hold", "held-grandparent"):
                    other = handoff.open_ledger(Path(tmp))
                    with other:
                        other.execute("INSERT INTO holds(session,turn,work,agent,pane,evidence,reason) "
                                      "VALUES(?,?,?,?,?,?,?)",
                                      ("s", "t", "FIX-2" if scenario == "late-hold" else "FIX-9",
                                       "pam", "pane", "e", "refusal"))
                    other.close()
                with patch.object(handoff, "submit") as submit, \
                     patch.object(handoff, "ready_worker") as available:
                    handoff.continue_independent(self.source, ledger, "trigger", "follow", 10)
                    submit.assert_not_called()
                    available.assert_not_called()
                self.assertEqual(ledger.execute(
                    "SELECT outcome,worker_turn FROM handoffs").fetchone(), ("withheld", None))


if __name__ == "__main__":
    unittest.main()
