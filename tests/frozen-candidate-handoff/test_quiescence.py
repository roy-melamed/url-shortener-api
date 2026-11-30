"""Offline fixture evidence for fenced admitted-I/O recovery."""
from contextlib import contextmanager
from pathlib import Path
import copy
import tempfile
import unittest

import test_core as f


class QuiescenceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "ledger"
        self.source = f.Source()
        f.core.create_ledger(self.path, f.CONFIG)
        self.engine = f.core.Core(self.path, f.CONFIG, self.source,
                                  clock=lambda: self.source.now, enabled=True)
        bindings = {issue: {"epoch": "epoch", "evidence_digest": f.DIGEST,
                            "evidence_revision": "evidence-revision-1", "evidence_at": f.BOUND}
                    for issue in f.MANIFEST["tickets"]}
        self.source.now = f.BOUND
        self.candidate = self.engine.register(f.MANIFEST, bindings, f.BOUND)
        self.source.now = f.NOW
        self.source.status = "approved"

    def tearDown(self):
        self.engine.close()
        self.tmp.cleanup()

    def reopen(self):
        self.engine.close()
        self.engine = f.core.Core(self.path, f.CONFIG, self.source,
                                  clock=lambda: self.source.now, enabled=True,
                                  recovery_verifier=lambda *args: True)

    def proof(self, owner, reads):
        return {"attempt": owner[0], "generation": owner[1], "outcome": "reconciled",
                "verified": True, "quiescent": True, "candidate": self.candidate,
                "reads": reads}

    def test_admitted_before_invocation_reopen_requires_proof_and_fences_old_owner(self):
        old = self.engine.reserve_source("scan", candidate=self.candidate)
        original = self.engine.transaction
        calls = []
        @contextmanager
        def interrupt_after_admission():
            with original():
                yield
            row = self.engine.db.execute(
                "SELECT admitted,active FROM source_attempts WHERE id=?", (old[0],)
            ).fetchone()
            if row == (1, 1):
                raise RuntimeError("fixture paused before invocation")
        self.engine.transaction = interrupt_after_admission
        with self.assertRaisesRegex(RuntimeError, "before invocation"):
            self.engine._read_source(old, lambda: calls.append("old"))
        self.engine.transaction = original
        self.assertEqual(calls, [])
        self.reopen()
        with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
            self.engine.scan(self.candidate, f.NOW)
        proof = self.proof(old, [{"ordinal": 1, "outcome": "not-issued"}])
        invalid = dict(proof, quiescent=False)
        with self.assertRaisesRegex(f.core.Hold, "source-recovery-unverified"):
            self.engine.recover_source(*old, invalid)
        self.engine.recover_source(*old, proof)
        new = self.engine.reserve_source("scan", candidate=self.candidate)
        with self.assertRaisesRegex(f.core.Hold, "source-attempt-not-owner"):
            self.engine._read_source(old, lambda: calls.append("old"))
        self.assertEqual(calls, [])
        self.assertEqual(self.engine.db.execute("SELECT owner,generation FROM source_gate").fetchone(), new)
        self.engine._scan(self.candidate, f.NOW, new)
        self.assertEqual(self.engine.db.execute(
            "SELECT upper_bound FROM completed_scans WHERE candidate=?", (self.candidate,)
        ).fetchone(), (f.NOW,))

    def test_between_pages_requires_complete_verified_account_across_reopen(self):
        old = self.engine.reserve_source("scan", candidate=self.candidate)
        page = self.engine._read_source(old, self.source.history_page, "T-1",
                                        f.CUTOFF, f.NOW, None)
        self.assertTrue(page["complete"])
        self.reopen()
        with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
            self.engine.claim(self.candidate, f.NOW)
        proof = self.proof(old, [{"ordinal": 1, "outcome": "complete"}])
        self.engine.recovery_verifier = lambda *args: False
        with self.assertRaisesRegex(f.core.Hold, "source-recovery-unverified"):
            self.engine.recover_source(*old, proof)
        self.engine.recovery_verifier = lambda *args: True
        for invalid in (
            self.proof(old, []),
            self.proof(old, [{"ordinal": 2, "outcome": "complete"}]),
            self.proof(old, [{"ordinal": 1, "outcome": "not-issued"}]),
        ):
            with self.subTest(proof=invalid), self.assertRaises(f.core.Hold):
                self.engine.recover_source(*old, invalid)
        self.assertEqual(self.engine.db.execute("SELECT watermark FROM metadata").fetchone()[0], f.CUTOFF)
        self.engine.recover_source(*old, proof)
        self.engine.recover_source(*old, proof)
        self.assertEqual(self.engine.db.execute("SELECT watermark FROM metadata").fetchone()[0], f.CUTOFF)
        new = self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine._scan(self.candidate, f.NOW, new)
        self.assertEqual(self.engine.db.execute(
            "SELECT upper_bound FROM completed_scans WHERE candidate=?", (self.candidate,)
        ).fetchone(), (f.NOW,))

    def test_reconciled_retry_preserves_budget_deadline_and_conflict_hold(self):
        old = self.engine.reserve_source("scan", candidate=self.candidate)
        self.source.page_mode = "failure"
        with self.assertRaises(f.core.Retryable):
            self.engine._read_source(old, self.source.history_page, "T-1", f.CUTOFF, f.NOW, None)
        self.reopen()
        proof = self.proof(old, [{"ordinal": 1, "outcome": "retryable",
                                  "received": f.NOW, "delay": 60}])
        self.engine.recover_source(*old, proof)
        self.engine.recover_source(*old, proof)
        self.assertEqual(self.engine.db.execute(
            "SELECT failures,not_before,uncertain FROM source_gate").fetchone(),
            (1, "2026-11-30T12:01:00Z", 0))
        self.assertEqual(self.engine.db.execute("SELECT watermark FROM metadata").fetchone()[0], f.CUTOFF)
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)
        with self.assertRaisesRegex(f.core.Hold, "retry-after-not-elapsed"):
            self.engine.scan(self.candidate, f.NOW)
        conflicting = copy.deepcopy(proof)
        conflicting["reads"][0]["delay"] = 180
        with self.assertRaisesRegex(f.core.Hold, "source-recovery-conflict"):
            self.engine.recover_source(*old, conflicting)
        self.assertEqual(self.engine.db.execute(
            "SELECT failures,not_before,uncertain FROM source_gate").fetchone(),
            (1, "2026-11-30T12:03:00Z", 1))
        self.reopen()
        with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
            self.engine.scan(self.candidate, f.NOW)

    def test_inflight_unknown_outcome_and_unverified_issuer_cannot_release(self):
        old = self.engine.reserve_source("scan", candidate=self.candidate)
        def unknown():
            raise RuntimeError("fixture I/O interrupted")
        with self.assertRaisesRegex(RuntimeError, "interrupted"):
            self.engine._read_source(old, unknown)
        self.reopen()
        proof = self.proof(old, [{"ordinal": 1, "outcome": "complete"}])
        self.engine.recovery_verifier = None
        with self.assertRaisesRegex(f.core.Hold, "source-recovery-unverified"):
            self.engine.recover_source(*old, proof)
        with self.assertRaisesRegex(f.core.Hold, "source-recovery-unverified"):
            self.engine._recover_admitted(*old, proof)
        with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
            self.engine.scan(self.candidate, f.NOW)
        self.assertEqual(self.engine.db.execute("SELECT owner FROM source_gate").fetchone(), (old[0],))

    def test_other_connection_cannot_issue_or_finish_live_owner(self):
        old = self.engine.reserve_source("scan", candidate=self.candidate)
        other = f.core.Core(self.path, f.CONFIG, self.source, clock=lambda: self.source.now, enabled=True)
        calls = []
        try:
            with self.assertRaisesRegex(f.core.Hold, "source-attempt-not-owner"):
                other._read_source(old, lambda: calls.append("foreign"))
            with self.assertRaisesRegex(f.core.Hold, "source-attempt-not-owner"):
                other.finish_source(*old, "rejected")
            self.assertEqual(self.engine._read_source(old, lambda: "completed"), "completed")
            with self.assertRaisesRegex(f.core.Hold, "source-attempt-not-owner"):
                other.finish_source(*old, "rejected")
            self.assertEqual(calls, [])
            self.assertEqual(self.engine.db.execute("SELECT owner FROM source_gate").fetchone(), (old[0],))
        finally:
            other.close()

    def test_verification_race_with_new_admission_must_not_retire(self):
        old = self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine._read_source(old, lambda: "first")
        other = f.core.Core(self.path, f.CONFIG, self.source, clock=lambda: self.source.now, enabled=True)
        proof = self.proof(old, [{"ordinal": 1, "outcome": "complete"}])
        def verifies_after_new_io(*args):
            self.engine._read_source(old, lambda: "second")
            return True
        other.recovery_verifier = verifies_after_new_io
        try:
            with self.assertRaisesRegex(f.core.Hold, "source-recovery-incomplete"):
                other.recover_source(*old, proof)
            self.assertEqual(self.engine.db.execute("SELECT owner FROM source_gate").fetchone(), (old[0],))
            self.assertEqual(self.engine.db.execute(
                "SELECT admitted,active FROM source_attempts WHERE id=?", (old[0],)
            ).fetchone(), (2, 0))
        finally:
            other.close()

    def test_all_admissions_reconciled_and_retry_budget_not_reset(self):
        old = self.engine.reserve_source("scan", candidate=self.candidate)
        self.assertEqual(self.engine._read_source(old, lambda: "first"), "first")
        def unknown():
            raise RuntimeError("second I/O lost")
        with self.assertRaisesRegex(RuntimeError, "lost"):
            self.engine._read_source(old, unknown)
        self.reopen()
        proof = self.proof(old, [{"ordinal": 1, "outcome": "complete"},
                                 {"ordinal": 2, "outcome": "retryable",
                                  "received": f.NOW, "delay": 60}])
        incomplete = self.proof(old, proof["reads"][:1])
        with self.assertRaisesRegex(f.core.Hold, "source-recovery-incomplete"):
            self.engine.recover_source(*old, incomplete)
        self.engine.recover_source(*old, proof)
        self.assertEqual(self.engine.db.execute(
            "SELECT failures,not_before,uncertain FROM source_gate").fetchone(),
            (1, "2026-11-30T12:01:00Z", 0))
        self.assertEqual(self.engine.db.execute("SELECT watermark FROM metadata").fetchone()[0], f.CUTOFF)
        with self.assertRaisesRegex(f.core.Hold, "source-retry-pending"):
            self.engine.claim(self.candidate, f.NOW)

    def test_late_conflicting_failure_counts_distinct_attempt_and_maximum(self):
        old = self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine._read_source(old, lambda: "completed")
        self.reopen()
        proof = self.proof(old, [{"ordinal": 1, "outcome": "complete"}])
        self.engine.recover_source(*old, proof)
        current = self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine.finish_source(*current, "failure", received=f.NOW, delay=60,
                                  candidate=self.candidate)
        conflicting = self.proof(old, [{"ordinal": 1, "outcome": "retryable",
                                        "received": f.NOW, "delay": 180}])
        with self.assertRaisesRegex(f.core.Hold, "source-recovery-conflict"):
            self.engine.recover_source(*old, conflicting)
        self.assertEqual(self.engine.db.execute(
            "SELECT failures,not_before,uncertain FROM source_gate").fetchone(),
            (2, "2026-11-30T12:03:00Z", 1))
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM source_retry_attempts").fetchone()[0], 2)
        self.reopen()
        with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
            self.engine.scan(self.candidate, f.NOW)
