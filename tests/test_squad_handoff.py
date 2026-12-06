import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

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

    def test_can_schedule_unused_continuation_but_never_resend_uncertain_delivery(self):
        sender = {"pane_id": "pane", "agent_session": {"value": "michael"}}
        key = (self.ledger, "FIX-2", "pam", "review-v1", sender, "call")
        with self.ledger:
            handoff.reserve(*key, "unused", "pam-session", "withheld")
            self.ledger.execute("INSERT INTO continuations VALUES(?,?,?,?,?)",
                                ("original", "unused", "pam-pane", 1, "{}"))
            handoff.reserve(*key, "new", "pam-session", "unconfirmed")
        with self.assertRaises(handoff.Blocked), self.ledger:
            handoff.reserve(*key, "duplicate", "pam-session", "arming")
        self.assertEqual(self.ledger.execute("SELECT job,outcome FROM handoffs").fetchall(),
                         [("new", "unconfirmed")])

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


if __name__ == "__main__":
    unittest.main()
