import importlib.util
import copy
from pathlib import Path
import tempfile
from concurrent.futures import ThreadPoolExecutor
import unittest

PATH = Path(__file__).resolve().parents[2] / "tools/frozen-candidate-handoff/core.py"
spec = importlib.util.spec_from_file_location("candidate_core", PATH)
core = importlib.util.module_from_spec(spec)
spec.loader.exec_module(core)

CUTOFF = "2026-11-30T08:00:00Z"
BOUND = "2026-11-30T09:00:00Z"
APPROVED = "2026-11-30T10:00:00Z"
NOW = "2026-11-30T12:00:00Z"
ONE = "1" * 40
TWO = "2" * 40
THREE = "3" * 40
DIGEST = "a" * 64
CONFIG = {
    "version": 1, "roy": "roy-id", "evidence_status": "ev", "approved_status": "approved",
    "cutoff": CUTOFF, "window_start_minute": 720, "window_duration_minutes": 10,
    "overlap_seconds": 900, "max_pages": 4, "max_retries": 2, "consumed_event_ids": ["10694"],
}
MANIFEST = {
    "version": 1, "repository": "repo", "project": "project", "ref": "refs/frozen/1",
    "sha": ONE, "tree": TWO, "main": THREE, "tickets": ["T-1", "T-2"], "commits": [ONE],
    "pull_requests": ["PR-1"],
    "pam": {"verdict": "PASS", "candidate": ONE, "evidence": "evidence-id", "digest": DIGEST},
}


class Source:
    def __init__(self):
        self.status = "ev"
        self.invalid_attestation = False
        self.bad_issue = None
        self.page_mode = "ok"
        self.revoked = False
        self.latest = "event"
        self.evidence = DIGEST
        self.revision = "evidence-revision-1"
        self.receipt_ok = True
        self.event_time = APPROVED
        self.latest_through = NOW
        self.now = NOW
        self.failure_received_at = None
        self.candidate = core.digest(MANIFEST)
        self.proof_changes = {}
        self.proof_remove = None
        self.observation_changes = {}
        self.on_binding = None
        self.attestation_changes = {}
        self.epoch = "epoch"

    def attest(self, m, as_of=None):
        self.candidate = core.digest(m)
        result = {
            "repository": m["repository"], "project": m["project"], "ref": m["ref"],
            "sha": m["sha"], "tree": m["tree"], "main": m["main"],
            "tickets": m["tickets"], "commits": [] if self.invalid_attestation else m["commits"],
            "pull_requests": m["pull_requests"],
            "immutable_ref": True, "baseline_content_included": True, "complete_net_new": True,
            "pam_evidence_digest": m["pam"]["digest"],
        }
        if as_of is not None:
            result["as_of"] = as_of
        result.update(self.attestation_changes)
        return result

    def observe(self, issue, as_of=None):
        base = {"issue": issue, "status": self.status, "epoch": self.epoch,
                "evidence_digest": self.evidence, "evidence_revision": self.revision,
                "conflicting_binding": issue == self.bad_issue, "candidate": self.candidate,
                "pam_digest": DIGEST, "binding_verified": True}
        if self.status == "ev":
            base["evidence_at"] = BOUND
        else:
            base.update(revoked=self.revoked, latest_event=self.latest, history_complete_through=self.latest_through)
            if as_of is not None:
                base["as_of"] = as_of
        base.update(self.observation_changes)
        return base

    def history_page(self, issue, lower, upper, cursor):
        if self.page_mode == "failure":
            if self.failure_received_at is not None:
                self.now = self.failure_received_at
            raise core.Retryable(60)
        if self.page_mode == "partial":
            return {"events": [], "next": "same", "complete": False, "as_of": upper}
        if self.page_mode == "two-pages" and cursor is None:
            return {"events": [], "next": "next", "complete": False, "as_of": upper}
        if self.page_mode == "missing" and issue == "T-2":
            return {"events": [], "next": None, "complete": True, "as_of": upper}
        e = {"id": "event", "issue": issue, "from": "ev", "to": "approved",
             "actor": "roy-id", "at": self.event_time}
        if self.page_mode == "wrong-actor":
            e["actor"] = "not-roy"
        if self.page_mode == "wrong-path":
            e["from"] = "other"
        if self.page_mode == "consumed":
            e["id"] = "10694"
        events = [e]
        if self.page_mode == "revoked-event":
            events = [{"id": "revocation", "issue": issue, "from": "approved",
                       "to": "ev", "actor": "another-id", "at": "2026-11-30T11:59:00Z"}]
        events = [event for event in events
                  if core.timestamp(lower) <= core.timestamp(event["at"]) <= core.timestamp(upper)]
        return {"events": events, "next": None, "complete": True, "as_of": upper}

    def approval_binding(self, issue, event_id, as_of=None):
        if self.on_binding:
            self.on_binding(issue)
        proof = {"issue": issue, "event_id": event_id, "candidate": self.candidate,
                 "epoch": "epoch", "evidence_digest": self.evidence,
                 "evidence_revision": self.revision, "pam_digest": DIGEST, "verified": True}
        if as_of is not None:
            proof["as_of"] = as_of
        proof.update(self.proof_changes)
        if self.proof_remove:
            proof.pop(self.proof_remove)
        return proof

    def verify_receipt(self, handoff, candidate, receipt):
        return self.receipt_ok and receipt == "verified-queue-receipt"


class CoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "ledger.sqlite"
        self.source = Source()
        core.create_ledger(self.path, CONFIG)
        self.engine = core.Core(self.path, CONFIG, self.source, clock=lambda: self.source.now, enabled=True)
        self.bindings = {x: {"epoch": "epoch", "evidence_digest": DIGEST,
                             "evidence_revision": "evidence-revision-1", "evidence_at": BOUND}
                         for x in MANIFEST["tickets"]}

    def tearDown(self):
        self.engine.close()
        self.temp.cleanup()

    def register(self):
        original = self.source.now
        last = self.engine.db.execute("SELECT last_clock FROM metadata").fetchone()[0]
        if original == NOW and (last is None or core.timestamp(last) <= core.timestamp(BOUND)):
            self.source.now = BOUND
        try:
            return self.engine.register(MANIFEST, self.bindings, BOUND)
        finally:
            self.source.now = original

    def ready(self):
        candidate = self.register()
        self.source.status = "approved"
        self.engine.scan(candidate, NOW)
        return candidate

    def test_default_off_and_missing_corrupt_ledger_hold(self):
        with self.assertRaisesRegex(core.Hold, "disabled"):
            core.Core(self.path, CONFIG, self.source)
        with self.assertRaisesRegex(core.Hold, "ledger-missing"):
            core.Core(self.path.parent / "missing", CONFIG, self.source, enabled=True)
        corrupt = self.path.parent / "corrupt"
        corrupt.write_text("not sqlite")
        with self.assertRaisesRegex(core.Hold, "ledger-corrupt"):
            core.Core(corrupt, CONFIG, self.source, clock=lambda: self.source.now, enabled=True)

    def test_exact_binding_and_attestation_are_required(self):
        self.source.invalid_attestation = True
        with self.assertRaisesRegex(core.Hold, "repository-evidence-mismatch"):
            self.register()
        self.source.invalid_attestation = False
        self.source.bad_issue = "T-2"
        with self.assertRaisesRegex(core.Hold, "binding-observation-mismatch"):
            self.register()
        self.source.bad_issue = None
        candidate = self.register()
        alternate = dict(MANIFEST, ref="refs/frozen/other")
        with self.assertRaisesRegex(core.Hold, "binding-conflict"):
            self.engine.register(alternate, self.bindings, BOUND)
        self.assertTrue(candidate)

    def test_approval_claim_receipt_restart_and_duplicate(self):
        candidate = self.ready()
        claim = self.engine.claim(candidate, NOW)
        audit = self.engine.inspect_handoff(claim)
        self.assertEqual(audit["events"], {"T-1": "event", "T-2": "event"})
        self.engine.mark_ambiguous(claim, audit["fence"])
        self.engine.close()
        self.engine = core.Core(self.path, CONFIG, self.source, clock=lambda: self.source.now, enabled=True)
        self.assertEqual(self.engine.inspect_handoff(claim)["state"], "ambiguous")
        with self.assertRaisesRegex(core.Hold, "window-already-claimed-reconcile"):
            self.engine.claim(candidate, NOW)
        with self.assertRaisesRegex(core.Hold, "receipt-unverified"):
            self.engine.record_receipt(claim, audit["fence"], "unverified")
        self.engine.record_receipt(claim, audit["fence"], "verified-queue-receipt")
        row = self.engine.db.execute("SELECT state,attempts,receipt FROM handoffs").fetchone()
        self.assertEqual(row, ("received", 1, "verified-queue-receipt"))
        with self.assertRaisesRegex(core.Hold, "handoff-state-conflict"):
            self.engine.mark_ambiguous(claim, audit["fence"])

    def test_wrong_actor_path_partial_and_revocation_fail_closed(self):
        candidate = self.register()
        self.source.status = "approved"
        for mode in ("wrong-actor", "wrong-path", "missing"):
            self.source.page_mode = mode
            with self.subTest(mode=mode):
                # Separate store avoids deliberately conflicting reused event IDs.
                with tempfile.TemporaryDirectory() as tmp:
                    path = Path(tmp) / "db"
                    core.create_ledger(path, CONFIG)
                    e = core.Core(path, CONFIG, self.source, clock=lambda: self.source.now, enabled=True)
                    self.source.status = "ev"
                    c = e.register(MANIFEST, self.bindings, BOUND)
                    self.source.status = "approved"
                    e.scan(c, NOW)
                    with self.assertRaises(core.Hold):
                        e.claim(c, NOW)
                    e.close()
        self.source.page_mode = "ok"
        self.engine.scan(candidate, NOW)
        self.source.revoked = True
        with self.assertRaisesRegex(core.Hold, "approval-observation-mismatch"):
            self.engine.claim(candidate, NOW)

    def test_page_failure_no_watermark_and_retry_after(self):
        self.source.now = APPROVED
        candidate = self.register()
        self.source.page_mode = "failure"
        self.source.now = APPROVED
        with self.assertRaisesRegex(core.Hold, "retry-deferred"):
            self.engine.scan(candidate, APPROVED)
        self.assertEqual(self.engine.db.execute("SELECT watermark FROM metadata").fetchone()[0], CUTOFF)
        self.engine.close()
        self.engine = core.Core(self.path, CONFIG, self.source, clock=lambda: self.source.now, enabled=True)
        self.source.page_mode = "ok"
        with self.assertRaisesRegex(core.Hold, "retry-after-not-elapsed"):
            self.engine.scan(candidate, APPROVED)
        self.source.now = NOW
        self.engine.scan(candidate, NOW)
        self.assertEqual(self.engine.db.execute("SELECT watermark FROM metadata").fetchone()[0], NOW)

    def test_known_bootstrap_event_is_never_replayed(self):
        candidate = self.register()
        self.source.status = "approved"
        self.source.page_mode = "consumed"
        self.source.latest = "10694"
        self.engine.scan(candidate, NOW)
        with self.assertRaisesRegex(core.Hold, "approval-invalid"):
            self.engine.claim(candidate, NOW)

    def test_concurrent_claim_only_one_succeeds(self):
        candidate = self.ready()
        def try_claim():
            engine = core.Core(self.path, CONFIG, self.source, clock=lambda: self.source.now, enabled=True)
            try:
                return engine.claim(candidate, NOW)
            except core.Hold:
                return None
            finally:
                engine.close()
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: try_claim(), range(2)))
        self.assertEqual(sum(result is not None for result in results), 1)
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 1)

    def test_pagination_failure_does_not_advance(self):
        candidate = self.register()
        self.source.page_mode = "partial"
        with self.assertRaisesRegex(core.Hold, "pagination-incomplete"):
            self.engine.scan(candidate, NOW)
        self.assertEqual(self.engine.db.execute("SELECT watermark FROM metadata").fetchone()[0], CUTOFF)

    def test_changed_observations_and_missed_window_hold(self):
        candidate = self.ready()
        self.source.evidence = "b" * 64
        with self.assertRaisesRegex(core.Hold, "approval-observation-mismatch"):
            self.engine.claim(candidate, NOW)
        self.source.evidence = DIGEST
        self.source.revision = "evidence-revision-2"
        with self.assertRaisesRegex(core.Hold, "approval-observation-mismatch"):
            self.engine.claim(candidate, NOW)
        self.source.revision = "evidence-revision-1"
        self.source.invalid_attestation = True
        with self.assertRaisesRegex(core.Hold, "repository-evidence-mismatch"):
            self.engine.claim(candidate, NOW)
        self.source.now = "2026-11-30T12:11:00Z"
        with self.assertRaisesRegex(core.Hold, "outside-window"):
            self.engine.claim(candidate, "2026-11-30T12:11:00Z")

    def test_complete_paging_and_stale_newer_events_hold(self):
        candidate = self.register()
        self.source.status = "approved"
        self.source.page_mode = "two-pages"
        self.engine.scan(candidate, NOW)
        self.source.latest = "newer-event"
        with self.assertRaisesRegex(core.Hold, "approval-invalid"):
            self.engine.claim(candidate, NOW)
        self.source.latest = "event"
        self.source.latest_through = APPROVED
        with self.assertRaisesRegex(core.Hold, "approval-observation-mismatch"):
            self.engine.claim(candidate, NOW)

    def test_approval_at_or_before_binding_never_qualifies(self):
        candidate = self.register()
        self.source.status = "approved"
        self.source.event_time = BOUND
        self.engine.scan(candidate, NOW)
        with self.assertRaisesRegex(core.Hold, "approval-invalid"):
            self.engine.claim(candidate, NOW)

    def test_retry_exhaustion_survives_restart(self):
        self.source.now = APPROVED
        candidate = self.register()
        self.source.page_mode = "failure"
        self.source.now = APPROVED
        with self.assertRaisesRegex(core.Hold, "retry-deferred"):
            self.engine.scan(candidate, APPROVED)
        self.source.now = "2026-11-30T10:01:00Z"
        with self.assertRaisesRegex(core.Hold, "retry-deferred"):
            self.engine.scan(candidate, "2026-11-30T10:01:00Z")
        self.engine.close()
        self.engine = core.Core(self.path, CONFIG, self.source, clock=lambda: self.source.now, enabled=True)
        self.source.now = NOW
        with self.assertRaisesRegex(core.Hold, "retry-exhausted"):
            self.engine.scan(candidate, NOW)
        self.assertEqual(self.engine.db.execute("SELECT watermark FROM metadata").fetchone()[0], CUTOFF)

    def test_candidate_scans_do_not_skip_another_candidates_history(self):
        first = self.register()
        second_manifest = dict(MANIFEST, tickets=["T-3"], ref="refs/frozen/other")
        second_bindings = {"T-3": {"epoch": "epoch", "evidence_digest": DIGEST,
                                   "evidence_revision": "evidence-revision-1", "evidence_at": BOUND}}
        self.source.now = BOUND
        second = self.engine.register(second_manifest, second_bindings, BOUND)
        self.source.now = NOW
        self.source.status = "approved"
        self.engine.scan(first, NOW)
        self.engine.scan(second, NOW)
        claim = self.engine.claim(second, NOW)
        self.assertEqual(self.engine.inspect_handoff(claim)["events"], {"T-3": "event"})

    def test_candidate_evidence_and_event_binding_must_be_affirmative_and_exact(self):
        for changes in ({"candidate": "b" * 64}, {"pam_digest": "b" * 64},
                        {"binding_verified": False}, {"binding_verified": None}):
            with self.subTest(observation=changes):
                self.source.observation_changes = changes
                with self.assertRaisesRegex(core.Hold, "binding-observation-mismatch"):
                    self.register()
        self.source.observation_changes = {}
        self.source.evidence = "b" * 64
        bindings = {key: dict(value, evidence_digest="b" * 64) for key, value in self.bindings.items()}
        self.source.now = BOUND
        candidate = self.engine.register(MANIFEST, bindings, BOUND)
        self.source.now = NOW
        self.source.status = "approved"
        self.engine.scan(candidate, NOW)
        for changes in ({"candidate": "c" * 64}, {"pam_digest": "c" * 64},
                        {"epoch": "wrong-epoch"}, {"event_id": "wrong-event"},
                        {"evidence_digest": DIGEST}, {"verified": False}, {"verified": None}):
            with self.subTest(proof=changes):
                self.source.proof_changes = changes
                with self.assertRaisesRegex(core.Hold, "approval-binding-unverified"):
                    self.engine.claim(candidate, NOW)
        self.source.proof_changes = {}
        self.source.proof_remove = "candidate"
        with self.assertRaisesRegex(core.Hold, "approval-binding-unverified"):
            self.engine.claim(candidate, NOW)
        self.source.proof_remove = None
        claim = self.engine.claim(candidate, NOW)
        self.assertEqual(self.engine.inspect_handoff(claim)["candidate"], candidate)

    def test_missing_or_changed_ref_base_and_manifest_proof_holds(self):
        for changes in ({"ref": "refs/frozen/wrong"}, {"main": ONE}, {"tree": ONE},
                        {"immutable_ref": False}, {"baseline_content_included": False},
                        {"complete_net_new": False}, {"tickets": ["T-1"]},
                        {"pam_evidence_digest": "b" * 64}):
            with self.subTest(changes=changes):
                self.source.attestation_changes = changes
                with self.assertRaisesRegex(core.Hold, "repository-evidence-mismatch"):
                    self.register()
        self.source.attestation_changes = {}
        with self.assertRaisesRegex(core.Hold, "repository-evidence-mismatch"):
            core.verify_attestation(MANIFEST, {})

    def test_policy_is_validated_and_immutable_after_open(self):
        for mode in ("wrong-actor", "consumed"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "db"
                cfg = copy.deepcopy(CONFIG)
                source = Source()
                core.create_ledger(path, cfg)
                engine = core.Core(path, cfg, source, clock=lambda: source.now, enabled=True)
                candidate = engine.register(MANIFEST, self.bindings, BOUND)
                source.status = "approved"
                source.page_mode = mode
                if mode == "consumed":
                    source.latest = "10694"
                engine.scan(candidate, NOW)
                cfg["roy"] = "not-roy"
                cfg["consumed_event_ids"].clear()
                with self.assertRaises(TypeError):
                    engine.config["roy"] = "not-roy"
                self.assertEqual(engine.config["consumed_event_ids"], ("10694",))
                with self.assertRaisesRegex(core.Hold, "approval-invalid"):
                    engine.claim(candidate, NOW)
                engine.close()
        invalid = dict(CONFIG, max_pages=0)
        with self.assertRaisesRegex(core.Hold, "config-invalid"):
            core.Core(self.path, invalid, self.source, clock=lambda: self.source.now, enabled=True)

    def test_failure_receipt_time_controls_retry_after_across_restart(self):
        self.source.now = APPROVED
        candidate = self.register()
        self.source.now = APPROVED
        self.source.page_mode = "failure"
        self.source.failure_received_at = "2026-11-30T10:02:00Z"
        with self.assertRaisesRegex(core.Hold, "retry-deferred"):
            self.engine.scan(candidate, APPROVED)
        row = self.engine.db.execute("SELECT attempts,not_before FROM retry_state").fetchone()
        self.assertEqual(row, (1, "2026-11-30T10:03:00Z"))
        self.engine.close()
        self.engine = core.Core(self.path, CONFIG, self.source, clock=lambda: self.source.now, enabled=True)
        self.source.page_mode = "ok"
        with self.assertRaisesRegex(core.Hold, "retry-after-not-elapsed"):
            self.engine.scan(candidate, APPROVED)
        self.source.now = "2026-11-30T10:03:00Z"
        self.engine.scan(candidate, APPROVED)

    def test_same_bound_concurrent_revocation_scan_invalidates_claim(self):
        candidate = self.ready()
        triggered = []
        def rescan_after_last_read(issue):
            if issue != "T-2" or triggered:
                return
            triggered.append(True)
            other = core.Core(self.path, CONFIG, self.source, clock=lambda: self.source.now, enabled=True)
            self.source.page_mode = "revoked-event"
            try:
                other.scan(candidate, NOW)
            finally:
                self.source.page_mode = "ok"
                other.close()
        self.source.on_binding = rescan_after_last_read
        with self.assertRaisesRegex(core.Hold, "source-gate-held"):
            self.engine.claim(candidate, NOW)
        self.assertEqual(triggered, [True])
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)

    def test_shared_ticket_other_candidate_scan_invalidates_stale_claim(self):
        first = self.register()
        second_manifest = dict(MANIFEST, tickets=["T-2", "T-3"], ref="refs/frozen/second")
        second_bindings = {i: {"epoch": "epoch-2", "evidence_digest": DIGEST,
                               "evidence_revision": "evidence-revision-1", "evidence_at": BOUND}
                           for i in second_manifest["tickets"]}
        self.source.epoch = "epoch-2"
        second = self.engine.register(second_manifest, second_bindings, BOUND)
        self.source.epoch = "epoch"
        self.source.status = "approved"
        self.engine.scan(first, NOW)
        triggered = []
        def rescan_shared_issue(issue):
            if issue != "T-2" or triggered:
                return
            triggered.append(True)
            other = core.Core(self.path, CONFIG, self.source, clock=lambda: self.source.now, enabled=True)
            self.source.page_mode = "revoked-event"
            try:
                other.scan(second, NOW)
            finally:
                self.source.page_mode = "ok"
                other.close()
        self.source.on_binding = rescan_shared_issue
        with self.assertRaisesRegex(core.Hold, "source-gate-held"):
            self.engine.claim(first, NOW)
        self.assertEqual(triggered, [True])
        self.assertEqual(self.engine.db.execute("SELECT count(*) FROM handoffs").fetchone()[0], 0)


if __name__ == "__main__":
    unittest.main()
