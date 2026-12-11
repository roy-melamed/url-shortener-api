"""Offline regressions for post-read retirement and durable binding ordering."""
from pathlib import Path
from contextlib import contextmanager
import copy
import tempfile
import unittest

import test_core as f


class WriteFenceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "ledger"
        self.source = f.Source()
        f.core.create_ledger(self.path, f.CONFIG)
        self.a = f.core.Core(self.path, f.CONFIG, self.source,
                             clock=lambda: self.source.now, enabled=True)
        self.b = f.core.Core(self.path, f.CONFIG, self.source,
                             clock=lambda: self.source.now, enabled=True,
                             recovery_verifier=lambda *args: True)
        self.bindings = {
            issue: {"epoch": "epoch", "evidence_digest": f.DIGEST,
                    "evidence_revision": "evidence-revision-1", "evidence_at": f.BOUND}
            for issue in f.MANIFEST["tickets"]
        }

    def tearDown(self):
        self.a.close()
        self.b.close()
        self.tmp.cleanup()

    def retire_after_last_read(self, predicate, kind, candidate=None):
        original = self.a._read_source
        info = {}
        def intercepted(owner, operation, *args):
            result = original(owner, operation, *args)
            if not info and predicate(operation, args):
                rows = self.b.db.execute(
                    "SELECT ordinal,outcome FROM source_io WHERE attempt=? ORDER BY ordinal",
                    (owner[0],)).fetchall()
                self.assertTrue(rows)
                self.assertTrue(all(outcome == "complete" for _, outcome in rows))
                proof = {"attempt": owner[0], "generation": owner[1], "outcome": "reconciled",
                         "verified": True, "quiescent": True, "candidate": candidate,
                         "reads": [{"ordinal": n, "outcome": "complete"} for n, _ in rows]}
                self.b.recover_source(*owner, proof)
                info["new"] = self.b.reserve_source(kind, candidate=candidate)
                info["revision"] = self.b.db.execute(
                    "SELECT revision FROM metadata WHERE id=1").fetchone()[0]
            return result
        self.a._read_source = intercepted
        return info

    def test_retired_registration_does_not_write_or_report_success(self):
        info = self.retire_after_last_read(
            lambda op, args: op.__name__ == "observe" and args[0] == "T-2", "register")
        with self.assertRaises(f.core.Hold):
            self.a.register(f.MANIFEST, self.bindings, f.BOUND)
        self.assertEqual(self.a.db.execute("SELECT count(*) FROM candidates").fetchone()[0], 0)
        self.assertEqual(self.a.db.execute("SELECT count(*) FROM bindings").fetchone()[0], 0)
        self.assertEqual(self.a.db.execute(
            "SELECT owner,generation FROM source_gate").fetchone(), info["new"])
        self.assertEqual(self.a.db.execute(
            "SELECT revision FROM metadata").fetchone()[0], info["revision"])

    def ready_handoff(self):
        self.source.now = f.BOUND
        candidate = self.a.register(f.MANIFEST, self.bindings, f.BOUND)
        self.source.status = "approved"
        self.source.now = f.NOW
        self.a.scan(candidate, f.NOW)
        handoff = self.a.claim(candidate, f.NOW)
        return candidate, handoff, self.a.inspect_handoff(handoff)["fence"]

    def test_retired_receipt_cannot_write_or_report_success(self):
        _, handoff, fence = self.ready_handoff()
        self.a.mark_ambiguous(handoff, fence)
        before = self.a.inspect_handoff(handoff)
        info = self.retire_after_last_read(lambda op, args: op.__name__ == "verify_receipt", "receipt")
        with self.assertRaises(f.core.Hold):
            self.a.record_receipt(handoff, fence, "verified-queue-receipt")
        self.assertEqual(self.a.inspect_handoff(handoff), before)
        self.assertEqual(self.a.db.execute(
            "SELECT owner,generation FROM source_gate").fetchone(), info["new"])
        self.assertEqual(self.a.db.execute(
            "SELECT revision FROM metadata").fetchone()[0], info["revision"])

    def test_verified_receipt_exact_replay_does_not_change_handoff(self):
        _, handoff, fence = self.ready_handoff()
        self.a.mark_ambiguous(handoff, fence)
        self.a.record_receipt(handoff, fence, "verified-queue-receipt")
        recorded = self.a.inspect_handoff(handoff)
        self.a.close()
        self.a = f.core.Core(self.path, f.CONFIG, self.source,
                             clock=lambda: self.source.now, enabled=True)
        self.a.record_receipt(handoff, fence, "verified-queue-receipt")
        self.assertEqual(self.a.inspect_handoff(handoff), recorded)
        with self.assertRaisesRegex(f.core.Hold, "receipt-unverified"):
            self.a.record_receipt(handoff, fence, "conflicting-receipt")
        self.assertEqual(self.a.inspect_handoff(handoff), recorded)

    def test_retired_receiver_failure_does_not_mutate_new_owner_state(self):
        candidate, handoff, fence = self.ready_handoff()
        before = self.a.inspect_handoff(handoff)
        info = self.retire_after_last_read(
            lambda op, args: op.__name__ == "approval_binding" and args[0] == "T-2",
            "claim", candidate)
        with self.assertRaises(f.core.Hold):
            self.a.fixture_receiver_check(handoff, candidate=candidate, fence=fence)
        self.assertEqual(self.a.inspect_handoff(handoff), before)
        self.assertEqual(self.a.db.execute(
            "SELECT owner,generation FROM source_gate").fetchone(), info["new"])
        self.assertEqual(self.a.db.execute(
            "SELECT revision FROM metadata").fetchone()[0], info["revision"])

    def test_retired_receiver_expiry_does_not_write_reconciliation_under_new_owner(self):
        self.source.now = f.BOUND
        candidate = self.a.register(f.MANIFEST, self.bindings, f.BOUND)
        self.source.status = "approved"
        self.source.now = "2026-11-30T12:09:59Z"
        self.source.latest_through = self.source.now
        self.a.scan(candidate, self.source.now)
        handoff = self.a.claim(candidate, self.source.now)
        before = self.a.inspect_handoff(handoff)
        def last_proof(operation, args):
            if operation.__name__ == "approval_binding" and args[0] == "T-2":
                self.source.now = "2026-11-30T12:10:00Z"
                return True
            return False
        info = self.retire_after_last_read(last_proof, "claim", candidate)
        with self.assertRaises(f.core.Hold):
            self.a.fixture_receiver_check(handoff, candidate=candidate, fence=before["fence"])
        self.assertEqual(self.a.inspect_handoff(handoff), before)
        self.assertEqual(self.a.db.execute(
            "SELECT owner,generation FROM source_gate").fetchone(), info["new"])
        self.assertEqual(self.a.db.execute("SELECT revision FROM metadata").fetchone()[0], info["revision"])

    def test_guard_rejects_cross_kind_and_candidate_before_any_mutation(self):
        candidate = f.core.digest(f.MANIFEST)
        owner = self.a.reserve_source("scan", candidate=candidate)
        before = self.a.db.execute("SELECT revision FROM metadata").fetchone()[0]
        for kind, wrong in (("claim", candidate), ("scan", "b" * 64)):
            with self.subTest(kind=kind, candidate=wrong), self.assertRaises(f.core.Hold):
                with self.a.transaction():
                    self.a._guard_source_write(owner, kind, wrong)
        self.assertEqual(self.a.db.execute("SELECT revision FROM metadata").fetchone()[0], before)
        self.assertEqual(self.a.db.execute("SELECT owner,generation FROM source_gate").fetchone(), owner)

    def test_retired_scan_rolls_back_events_watermark_and_retry(self):
        self.source.now = f.BOUND
        candidate = self.a.register(f.MANIFEST, self.bindings, f.BOUND)
        self.source.status = "approved"
        self.source.now = f.NOW
        before = {table: self.a.db.execute("SELECT * FROM " + table).fetchall()
                  for table in ("events", "completed_scans", "retry_state")}
        info = self.retire_after_last_read(
            lambda op, args: op.__name__ == "history_page" and args[0] == "T-2",
            "scan", candidate)
        with self.assertRaises(f.core.Hold):
            self.a.scan(candidate, f.NOW)
        self.assertEqual({table: self.a.db.execute("SELECT * FROM " + table).fetchall()
                          for table in before}, before)
        self.assertEqual(self.a.db.execute("SELECT watermark FROM metadata").fetchone()[0], f.CUTOFF)
        self.assertEqual(self.a.db.execute("SELECT revision FROM metadata").fetchone()[0], info["revision"])
        self.assertEqual(self.a.db.execute(
            "SELECT owner,generation FROM source_gate").fetchone(), info["new"])

    def test_retired_producer_does_not_create_intent_or_mutate_successor(self):
        self.source.now = f.BOUND
        candidate = self.a.register(f.MANIFEST, self.bindings, f.BOUND)
        self.source.status = "approved"
        self.source.now = f.NOW
        self.a.scan(candidate, f.NOW)
        info = self.retire_after_last_read(
            lambda op, args: op.__name__ == "approval_binding" and args[0] == "T-2",
            "claim", candidate)
        with self.assertRaises(f.core.Hold):
            self.a.claim(candidate, f.NOW)
        self.assertEqual(self.a.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)
        self.assertEqual(self.a.db.execute("SELECT revision FROM metadata").fetchone()[0], info["revision"])
        self.assertEqual(self.a.db.execute(
            "SELECT owner,generation FROM source_gate").fetchone(), info["new"])

    def test_producer_response_loss_never_cleans_up_under_new_owner(self):
        self.source.now = f.BOUND
        candidate = self.a.register(f.MANIFEST, self.bindings, f.BOUND)
        self.source.status = "approved"
        self.source.now = f.NOW
        self.a.scan(candidate, f.NOW)
        transaction = self.a.transaction
        info = {}
        @contextmanager
        def response_lost():
            with transaction():
                yield
            row = self.a.db.execute("SELECT id,state FROM handoffs").fetchone()
            if row is not None and not info:
                info["handoff"] = row[0]
                info["new"] = self.b.reserve_source("claim", candidate=candidate)
                raise RuntimeError("fixture lost committed response")
        self.a.transaction = response_lost
        with self.assertRaisesRegex(RuntimeError, "committed response"):
            self.a.claim(candidate, f.NOW)
        self.a.transaction = transaction
        self.assertEqual(self.a.inspect_handoff(info["handoff"])["state"], "intent")
        self.assertEqual(self.a.db.execute(
            "SELECT owner,generation FROM source_gate").fetchone(), info["new"])

    def test_future_evidence_does_not_create_pending_binding(self):
        self.source.now = "2026-11-30T09:30:00Z"
        future = {issue: dict(binding, evidence_at="2026-11-30T09:45:00Z")
                  for issue, binding in self.bindings.items()}
        observe = self.source.observe
        def future_observation(issue, as_of=None):
            result = observe(issue, as_of)
            result["evidence_at"] = "2026-11-30T09:45:00Z"
            return result
        self.source.observe = future_observation
        with self.assertRaisesRegex(f.core.Hold, "binding-invalid"):
            self.a.register(f.MANIFEST, future, self.source.now)
        self.assertEqual(self.a.db.execute("SELECT count(*) FROM bindings").fetchone()[0], 0)
        self.assertEqual(self.a.db.execute("SELECT count(*) FROM candidates").fetchone()[0], 0)

    def test_initial_transaction_exception_rolls_back_candidate_and_binding(self):
        self.source.now = f.BOUND
        transaction = self.a.transaction
        @contextmanager
        def crash_inside_pending():
            with transaction():
                yield
                if self.a.db.execute(
                    "SELECT count(*) FROM bindings WHERE state='PENDING'").fetchone()[0]:
                    raise RuntimeError("fixture rollback before initial commit")
        self.a.transaction = crash_inside_pending
        with self.assertRaisesRegex(RuntimeError, "before initial commit"):
            self.a.register(f.MANIFEST, self.bindings, f.BOUND)
        self.a.transaction = transaction
        self.assertEqual(self.a.db.execute("SELECT count(*) FROM bindings").fetchone()[0], 0)
        self.assertEqual(self.a.db.execute("SELECT count(*) FROM candidates").fetchone()[0], 0)
        self.assertIsNotNone(self.a.db.execute("SELECT owner FROM source_gate").fetchone()[0])

    def test_ready_transaction_exception_cannot_tear_result_or_release(self):
        self.source.now = f.BOUND
        transaction = self.a.transaction
        @contextmanager
        def crash_inside_ready():
            with transaction():
                yield
                if self.a.db.execute("SELECT count(*) FROM bindings WHERE state='READY'").fetchone()[0]:
                    raise RuntimeError("fixture rollback before ready commit")
        self.a.transaction = crash_inside_ready
        with self.assertRaisesRegex(RuntimeError, "before ready commit"):
            self.a.register(f.MANIFEST, self.bindings, f.BOUND)
        self.a.transaction = transaction
        self.assertEqual(self.a.db.execute(
            "SELECT DISTINCT state,ready_after FROM bindings").fetchall(), [("PENDING", None)])
        owner = self.a.db.execute("SELECT owner FROM source_gate").fetchone()[0]
        self.assertIsNotNone(owner)
        self.assertEqual(self.a.db.execute(
            "SELECT outcome,result FROM source_attempts WHERE id=?", (owner,)
        ).fetchone(), ("in-flight", None))
        with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
            self.b.claim(f.core.digest(f.MANIFEST), f.BOUND)

    def test_approval_during_initial_commit_is_before_ready_after(self):
        self.source.now = "2026-11-30T09:59:59Z"
        transaction = self.a.transaction
        advanced = []
        @contextmanager
        def approval_before_commit():
            with transaction():
                yield
                if (not advanced and self.a.db.execute(
                    "SELECT count(*) FROM bindings WHERE state='PENDING'").fetchone()[0]):
                    self.source.now = "2026-11-30T10:00:00Z"
                    self.source.status = "approved"
                    advanced.append(True)
            if advanced == [True]:
                self.source.now = "2026-11-30T10:00:01Z"
        self.a.transaction = approval_before_commit
        candidate = self.a.register(f.MANIFEST, self.bindings, "2026-11-30T09:59:59Z")
        self.a.transaction = transaction
        self.assertEqual(self.a.db.execute("SELECT DISTINCT bound_at,ready_after FROM bindings").fetchall(),
                         [("2026-11-30T09:59:59Z", "2026-11-30T10:00:01Z")])
        self.source.event_time = "2026-11-30T10:00:00Z"
        self.source.now = f.NOW
        self.a.scan(candidate, f.NOW)
        with self.assertRaisesRegex(f.core.Hold, "approval-invalid"):
            self.a.claim(candidate, f.NOW)
        self.assertEqual(self.a.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_approval_after_initial_commit_before_ready_sample_is_denied(self):
        self.source.now = "2026-11-30T09:59:59Z"
        transaction = self.a.transaction
        advanced = []
        @contextmanager
        def approval_after_initial_commit():
            with transaction():
                yield
            if (not advanced and self.a.db.execute(
                "SELECT count(*) FROM bindings WHERE state='PENDING'").fetchone()[0]):
                self.source.status = "approved"
                self.source.event_time = "2026-11-30T10:00:00Z"
                self.source.now = "2026-11-30T10:00:01Z"
                advanced.append(True)
        self.a.transaction = approval_after_initial_commit
        candidate = self.a.register(f.MANIFEST, self.bindings, "2026-11-30T09:59:59Z")
        self.a.transaction = transaction
        self.assertEqual(advanced, [True])
        self.assertEqual(self.a.db.execute("SELECT DISTINCT bound_at,ready_after FROM bindings").fetchall(),
                         [("2026-11-30T09:59:59Z", "2026-11-30T10:00:01Z")])
        self.source.now = f.NOW
        self.a.scan(candidate, f.NOW)
        with self.assertRaisesRegex(f.core.Hold, "approval-invalid"):
            self.a.claim(candidate, f.NOW)
        self.assertEqual(self.a.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_clock_regression_after_pending_keeps_owner_and_noneligible_set(self):
        self.source.now = "2026-11-30T09:59:59Z"
        transaction = self.a.transaction
        @contextmanager
        def regress_after_pending():
            with transaction():
                yield
            if self.a.db.execute("SELECT count(*) FROM bindings WHERE state='PENDING'").fetchone()[0]:
                self.source.now = "2026-11-30T09:59:58Z"
        self.a.transaction = regress_after_pending
        with self.assertRaisesRegex(f.core.Hold, "clock-regression"):
            self.a.register(f.MANIFEST, self.bindings, "2026-11-30T09:59:59Z")
        self.a.transaction = transaction
        self.assertEqual(self.a.db.execute(
            "SELECT DISTINCT state,ready_after FROM bindings").fetchall(), [("PENDING", None)])
        self.assertIsNotNone(self.a.db.execute("SELECT owner FROM source_gate").fetchone()[0])
        self.assertEqual(self.a.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_invalid_or_regressed_clock_before_initial_lock_writes_no_binding(self):
        for value in ("invalid", "2026-11-30T09:59:58Z"):
            with self.subTest(clock=value), tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "ledger"
                source = f.Source()
                source.now = "2026-11-30T09:59:59Z"
                f.core.create_ledger(path, f.CONFIG)
                engine = f.core.Core(path, f.CONFIG, source, clock=lambda: source.now, enabled=True)
                observe = source.observe
                def advance(issue, as_of=None):
                    result = observe(issue, as_of)
                    if issue == "T-2":
                        source.now = value
                    return result
                source.observe = advance
                try:
                    with self.assertRaises(f.core.Hold):
                        engine.register(f.MANIFEST, self.bindings, "2026-11-30T09:59:59Z")
                    self.assertEqual(engine.db.execute("SELECT count(*) FROM bindings").fetchone()[0], 0)
                    self.assertEqual(engine.db.execute("SELECT count(*) FROM candidates").fetchone()[0], 0)
                finally:
                    engine.close()

    def test_approval_before_binding_commit_never_qualifies(self):
        self.source.now = "2026-11-30T09:59:59Z"
        observe = self.source.observe
        def advance(issue, as_of=None):
            result = observe(issue, as_of)
            if issue == "T-2":
                self.source.now = "2026-11-30T10:00:01Z"
                self.source.status = "approved"
            return result
        self.source.observe = advance
        candidate = self.a.register(f.MANIFEST, self.bindings, "2026-11-30T09:59:59Z")
        self.source.observe = observe
        self.source.now = f.NOW
        self.a.scan(candidate, f.NOW)
        with self.assertRaises(f.core.Hold):
            self.a.claim(candidate, f.NOW)
        self.assertEqual(self.a.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_pending_crash_requires_exact_recovery_and_tombstones_epoch(self):
        self.source.now = f.BOUND
        transaction = self.a.transaction
        @contextmanager
        def crash_after_pending():
            with transaction():
                yield
            if self.a.db.execute("SELECT count(*) FROM bindings WHERE state='PENDING'").fetchone()[0]:
                raise RuntimeError("fixture lost response after initial commit")
        self.a.transaction = crash_after_pending
        with self.assertRaisesRegex(RuntimeError, "initial commit"):
            self.a.register(f.MANIFEST, self.bindings, f.BOUND)
        self.a.transaction = transaction
        owner = self.a.db.execute("SELECT owner,generation FROM source_gate").fetchone()
        self.assertIsNotNone(owner[0])
        self.a.close()
        self.a = f.core.Core(self.path, f.CONFIG, self.source,
                             clock=lambda: self.source.now, enabled=True)
        with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
            self.a.register(f.MANIFEST, self.bindings, f.BOUND)
        rows = self.b.db.execute(
            "SELECT ordinal,outcome FROM source_io WHERE attempt=? ORDER BY ordinal", (owner[0],)
        ).fetchall()
        proof = {"attempt": owner[0], "generation": owner[1], "outcome": "reconciled",
                 "verified": True, "quiescent": True, "candidate": None,
                 "reads": [{"ordinal": n, "outcome": value} for n, value in rows]}
        with self.assertRaisesRegex(f.core.Hold, "source-recovery-pending-mismatch"):
            self.b.recover_source(*owner, proof)
        keys = ("issue", "epoch", "candidate", "evidence", "evidence_revision",
                "bound_at", "evidence_at", "state", "ready_after")
        pending = self.b.db.execute(
            "SELECT issue,epoch,candidate,evidence,evidence_revision,bound_at,evidence_at,state,ready_after "
            "FROM bindings WHERE attempt=? ORDER BY issue", (owner[0],)).fetchall()
        proof["pending"] = [dict(zip(keys, row)) for row in pending]
        altered = copy.deepcopy(proof)
        altered["pending"][0]["evidence_at"] = "2026-11-30T08:59:59Z"
        with self.assertRaisesRegex(f.core.Hold, "source-recovery-pending-mismatch"):
            self.b.recover_source(*owner, altered)
        self.assertEqual(self.a.db.execute("SELECT count(*) FROM bindings WHERE state='PENDING'").fetchone()[0], 2)
        self.b.recover_source(*owner, proof)
        self.b.recover_source(*owner, proof)
        self.assertEqual(self.a.db.execute(
            "SELECT DISTINCT state,ready_after FROM bindings").fetchall(), [("TOMBSTONE", None)])
        with self.assertRaisesRegex(f.core.Hold, "binding-conflict"):
            self.a.register(f.MANIFEST, self.bindings, f.BOUND)
        self.assertEqual(self.a.db.execute("SELECT count(*) FROM bindings").fetchone()[0], 2)
        self.source.epoch = "new-epoch"
        new_bindings = {issue: dict(binding, epoch="new-epoch")
                        for issue, binding in self.bindings.items()}
        self.assertEqual(self.a.register(f.MANIFEST, new_bindings, f.BOUND), f.core.digest(f.MANIFEST))
        self.assertEqual(self.a.db.execute(
            "SELECT state,count(*) FROM bindings GROUP BY state ORDER BY state").fetchall(),
            [("READY", 2), ("TOMBSTONE", 2)])

    def test_ready_commit_response_loss_replay_preserves_times_and_result(self):
        self.source.now = f.BOUND
        transaction = self.a.transaction
        @contextmanager
        def crash_after_ready():
            with transaction():
                yield
            row = self.a.db.execute(
                "SELECT state FROM bindings ORDER BY issue LIMIT 1").fetchone()
            if row == ("READY",):
                raise RuntimeError("fixture lost response after ready commit")
        self.a.transaction = crash_after_ready
        with self.assertRaisesRegex(RuntimeError, "ready commit"):
            self.a.register(f.MANIFEST, self.bindings, f.BOUND)
        self.a.transaction = transaction
        original = self.a.db.execute(
            "SELECT issue,bound_at,evidence_at,ready_after,state FROM bindings ORDER BY issue"
        ).fetchall()
        self.a.close()
        self.a = f.core.Core(self.path, f.CONFIG, self.source,
                             clock=lambda: self.source.now, enabled=True)
        self.source.now = "2026-11-30T09:30:00Z"
        self.source.status = "approved"
        self.source.observe = lambda *args: self.fail("audit replay attempted a source observation")
        self.source.attest = lambda *args: self.fail("audit replay attempted a source attestation")
        result = self.a.register(f.MANIFEST, self.bindings, "2026-11-30T09:30:00Z")
        self.assertEqual(result, f.core.digest(f.MANIFEST))
        self.assertEqual(self.a.db.execute(
            "SELECT issue,bound_at,evidence_at,ready_after,state FROM bindings ORDER BY issue"
        ).fetchall(), original)

    def test_ready_without_matching_atomic_result_cannot_qualify_or_replay(self):
        self.source.now = f.BOUND
        candidate = self.a.register(f.MANIFEST, self.bindings, f.BOUND)
        self.a.db.execute(
            "UPDATE source_attempts SET result='{}' WHERE id="
            "(SELECT attempt FROM bindings ORDER BY issue LIMIT 1)")
        with self.assertRaisesRegex(f.core.Hold, "binding-result-unverified"):
            self.a.register(f.MANIFEST, self.bindings, f.BOUND)
        self.source.status = "approved"
        self.source.now = f.NOW
        self.a.scan(candidate, f.NOW)
        with self.assertRaisesRegex(f.core.Hold, "binding-result-unverified"):
            self.a.claim(candidate, f.NOW)
        self.assertEqual(self.a.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_equal_to_ready_after_never_qualifies(self):
        self.source.now = "2026-11-30T09:59:59Z"
        transaction = self.a.transaction
        @contextmanager
        def advance_after_pending():
            with transaction():
                yield
            if self.a.db.execute("SELECT count(*) FROM bindings WHERE state='PENDING'").fetchone()[0]:
                self.source.now = "2026-11-30T10:00:01Z"
        self.a.transaction = advance_after_pending
        candidate = self.a.register(f.MANIFEST, self.bindings, "2026-11-30T09:59:59Z")
        self.a.transaction = transaction
        self.assertEqual(self.a.db.execute("SELECT DISTINCT bound_at,ready_after,state FROM bindings").fetchall(),
                         [("2026-11-30T09:59:59Z", "2026-11-30T10:00:01Z", "READY")])
        self.source.status = "approved"
        self.source.event_time = "2026-11-30T10:00:01Z"
        self.source.now = f.NOW
        self.a.scan(candidate, f.NOW)
        with self.assertRaisesRegex(f.core.Hold, "approval-invalid"):
            self.a.claim(candidate, f.NOW)

    def test_approval_strictly_after_ready_can_qualify(self):
        self.source.now = "2026-11-30T09:59:59Z"
        candidate = self.a.register(f.MANIFEST, self.bindings, self.source.now)
        self.source.status = "approved"
        self.source.event_time = "2026-11-30T10:00:00Z"
        self.source.now = f.NOW
        self.a.scan(candidate, f.NOW)
        intent = self.a.claim(candidate, f.NOW)
        self.assertIsInstance(intent, str)
        self.assertEqual(self.a.inspect_handoff(intent)["candidate"], candidate)

    def test_event_after_ready_sample_before_ready_commit_qualifies_only_after_commit(self):
        self.source.now = "2026-11-30T09:59:59Z"
        transaction = self.a.transaction
        interleavings = []
        @contextmanager
        def intercept():
            before = self.a.db.execute(
                "SELECT state FROM bindings ORDER BY issue LIMIT 1").fetchone()
            with transaction():
                yield
                after = self.a.db.execute(
                    "SELECT state FROM bindings ORDER BY issue LIMIT 1").fetchone()
                if before == ("PENDING",) and after == ("READY",):
                    self.source.now = "2026-11-30T10:00:03Z"
                    self.source.event_time = "2026-11-30T10:00:02.500000Z"
                    self.source.status = "approved"
                    with self.assertRaises(f.core.Hold):
                        self.b.claim(f.core.digest(f.MANIFEST), self.source.now)
                    interleavings.append("ready-uncommitted")
            after_commit = self.a.db.execute(
                "SELECT state FROM bindings ORDER BY issue LIMIT 1").fetchone()
            if before is None and after_commit == ("PENDING",):
                self.source.now = "2026-11-30T10:00:02Z"
                interleavings.append("pending-committed")
        self.a.transaction = intercept
        candidate = self.a.register(f.MANIFEST, self.bindings, "2026-11-30T09:59:59Z")
        self.a.transaction = transaction
        self.assertEqual(interleavings, ["pending-committed", "ready-uncommitted"])
        self.assertEqual(self.a.db.execute("SELECT DISTINCT ready_after FROM bindings").fetchall(),
                         [("2026-11-30T10:00:02Z",)])
        self.source.now = f.NOW
        self.a.scan(candidate, f.NOW)
        self.assertEqual(self.a.inspect_handoff(self.a.claim(candidate, f.NOW))["candidate"], candidate)
