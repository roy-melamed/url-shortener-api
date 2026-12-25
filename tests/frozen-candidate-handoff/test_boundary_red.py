"""Regression predicates for the adjudicated source, cut, and return boundaries."""
from contextlib import contextmanager
from pathlib import Path
import tempfile
import unittest

import test_core as f


class BoundaryRegressions(unittest.TestCase):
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

    def test_retired_owner_must_not_enter_adapter(self):
        old = self.engine.reserve_source("scan", candidate=self.candidate)
        other = f.core.Core(self.path, f.CONFIG, self.source,
                            clock=lambda: self.source.now, enabled=True)
        other.recovery_verifier = lambda *args: True
        proof = {"attempt": old[0], "generation": old[1], "outcome": "not-issued", "verified": True}
        calls = []
        page = self.source.history_page
        def counted(*args):
            calls.append(args)
            return page(*args)
        self.source.history_page = counted
        try:
            other.recover_source(*old, proof)
            new = other.reserve_source("scan", candidate=self.candidate)
            with self.assertRaises(f.core.Hold):
                self.engine._scan(self.candidate, f.NOW, old)
            self.assertEqual(calls, [], "retired owner invoked source before being fenced")
            self.assertEqual(other.db.execute("SELECT owner,generation FROM source_gate").fetchone(), new)
            other._scan(self.candidate, f.NOW, new)
            self.assertEqual(len(calls), 2)
            self.assertEqual(other.db.execute(
                "SELECT upper_bound FROM completed_scans WHERE candidate=?", (self.candidate,)
            ).fetchone(), (f.NOW,))
        finally:
            other.close()

    def test_recovery_during_and_between_admitted_pages_stays_held(self):
        other = f.core.Core(self.path, f.CONFIG, self.source,
                            clock=lambda: self.source.now, enabled=True,
                            recovery_verifier=lambda *args: True)
        original_page = self.source.history_page
        original_read = self.engine._read_source
        phases = []
        def current_owner():
            return self.engine.db.execute(
                "SELECT owner,generation FROM source_gate WHERE id=1"
            ).fetchone()
        def no_io_proof(owner):
            return {"attempt": owner[0], "generation": owner[1],
                    "outcome": "not-issued", "verified": True}
        def page(*args):
            if not phases:
                owner = current_owner()
                with self.assertRaisesRegex(f.core.Hold, "source-io-unresolved"):
                    other.recover_source(*owner, no_io_proof(owner))
                phases.append("admitted")
            return original_page(*args)
        def read(owner, operation, *args):
            result = original_read(owner, operation, *args)
            if phases == ["admitted"]:
                with self.assertRaisesRegex(f.core.Hold, "source-recovery-stale"):
                    other.recover_source(*owner, no_io_proof(owner))
                phases.append("between-pages")
            return result
        self.source.history_page = page
        self.engine._read_source = read
        try:
            self.engine.scan(self.candidate, f.NOW)
            self.assertEqual(phases, ["admitted", "between-pages"])
        finally:
            other.close()

    def test_shared_ticket_event_after_candidate_cut_must_not_qualify(self):
        self.engine.scan(self.candidate, f.NOW)
        second = dict(f.MANIFEST, tickets=["T-1"], ref="refs/frozen/second")
        self.source.status = "ev"
        self.source.epoch = "epoch-2"
        second_id = self.engine.register(second, {"T-1": {
            "epoch": "epoch-2", "evidence_digest": f.DIGEST,
            "evidence_revision": "evidence-revision-1", "evidence_at": f.BOUND}}, f.BOUND)
        self.source.status = "approved"
        self.source.now = "2026-11-30T12:00:10Z"
        self.source.event_time = "2026-11-30T12:00:05Z"
        original_page = self.source.history_page
        def later_page(*args):
            page = original_page(*args)
            for event in page["events"]:
                event["id"] = "newer-event"
            return page
        self.source.history_page = later_page
        self.engine.scan(second_id, self.source.now)
        self.source.history_page = original_page
        self.source.epoch = "epoch"
        self.source.latest_through = self.source.now
        observe = self.source.observe
        def latest(issue, as_of=None):
            result = observe(issue, as_of)
            if issue == "T-1":
                result["latest_event"] = "newer-event"
            return result
        self.source.observe = latest
        with self.assertRaises(f.core.Hold):
            self.engine.claim(self.candidate, self.source.now)
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_final_owner_release_returns_only_opaque_audit_id(self):
        self.source.now = "2026-11-30T12:09:59Z"
        self.source.latest_through = self.source.now
        self.engine.scan(self.candidate, self.source.now)
        transaction = self.engine.transaction
        @contextmanager
        def after_release():
            with transaction():
                yield
            row = self.engine.db.execute(
                "SELECT kind,outcome FROM source_attempts ORDER BY generation DESC LIMIT 1"
            ).fetchone()
            if row == ("claim", "success"):
                self.source.now = "2026-11-30T12:10:00Z"
        self.engine.transaction = after_release
        result = self.engine.claim(self.candidate, "2026-11-30T12:09:59Z")
        self.assertIsInstance(result, str, "producer exposed payload rather than opaque audit ID")
        self.assertEqual(self.source.now, "2026-11-30T12:10:00Z")
        audit = self.engine.inspect_handoff(result)
        self.assertEqual(audit["state"], "intent")
        self.engine.transaction = transaction
        self.engine.close()
        self.engine = f.core.Core(self.path, f.CONFIG, self.source,
                                  clock=lambda: self.source.now, enabled=True)
        def receive():
            return self.engine.fixture_receiver_check(
                result, candidate=self.candidate, fence=audit["fence"])
        with self.assertRaisesRegex(f.core.Hold, "receiver-expired"):
            receive()
        self.assertEqual(self.engine.inspect_handoff(result)["state"], "reconciliation-only")
        self.source.now = "2026-11-30T12:11:00Z"
        with self.assertRaises(f.core.Hold):
            receive()
        self.engine.record_receipt(result, audit["fence"], "verified-queue-receipt")
        self.assertEqual(self.engine.inspect_handoff(result)["state"], "received")
        self.source.now = "2026-12-01T12:00:00Z"
        with self.assertRaises(f.core.Hold):
            receive()
        self.assertEqual(self.engine.inspect_handoff(result)["attempts"], 0)

    def test_known_newer_revocation_never_falls_back_to_old_approval(self):
        self.engine.scan(self.candidate, f.NOW)
        manifest = dict(f.MANIFEST, tickets=["T-1"], ref="refs/frozen/revoked")
        self.source.status = "ev"
        self.source.epoch = "epoch-2"
        second = self.engine.register(manifest, {"T-1": {
            "epoch": "epoch-2", "evidence_digest": f.DIGEST,
            "evidence_revision": "evidence-revision-1", "evidence_at": f.BOUND}}, f.BOUND)
        self.source.status = "approved"
        self.source.now = "2026-11-30T12:00:10Z"
        def revoked_page(issue, lower, upper, cursor):
            return {"events": [{"id": "revocation", "issue": issue, "from": "approved",
                                "to": "ev", "actor": "other",
                                "at": "2026-11-30T12:00:05Z"}],
                    "next": None, "complete": True, "as_of": upper}
        page = self.source.history_page
        self.source.history_page = revoked_page
        self.engine.scan(second, self.source.now)
        self.source.history_page = page
        self.source.epoch = "epoch"
        self.source.latest_through = self.source.now
        with self.assertRaisesRegex(f.core.Hold, "newer-status-requires-scan"):
            self.engine.claim(self.candidate, self.source.now)
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_receiver_accepts_exact_once_without_delivery(self):
        self.engine.scan(self.candidate, f.NOW)
        self.source.deliver = lambda *args: self.fail("fixture attempted a delivery")
        result = self.engine.claim(self.candidate, f.NOW)
        self.assertIsInstance(result, str)
        audit = self.engine.inspect_handoff(result)
        self.assertEqual(audit["events"], {"T-1": "event", "T-2": "event"})
        self.engine.fixture_receiver_check(result, candidate=self.candidate, fence=audit["fence"])
        self.assertEqual(self.engine.inspect_handoff(result)["state"], "fixture-accepted")
        with self.assertRaisesRegex(f.core.Hold, "receiver-intent-mismatch"):
            self.engine.fixture_receiver_check(result, candidate=self.candidate, fence=audit["fence"])
        self.assertEqual(self.engine.inspect_handoff(result)["state"], "fixture-accepted")

    def test_receiver_holds_on_known_newer_shared_ticket_revocation(self):
        manifest = dict(f.MANIFEST, tickets=["T-1"], ref="refs/frozen/receiver-other")
        self.source.status = "ev"
        self.source.epoch = "epoch-2"
        second = self.engine.register(manifest, {"T-1": {
            "epoch": "epoch-2", "evidence_digest": f.DIGEST,
            "evidence_revision": "evidence-revision-1", "evidence_at": f.BOUND}}, f.BOUND)
        self.source.status = "approved"
        self.source.epoch = "epoch"
        self.engine.scan(self.candidate, f.NOW)
        result = self.engine.claim(self.candidate, f.NOW)
        audit = self.engine.inspect_handoff(result)
        self.source.now = "2026-11-30T12:00:10Z"
        self.source.latest_through = self.source.now
        page = self.source.history_page
        self.source.history_page = lambda issue, lower, upper, cursor: {
            "events": [{"id": "revocation", "issue": issue, "from": "approved", "to": "ev",
                        "actor": "other", "at": "2026-11-30T12:00:05Z"}],
            "next": None, "complete": True, "as_of": upper}
        self.engine.scan(second, self.source.now)
        self.source.history_page = page
        with self.assertRaisesRegex(f.core.Hold, "receiver-newer-status"):
            self.engine.fixture_receiver_check(result, candidate=self.candidate, fence=audit["fence"])
        self.assertEqual(self.engine.inspect_handoff(result)["state"], "reconciliation-only")
