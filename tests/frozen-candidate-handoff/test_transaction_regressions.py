"""Deterministic red tests for the adjudicated URL-36 transaction rework."""
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path

import test_core as f


class TransactionRegressions(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "ledger.sqlite"
        self.source = f.Source()
        f.core.create_ledger(self.path, f.CONFIG)
        self.engine = f.core.Core(
            self.path, f.CONFIG, self.source, clock=lambda: self.source.now, enabled=True
        )
        bindings = {
            issue: {
                "epoch": "epoch",
                "evidence_digest": f.DIGEST,
                "evidence_revision": "evidence-revision-1",
                "evidence_at": f.BOUND,
            }
            for issue in f.MANIFEST["tickets"]
        }
        self.source.now = f.BOUND
        self.candidate = self.engine.register(f.MANIFEST, bindings, f.BOUND)
        self.source.now = f.NOW
        self.source.status = "approved"

    def tearDown(self):
        self.engine.close()
        self.tmp.cleanup()

    def receive(self, intent, *, candidate=None, fence=None):
        audit = self.engine.inspect_handoff(intent)
        return self.engine.fixture_receiver_check(
            intent, candidate=self.candidate if candidate is None else candidate,
            fence=audit["fence"] if fence is None else fence)

    def test_overlapping_scan_must_not_issue_a_source_page(self):
        original = self.source.history_page
        triggered = []

        def concurrent_failure(issue, lower, upper, cursor):
            if not triggered:
                triggered.append(True)
                other_source = f.Source()
                other_source.page_mode = "failure"
                other_page = other_source.history_page
                page_calls = []

                def count_page(*args):
                    page_calls.append(True)
                    return other_page(*args)

                other_source.history_page = count_page
                other = f.core.Core(
                    self.path, f.CONFIG, other_source, clock=lambda: other_source.now, enabled=True
                )
                try:
                    with self.assertRaises(f.core.Hold):
                        other.scan(self.candidate, f.NOW)
                    self.assertEqual(page_calls, [])
                finally:
                    other.close()
            return original(issue, lower, upper, cursor)

        self.source.history_page = concurrent_failure
        self.engine.scan(self.candidate, f.NOW)
        self.assertEqual(triggered, [True])
        self.assertEqual(self.engine.db.execute("SELECT * FROM retry_state").fetchall(), [])

    def test_different_candidate_contender_issues_no_pages(self):
        manifest = dict(f.MANIFEST, tickets=["T-3"], ref="refs/frozen/other")
        bindings = {"T-3": {"epoch": "epoch", "evidence_digest": f.DIGEST,
                            "evidence_revision": "evidence-revision-1", "evidence_at": f.BOUND}}
        self.source.status = "ev"
        other_candidate = self.engine.register(manifest, bindings, f.BOUND)
        self.source.status = "approved"
        other = f.core.Core(self.path, f.CONFIG, self.source,
                            clock=lambda: self.source.now, enabled=True)
        original = self.source.history_page
        calls = []

        def page(issue, lower, upper, cursor):
            calls.append(issue)
            if len(calls) == 1:
                with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
                    other.scan(other_candidate, f.NOW)
            return original(issue, lower, upper, cursor)

        self.source.history_page = page
        try:
            self.engine.scan(self.candidate, f.NOW)
            self.assertEqual(calls, ["T-1", "T-2"])
        finally:
            other.close()

    def test_issued_io_interruption_survives_reopen_without_progress(self):
        def interrupted(*args):
            raise RuntimeError("fixture interruption after issue")

        self.source.history_page = interrupted
        with self.assertRaisesRegex(RuntimeError, "fixture interruption"):
            self.engine.scan(self.candidate, f.NOW)
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM completed_scans").fetchone()[0], 0)
        self.engine.close()
        self.engine = f.core.Core(self.path, f.CONFIG, self.source,
                                  clock=lambda: self.source.now, enabled=True)
        with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
            self.engine.claim(self.candidate, f.NOW)
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_claim_at_window_last_instant_with_fresh_cut(self):
        self.source.now = "2026-11-30T12:09:59.999999Z"
        self.source.latest_through = self.source.now
        self.engine.scan(self.candidate, self.source.now)
        intent = self.engine.claim(self.candidate, self.source.now)
        self.assertEqual(self.engine.inspect_handoff(intent)["window"], "2026-11-30")
        self.receive(intent)

    def test_new_day_does_not_reuse_old_scan(self):
        self.engine.scan(self.candidate, f.NOW)
        self.source.now = "2026-12-01T12:00:00Z"
        with self.assertRaisesRegex(f.core.Hold, "proof-cut-invalid"):
            self.engine.claim(self.candidate, self.source.now)
        self.source.latest_through = self.source.now
        self.engine.scan(self.candidate, self.source.now)
        intent = self.engine.claim(self.candidate, self.source.now)
        self.assertEqual(self.engine.inspect_handoff(intent)["window"], "2026-12-01")

    def test_reconciled_late_intent_cannot_be_carried_to_next_day(self):
        self.engine.scan(self.candidate, f.NOW)
        intent = self.engine.claim(self.candidate, f.NOW)
        self.source.now = "2026-11-30T12:10:00Z"
        with self.assertRaisesRegex(f.core.Hold, "receiver-expired"):
            self.receive(intent)
        self.engine.close()
        self.source.now = "2026-12-01T12:00:00Z"
        self.source.latest_through = self.source.now
        self.engine = f.core.Core(self.path, f.CONFIG, self.source,
                                  clock=lambda: self.source.now, enabled=True)
        with self.assertRaises(f.core.Hold):
            self.receive(intent)
        self.engine.scan(self.candidate, self.source.now)
        with self.assertRaisesRegex(f.core.Hold, "window-already-claimed-reconcile"):
            self.engine.claim(self.candidate, self.source.now)

    def test_future_scan_cut_and_freshness_just_below_30_seconds(self):
        with self.assertRaisesRegex(f.core.Hold, "scan-bound-in-future"):
            self.engine.scan(self.candidate, "2026-11-30T12:00:01Z")
        self.engine.scan(self.candidate, f.NOW)
        self.source.now = "2026-11-30T12:00:29.999999Z"
        self.source.latest_through = self.source.now
        intent = self.engine.claim(self.candidate, self.source.now)
        self.receive(intent)

    def test_crash_before_failure_commit_preserves_owner_and_watermark(self):
        attempt, generation = self.engine.reserve_source("scan", candidate=self.candidate)
        transaction = self.engine.transaction
        @contextmanager
        def crash():
            with transaction():
                yield
                raise RuntimeError("fixture crash before commit")
        self.engine.transaction = crash
        with self.assertRaisesRegex(RuntimeError, "before commit"):
            self.engine.finish_source(attempt, generation, "failure", received=f.NOW, delay=60,
                                      candidate=self.candidate)
        self.engine.transaction = transaction
        self.engine.close()
        self.engine = f.core.Core(self.path, f.CONFIG, self.source,
                                  clock=lambda: self.source.now, enabled=True)
        self.assertEqual(self.engine.db.execute("SELECT owner,failures FROM source_gate").fetchone(),
                         (attempt, 0))
        self.assertEqual(self.engine.db.execute("SELECT watermark FROM metadata").fetchone()[0], f.CUTOFF)
        with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
            self.engine.scan(self.candidate, f.NOW)

    def test_missing_or_mixed_scan_and_proof_cuts_hold(self):
        original_page = self.source.history_page
        def missing_cut(*args):
            page = original_page(*args)
            del page["as_of"]
            return page
        self.source.history_page = missing_cut
        with self.assertRaisesRegex(f.core.Hold, "page-invalid"):
            self.engine.scan(self.candidate, f.NOW)
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM completed_scans").fetchone()[0], 0)
        self.source.history_page = original_page
        self.engine.scan(self.candidate, f.NOW)
        self.source.attestation_changes["as_of"] = "2026-11-30T11:59:59Z"
        with self.assertRaisesRegex(f.core.Hold, "repository-evidence-mismatch"):
            self.engine.claim(self.candidate, f.NOW)
        self.source.attestation_changes.clear()
        self.source.observation_changes["as_of"] = "2026-11-30T11:59:59Z"
        with self.assertRaisesRegex(f.core.Hold, "approval-observation-mismatch"):
            self.engine.claim(self.candidate, f.NOW)
        self.source.observation_changes.clear()
        self.source.proof_remove = "as_of"
        with self.assertRaisesRegex(f.core.Hold, "approval-binding-unverified"):
            self.engine.claim(self.candidate, f.NOW)
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_claim_must_not_bypass_pending_retry(self):
        self.engine.scan(self.candidate, f.NOW)
        self.source.page_mode = "failure"
        with self.assertRaises(f.core.Hold):
            self.engine.scan(self.candidate, f.NOW)
        with self.assertRaises(f.core.Hold):
            self.engine.claim(self.candidate, f.NOW)
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_claim_must_not_commit_after_window_close(self):
        self.engine.scan(self.candidate, f.NOW)

        def advance_at_last_read(issue):
            if issue == "T-2":
                self.source.now = "2026-11-30T12:11:00Z"

        self.source.on_binding = advance_at_last_read
        with self.assertRaises(f.core.Hold):
            self.engine.claim(self.candidate, f.NOW)
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_cut_freshness_exactly_30_seconds_is_denied(self):
        self.engine.scan(self.candidate, f.NOW)
        self.source.now = "2026-11-30T12:00:30Z"
        with self.assertRaisesRegex(f.core.Hold, "proof-cut-invalid"):
            self.engine.claim(self.candidate, self.source.now)
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_mixed_proof_cut_is_denied(self):
        self.engine.scan(self.candidate, f.NOW)
        self.source.proof_changes["as_of"] = "2026-11-30T11:59:59Z"
        with self.assertRaisesRegex(f.core.Hold, "approval-binding-unverified"):
            self.engine.claim(self.candidate, f.NOW)
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_window_close_observed_during_read_persists_across_restart(self):
        self.engine.scan(self.candidate, f.NOW)
        self.source.on_binding = lambda issue: setattr(
            self.source, "now", "2026-11-30T12:10:00Z"
        )
        with self.assertRaisesRegex(f.core.Hold, "outside-window"):
            self.engine.claim(self.candidate, f.NOW)
        self.engine.close()
        self.source.now = f.NOW
        self.engine = f.core.Core(
            self.path, f.CONFIG, self.source, clock=lambda: self.source.now, enabled=True
        )
        with self.assertRaisesRegex(f.core.Hold, "clock-regression"):
            self.engine.claim(self.candidate, f.NOW)

    def test_window_closes_after_decision_commit_no_deliverable_return(self):
        self.engine.scan(self.candidate, f.NOW)
        transaction = self.engine.transaction

        @contextmanager
        def controlled_transaction():
            before = self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0]
            with transaction():
                yield
            after = self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0]
            if before == 0 and after == 1:
                self.source.now = "2026-11-30T12:10:00Z"

        self.engine.transaction = controlled_transaction
        intent = self.engine.claim(self.candidate, f.NOW)
        self.engine.transaction = transaction
        self.assertIsInstance(intent, str)
        with self.assertRaisesRegex(f.core.Hold, "receiver-expired"):
            self.receive(intent)
        row = self.engine.db.execute("SELECT id,fence,state FROM handoffs").fetchone()
        self.assertEqual(row[2], "reconciliation-only")
        with self.assertRaisesRegex(f.core.Hold, "handoff-state-conflict"):
            self.engine.mark_ambiguous(row[0], row[1])
        self.engine.record_receipt(row[0], row[1], "verified-queue-receipt")
        self.assertEqual(self.engine.inspect_handoff(row[0])["state"], "received")

    def test_window_closes_after_decision_before_commit(self):
        self.engine.scan(self.candidate, f.NOW)
        transaction = self.engine.transaction
        @contextmanager
        def controlled_transaction():
            before = self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0]
            with transaction():
                yield
                after = self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0]
                if before == 0 and after == 1:
                    self.source.now = "2026-11-30T12:10:00Z"
        self.engine.transaction = controlled_transaction
        intent = self.engine.claim(self.candidate, f.NOW)
        self.engine.transaction = transaction
        self.assertIsInstance(intent, str)
        with self.assertRaisesRegex(f.core.Hold, "receiver-expired"):
            self.receive(intent)
        self.assertEqual(self.engine.db.execute("SELECT state FROM handoffs").fetchone()[0],
                         "reconciliation-only")

    def test_window_closes_while_waiting_for_post_commit_lock(self):
        self.engine.scan(self.candidate, f.NOW)
        intent = self.engine.claim(self.candidate, f.NOW)
        transaction = self.engine.transaction

        @contextmanager
        def controlled_transaction():
            row = self.engine.db.execute(
                "SELECT kind,admitted,active FROM source_attempts ORDER BY generation DESC LIMIT 1"
            ).fetchone()
            if row == ("claim", 5, 0):
                self.source.now = "2026-11-30T12:10:00Z"
            with transaction():
                yield

        self.engine.transaction = controlled_transaction
        with self.assertRaisesRegex(f.core.Hold, "receiver-expired"):
            self.receive(intent)
        self.assertEqual(self.engine.db.execute("SELECT state FROM handoffs").fetchone()[0],
                         "reconciliation-only")

    def test_window_closes_after_postcheck_commit_before_return(self):
        self.engine.scan(self.candidate, f.NOW)
        transaction = self.engine.transaction

        @contextmanager
        def controlled_transaction():
            with transaction():
                yield
            row = self.engine.db.execute(
                "SELECT kind,outcome FROM source_attempts ORDER BY generation DESC LIMIT 1"
            ).fetchone()
            if row == ("claim", "success"):
                self.source.now = "2026-11-30T12:10:00Z"

        self.engine.transaction = controlled_transaction
        intent = self.engine.claim(self.candidate, f.NOW)
        self.engine.transaction = transaction
        self.assertIsInstance(intent, str)
        with self.assertRaisesRegex(f.core.Hold, "receiver-expired"):
            self.receive(intent)
        self.assertEqual(self.engine.inspect_handoff(intent)["state"], "reconciliation-only")

    def test_late_failure_before_final_check_reconciles_committed_intent(self):
        self.engine.scan(self.candidate, f.NOW)
        attempt, generation = self.engine.db.execute(
            "SELECT id,generation FROM source_attempts WHERE kind='scan'"
        ).fetchone()
        other = f.core.Core(self.path, f.CONFIG, self.source,
                            clock=lambda: self.source.now, enabled=True)
        transaction = self.engine.transaction
        triggered = []
        @contextmanager
        def controlled_transaction():
            with transaction():
                yield
            row = self.engine.db.execute("SELECT state FROM handoffs").fetchone()
            if row == ("intent",) and not triggered:
                triggered.append(True)
                with self.assertRaisesRegex(f.core.Hold, "source-outcome-conflict"):
                    other.finish_source(attempt, generation, "failure", received=f.NOW,
                                        delay=60, candidate=self.candidate)
        self.engine.transaction = controlled_transaction
        try:
            intent = self.engine.claim(self.candidate, f.NOW)
            self.assertEqual(triggered, [True])
            self.assertIsInstance(intent, str)
            with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
                self.receive(intent)
            self.assertEqual(self.engine.inspect_handoff(intent)["state"], "intent")
        finally:
            other.close()

    def test_receiver_checks_exact_fresh_intent_and_rejects_tampering(self):
        self.engine.scan(self.candidate, f.NOW)
        intent = self.engine.claim(self.candidate, f.NOW)
        audit = self.engine.inspect_handoff(intent)
        with self.assertRaises(f.core.Hold):
            self.receive(intent, candidate="b" * 64)
        with self.assertRaises(f.core.Hold):
            self.receive(intent, fence=audit["fence"] + 1)
        self.assertIsNone(self.receive(intent))
        self.assertEqual(self.engine.inspect_handoff(intent)["state"], "fixture-accepted")
        with self.assertRaisesRegex(f.core.Hold, "receiver-intent-mismatch"):
            self.receive(intent)

    def test_receiver_rejects_revocation_and_wrong_evidence(self):
        self.engine.scan(self.candidate, f.NOW)
        intent = self.engine.claim(self.candidate, f.NOW)
        self.source.revoked = True
        with self.assertRaisesRegex(f.core.Hold, "receiver-observation-invalid"):
            self.receive(intent)
        self.assertEqual(self.engine.inspect_handoff(intent)["state"], "reconciliation-only")
        self.source.revoked = False
        with self.assertRaisesRegex(f.core.Hold, "receiver-intent-mismatch"):
            self.receive(intent)

    def test_receiver_rejects_wrong_evidence(self):
        self.engine.scan(self.candidate, f.NOW)
        intent = self.engine.claim(self.candidate, f.NOW)
        self.source.evidence = "b" * 64
        with self.assertRaisesRegex(f.core.Hold, "receiver-observation-invalid"):
            self.receive(intent)
        self.assertEqual(self.engine.inspect_handoff(intent)["state"], "reconciliation-only")

    def test_receiver_rejects_tampered_persisted_event(self):
        self.engine.scan(self.candidate, f.NOW)
        intent = self.engine.claim(self.candidate, f.NOW)
        self.engine.db.execute("UPDATE handoffs SET events=? WHERE id=?",
                               ('{"T-1":"other","T-2":"event"}', intent))
        with self.assertRaisesRegex(f.core.Hold, "receiver-newer-status"):
            self.receive(intent)
        self.assertEqual(self.engine.inspect_handoff(intent)["state"], "reconciliation-only")

    def test_receiver_rejects_late_or_stale_and_marks_reconciliation(self):
        self.engine.scan(self.candidate, f.NOW)
        intent = self.engine.claim(self.candidate, f.NOW)
        self.source.now = "2026-11-30T12:00:30Z"
        with self.assertRaisesRegex(f.core.Hold, "receiver-expired"):
            self.receive(intent)
        self.assertEqual(self.engine.inspect_handoff(intent)["state"], "reconciliation-only")
        self.source.now = "2026-11-30T12:10:00Z"
        with self.assertRaises(f.core.Hold):
            self.receive(intent)
        fence = self.engine.inspect_handoff(intent)["fence"]
        self.engine.record_receipt(intent, fence, "verified-queue-receipt")
        self.assertEqual(self.engine.inspect_handoff(intent)["state"], "received")

    def test_receiver_rejects_ambiguous_intent(self):
        self.engine.scan(self.candidate, f.NOW)
        intent = self.engine.claim(self.candidate, f.NOW)
        self.engine.mark_ambiguous(intent, self.engine.inspect_handoff(intent)["fence"])
        with self.assertRaisesRegex(f.core.Hold, "receiver-intent-mismatch"):
            self.receive(intent)

    def test_receiver_at_exact_close_reconciles_without_delivery(self):
        self.engine.scan(self.candidate, f.NOW)
        intent = self.engine.claim(self.candidate, f.NOW)
        self.source.now = "2026-11-30T12:10:00Z"
        with self.assertRaisesRegex(f.core.Hold, "receiver-expired"):
            self.receive(intent)
        self.assertEqual(self.engine.inspect_handoff(intent)["state"], "reconciliation-only")

    def test_receiver_clock_advance_during_proof_reads_is_reconciliation_only(self):
        self.engine.scan(self.candidate, f.NOW)
        intent = self.engine.claim(self.candidate, f.NOW)
        self.source.on_binding = lambda issue: setattr(
            self.source, "now", "2026-11-30T12:10:00Z"
        )
        with self.assertRaisesRegex(f.core.Hold, "receiver-expired"):
            self.receive(intent)
        self.assertEqual(self.engine.inspect_handoff(intent)["state"], "reconciliation-only")

    def test_interrupted_owner_survives_reopen_requires_exact_verified_recovery(self):
        attempt, fence = self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine.close()
        self.engine = f.core.Core(
            self.path, f.CONFIG, self.source, clock=lambda: self.source.now, enabled=True
        )
        with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
            self.engine.scan(self.candidate, f.NOW)
        proof = {"attempt": attempt, "generation": fence, "outcome": "not-issued", "verified": True}
        with self.assertRaisesRegex(f.core.Hold, "source-recovery-unverified"):
            self.engine.recover_source(attempt, fence, proof)
        self.engine.recovery_verifier = lambda identity, generation, value: (
            identity == attempt and generation == fence and value == proof
        )
        with self.assertRaisesRegex(f.core.Hold, "source-recovery-unverified"):
            self.engine.recover_source(attempt, fence + 1, proof)
        self.engine.recover_source(attempt, fence, proof)
        self.engine.scan(self.candidate, f.NOW)

    def test_retry_blocks_claim_even_after_deadline_until_fresh_scan(self):
        attempt, fence = self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine.finish_source(attempt, fence, "failure", received=f.NOW, delay=60,
                                  candidate=self.candidate)
        with self.assertRaisesRegex(f.core.Hold, "source-retry-pending"):
            self.engine.claim(self.candidate, f.NOW)
        self.source.now = "2026-11-30T12:01:00Z"
        with self.assertRaisesRegex(f.core.Hold, "source-retry-pending"):
            self.engine.claim(self.candidate, f.NOW)
        self.engine.scan(self.candidate, self.source.now)
        self.source.latest_through = self.source.now
        intent = self.engine.claim(self.candidate, self.source.now)
        self.assertEqual(self.engine.inspect_handoff(intent)["candidate"], self.candidate)

    def test_failure_replay_is_idempotent_conflict_holds_and_keeps_stricter_deadline(self):
        attempt, fence = self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine.finish_source(attempt, fence, "failure", received=f.NOW, delay=60,
                                  candidate=self.candidate)
        self.engine.finish_source(attempt, fence, "failure", received=f.NOW, delay=60,
                                  candidate=self.candidate)
        self.assertEqual(self.engine.db.execute(
            "SELECT failures,not_before,uncertain FROM source_gate"
        ).fetchone(), (1, "2026-11-30T12:01:00Z", 0))
        with self.assertRaisesRegex(f.core.Hold, "source-outcome-conflict"):
            self.engine.finish_source(attempt, fence, "failure", received=f.NOW, delay=180,
                                      candidate=self.candidate)
        self.assertEqual(self.engine.db.execute(
            "SELECT failures,not_before,uncertain FROM source_gate"
        ).fetchone(), (1, "2026-11-30T12:03:00Z", 1))
        self.engine.close()
        self.engine = f.core.Core(
            self.path, f.CONFIG, self.source, clock=lambda: self.source.now, enabled=True
        )
        with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
            self.engine.scan(self.candidate, f.NOW)

    def test_two_attributable_failures_preserve_max_in_both_arrival_orders(self):
        for late_first in (False, True):
            with self.subTest(late_first=late_first), tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "ledger"
                source = f.Source()
                f.core.create_ledger(path, f.CONFIG)
                engine = f.core.Core(path, f.CONFIG, source, clock=lambda: source.now, enabled=True)
                try:
                    a, ag = engine.reserve_source("scan", candidate=self.candidate)
                    engine.finish_source(a, ag, "failure", received=f.NOW, delay=60,
                                         candidate=self.candidate)
                    source.now = "2026-11-30T12:01:00Z"
                    b, bg = engine.reserve_source("scan", candidate=self.candidate)

                    def later_a():
                        with self.assertRaisesRegex(f.core.Hold, "source-outcome-conflict"):
                            engine.finish_source(a, ag, "failure", received=f.NOW, delay=180,
                                                 candidate=self.candidate)

                    def failure_b():
                        engine.finish_source(b, bg, "failure", received=source.now, delay=30,
                                             candidate=self.candidate)

                    if late_first:
                        later_a()
                        failure_b()
                    else:
                        failure_b()
                        later_a()
                    self.assertEqual(engine.db.execute(
                        "SELECT failures,not_before,uncertain FROM source_gate"
                    ).fetchone(), (2, "2026-11-30T12:03:00Z", 1))
                    engine.close()
                    engine = f.core.Core(path, f.CONFIG, source, clock=lambda: source.now, enabled=True)
                    with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
                        engine.scan(self.candidate, f.NOW)
                finally:
                    engine.close()

    def test_late_failure_after_success_stays_fail_closed_on_reopen(self):
        a, ag = self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine.finish_source(a, ag, "failure", received=f.NOW, delay=60,
                                  candidate=self.candidate)
        self.source.now = "2026-11-30T12:01:00Z"
        self.engine.scan(self.candidate, self.source.now)
        with self.assertRaisesRegex(f.core.Hold, "source-outcome-conflict"):
            self.engine.finish_source(a, ag, "failure", received=f.NOW, delay=180,
                                      candidate=self.candidate)
        self.engine.close()
        self.engine = f.core.Core(self.path, f.CONFIG, self.source,
                                  clock=lambda: self.source.now, enabled=True)
        self.assertEqual(self.engine.db.execute(
            "SELECT failures,not_before,uncertain FROM source_gate"
        ).fetchone(), (1, "2026-11-30T12:03:00Z", 1))
        with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
            self.engine.claim(self.candidate, self.source.now)

    def test_stale_success_and_failure_cannot_clear_current_owner(self):
        attempt, generation = self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine.finish_source(attempt, generation, "failure", received=f.NOW, delay=60,
                                  candidate=self.candidate)
        self.source.now = "2026-11-30T12:01:00Z"
        current, fence = self.engine.reserve_source("scan", candidate=self.candidate)
        with self.assertRaisesRegex(f.core.Hold, "source-outcome-conflict"):
            self.engine.finish_source(attempt, generation, "success")
        with self.assertRaisesRegex(f.core.Hold, "source-attempt-not-owner"):
            with self.engine.transaction():
                self.engine._complete_scan_source(current, fence)
        self.assertEqual(self.engine.db.execute("SELECT watermark FROM metadata").fetchone()[0], f.CUTOFF)
        self.assertEqual(self.engine.db.execute("SELECT owner,failures,uncertain FROM source_gate").fetchone(),
                         (current, 1, 1))

    def test_before_exact_after_deadline_scan_and_claim(self):
        attempt, generation = self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine.finish_source(attempt, generation, "failure", received=f.NOW, delay=60,
                                  candidate=self.candidate)
        calls = []
        original = self.source.history_page
        def page(*args):
            calls.append(True)
            return original(*args)
        self.source.history_page = page
        self.source.now = "2026-11-30T12:00:59Z"
        with self.assertRaisesRegex(f.core.Hold, "retry-after-not-elapsed"):
            self.engine.scan(self.candidate, self.source.now)
        self.assertEqual(calls, [])
        for value in ("2026-11-30T12:01:00Z", "2026-11-30T12:01:01Z"):
            self.source.now = value
            with self.assertRaisesRegex(f.core.Hold, "source-retry-pending"):
                self.engine.claim(self.candidate, value)
        self.source.latest_through = self.source.now
        self.engine.scan(self.candidate, self.source.now)
        self.assertTrue(calls)
        intent = self.engine.claim(self.candidate, self.source.now)
        self.assertEqual(self.engine.inspect_handoff(intent)["candidate"], self.candidate)

    def test_unknown_schema_fails_closed(self):
        self.engine.close()
        import sqlite3
        db = sqlite3.connect(self.path)
        db.execute("PRAGMA user_version=999")
        db.close()
        try:
            with self.assertRaisesRegex(f.core.Hold, "ledger-schema"):
                f.core.Core(self.path, f.CONFIG, self.source,
                            clock=lambda: self.source.now, enabled=True)
        finally:
            # Reopen the fixture solely so tearDown can close the same handle.
            db = sqlite3.connect(self.path)
            db.execute("PRAGMA user_version=7")
            db.close()
            self.engine = f.core.Core(self.path, f.CONFIG, self.source,
                                      clock=lambda: self.source.now, enabled=True)

    def test_orphaned_inflight_attempt_fails_closed_on_reopen(self):
        self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine.db.execute("UPDATE source_gate SET owner=NULL WHERE id=1")
        self.engine.close()
        try:
            with self.assertRaisesRegex(f.core.Hold, "ledger-corrupt"):
                f.core.Core(self.path, f.CONFIG, self.source,
                            clock=lambda: self.source.now, enabled=True)
        finally:
            import sqlite3
            db = sqlite3.connect(self.path)
            db.execute("UPDATE source_gate SET owner=(SELECT id FROM source_attempts "
                       "WHERE outcome='in-flight') WHERE id=1")
            db.commit()
            db.close()
            self.engine = f.core.Core(self.path, f.CONFIG, self.source,
                                      clock=lambda: self.source.now, enabled=True)

    def test_decision_clock_after_write_lock_denies_at_close(self):
        self.engine.scan(self.candidate, f.NOW)
        transaction = self.engine.transaction

        @contextmanager
        def controlled_transaction():
            row = self.engine.db.execute(
                "SELECT kind,admitted,active FROM source_attempts ORDER BY generation DESC LIMIT 1"
            ).fetchone()
            if row == ("claim", 5, 0):
                self.source.now = "2026-11-30T12:10:00Z"
            with transaction():
                yield

        self.engine.transaction = controlled_transaction
        with self.assertRaisesRegex(f.core.Hold, "outside-window"):
            self.engine.claim(self.candidate, f.NOW)
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_invalid_time_before_return_is_reconciliation_only(self):
        self.engine.scan(self.candidate, f.NOW)
        transaction = self.engine.transaction

        @contextmanager
        def controlled_transaction():
            with transaction():
                yield
            row = self.engine.db.execute(
                "SELECT kind,outcome FROM source_attempts ORDER BY generation DESC LIMIT 1"
            ).fetchone()
            if row == ("claim", "success"):
                self.source.now = "invalid"

        self.engine.transaction = controlled_transaction
        intent = self.engine.claim(self.candidate, f.NOW)
        self.engine.transaction = transaction
        self.assertIsInstance(intent, str)
        with self.assertRaisesRegex(f.core.Hold, "invalid-time"):
            self.receive(intent)
        self.assertEqual(self.engine.db.execute("SELECT state FROM handoffs").fetchone()[0],
                         "intent")
        self.source.now = "2026-11-30T12:10:00Z"
        with self.assertRaisesRegex(f.core.Hold, "receiver-expired"):
            self.receive(intent)
        self.assertEqual(self.engine.inspect_handoff(intent)["state"], "reconciliation-only")

    def test_public_success_cannot_clear_retry_without_complete_scan(self):
        attempt, fence = self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine.finish_source(attempt, fence, "failure", received=f.NOW, delay=60,
                                  candidate=self.candidate)
        self.source.now = "2026-11-30T12:01:00Z"
        attempt, fence = self.engine.reserve_source("scan", candidate=self.candidate)
        with self.assertRaisesRegex(f.core.Hold, "scan-requires-atomic-completion"):
            self.engine.finish_source(attempt, fence, "success")
        self.assertEqual(self.engine.db.execute(
            "SELECT failures,not_before FROM source_gate"
        ).fetchone(), (1, "2026-11-30T12:01:00Z"))

    def test_recovery_of_verified_failure_preserves_deadline_and_budget(self):
        attempt, fence = self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine.close()
        self.engine = f.core.Core(
            self.path, f.CONFIG, self.source, clock=lambda: self.source.now, enabled=True
        )
        proof = {"attempt": attempt, "generation": fence, "outcome": "failure",
                 "verified": True, "received": f.NOW, "delay": 60, "candidate": self.candidate}
        self.engine.recovery_verifier = lambda identity, generation, value: (
            identity == attempt and generation == fence and value == proof
        )
        self.engine.recover_source(attempt, fence, proof)
        self.engine.recover_source(attempt, fence, proof)
        self.assertEqual(self.engine.db.execute(
            "SELECT failures,not_before,uncertain FROM source_gate"
        ).fetchone(), (1, "2026-11-30T12:01:00Z", 0))
        with self.assertRaisesRegex(f.core.Hold, "retry-after-not-elapsed"):
            self.engine.scan(self.candidate, f.NOW)
        with self.assertRaisesRegex(f.core.Hold, "source-retry-pending"):
            self.engine.claim(self.candidate, f.NOW)

    def test_exhaustion_is_global_and_persists_after_reopen(self):
        attempt, fence = self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine.finish_source(attempt, fence, "failure", received=f.NOW, delay=60,
                                  candidate=self.candidate)
        self.source.now = "2026-11-30T12:01:00Z"
        attempt, fence = self.engine.reserve_source("scan", candidate=self.candidate)
        self.engine.finish_source(attempt, fence, "failure", received=self.source.now, delay=30,
                                  candidate=self.candidate)
        self.engine.close()
        self.source.now = "2026-11-30T12:10:00Z"
        self.engine = f.core.Core(
            self.path, f.CONFIG, self.source, clock=lambda: self.source.now, enabled=True
        )
        with self.assertRaisesRegex(f.core.Hold, "retry-exhausted"):
            self.engine.scan(self.candidate, f.NOW)
        with self.assertRaisesRegex(f.core.Hold, "source-retry-pending"):
            self.engine.claim(self.candidate, f.NOW)

    def test_other_source_reads_cannot_bypass_an_owned_gate(self):
        self.engine.reserve_source("scan", candidate=self.candidate)
        for kind in ("scan", "register", "claim", "receipt"):
            with self.subTest(kind=kind), self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
                self.engine.reserve_source(
                    kind, candidate=self.candidate if kind in {"scan", "claim"} else None
                )

    def test_active_scan_denies_claim_without_mutating_candidate_facts(self):
        self.engine.scan(self.candidate, f.NOW)
        other = f.core.Core(self.path, f.CONFIG, self.source,
                            clock=lambda: self.source.now, enabled=True)
        def snapshot():
            return {table: self.engine.db.execute("SELECT * FROM " + table).fetchall()
                    for table in ("candidates", "bindings", "events", "completed_scans", "handoffs")}
        before = snapshot()
        self.engine.reserve_source("scan", candidate=self.candidate)
        try:
            with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
                other.claim(self.candidate, f.NOW)
            self.assertEqual(snapshot(), before)
        finally:
            other.close()

    def test_foreign_candidate_or_unknown_attempt_cannot_resolve_owner(self):
        attempt, fence = self.engine.reserve_source("scan", candidate=self.candidate)
        with self.assertRaisesRegex(f.core.Hold, "source-candidate-mismatch"):
            self.engine.finish_source(attempt, fence, "failure", received=f.NOW, delay=60,
                                      candidate="b" * 64)
        with self.assertRaisesRegex(f.core.Hold, "source-attempt-unknown"):
            self.engine.finish_source("b" * 64, fence, "failure", received=f.NOW, delay=60,
                                      candidate=self.candidate)
        self.assertEqual(self.engine.db.execute(
            "SELECT owner,generation FROM source_gate"
        ).fetchone(), (attempt, fence))
        with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
            self.engine.claim(self.candidate, f.NOW)

    def test_gate_serializes_real_read_boundaries_across_connections(self):
        self.engine.reserve_source("scan", candidate=self.candidate)
        other = f.core.Core(
            self.path, f.CONFIG, self.source, clock=lambda: self.source.now, enabled=True
        )
        calls = []
        self.source.attest = lambda *_: calls.append("attest")
        self.source.observe = lambda *_: calls.append("observe")
        self.source.verify_receipt = lambda *_: calls.append("receipt")
        bindings = {
            issue: {"epoch": "epoch", "evidence_digest": f.DIGEST,
                    "evidence_revision": "evidence-revision-1", "evidence_at": f.BOUND}
            for issue in f.MANIFEST["tickets"]
        }
        try:
            for operation in (
                lambda: other.register(f.MANIFEST, bindings, f.BOUND),
                lambda: other.claim(self.candidate, f.NOW),
                lambda: other.record_receipt("a" * 64, 1, "fixture-receipt"),
            ):
                with self.assertRaisesRegex(f.core.Hold, "source-gate-held"):
                    operation()
            self.assertEqual(calls, [])
        finally:
            other.close()
