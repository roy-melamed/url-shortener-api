import importlib.util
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

    def attest(self, m):
        return {
            "repository": m["repository"], "project": m["project"], "ref": m["ref"],
            "sha": m["sha"], "tree": m["tree"], "main": m["main"],
            "tickets": m["tickets"], "commits": [] if self.invalid_attestation else m["commits"],
            "pull_requests": m["pull_requests"],
            "immutable_ref": True, "baseline_content_included": True, "complete_net_new": True,
            "pam_evidence_digest": m["pam"]["digest"],
        }

    def observe(self, issue):
        base = {"issue": issue, "status": self.status, "epoch": "epoch",
                "evidence_digest": self.evidence, "evidence_revision": self.revision,
                "conflicting_binding": issue == self.bad_issue}
        if self.status == "ev":
            base["evidence_at"] = BOUND
        else:
            base.update(revoked=self.revoked, latest_event=self.latest, history_complete_through=self.latest_through)
        return base

    def history_page(self, issue, lower, upper, cursor):
        if self.page_mode == "failure":
            raise core.Retryable(60)
        if self.page_mode == "partial":
            return {"events": [], "next": "same", "complete": False}
        if self.page_mode == "two-pages" and cursor is None:
            return {"events": [], "next": "next", "complete": False}
        if self.page_mode == "missing" and issue == "T-2":
            return {"events": [], "next": None, "complete": True}
        e = {"id": "event", "issue": issue, "from": "ev", "to": "approved",
             "actor": "roy-id", "at": self.event_time}
        if self.page_mode == "wrong-actor":
            e["actor"] = "not-roy"
        if self.page_mode == "wrong-path":
            e["from"] = "other"
        if self.page_mode == "consumed":
            e["id"] = "10694"
        return {"events": [e], "next": None, "complete": True}

    def verify_receipt(self, handoff, candidate, receipt):
        return self.receipt_ok and receipt == "verified-queue-receipt"


class CoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "ledger.sqlite"
        self.source = Source()
        core.create_ledger(self.path, CONFIG)
        self.engine = core.Core(self.path, CONFIG, self.source, enabled=True)
        self.bindings = {x: {"epoch": "epoch", "evidence_digest": DIGEST,
                             "evidence_revision": "evidence-revision-1", "evidence_at": BOUND}
                         for x in MANIFEST["tickets"]}

    def tearDown(self):
        self.engine.close()
        self.temp.cleanup()

    def register(self):
        return self.engine.register(MANIFEST, self.bindings, BOUND)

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
            core.Core(corrupt, CONFIG, self.source, enabled=True)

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
        self.assertEqual(claim["events"], {"T-1": "event", "T-2": "event"})
        self.engine.mark_ambiguous(claim["id"], claim["fence"])
        self.engine.close()
        self.engine = core.Core(self.path, CONFIG, self.source, enabled=True)
        self.assertEqual(self.engine.inspect_handoff(claim["id"])["state"], "ambiguous")
        with self.assertRaisesRegex(core.Hold, "window-already-claimed-reconcile"):
            self.engine.claim(candidate, NOW)
        with self.assertRaisesRegex(core.Hold, "receipt-unverified"):
            self.engine.record_receipt(claim["id"], claim["fence"], "unverified")
        self.engine.record_receipt(claim["id"], claim["fence"], "verified-queue-receipt")
        row = self.engine.db.execute("SELECT state,attempts,receipt FROM handoffs").fetchone()
        self.assertEqual(row, ("received", 1, "verified-queue-receipt"))
        with self.assertRaisesRegex(core.Hold, "handoff-state-conflict"):
            self.engine.mark_ambiguous(claim["id"], claim["fence"])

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
                    e = core.Core(path, CONFIG, self.source, enabled=True)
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
        candidate = self.register()
        self.source.page_mode = "failure"
        with self.assertRaisesRegex(core.Hold, "retry-deferred"):
            self.engine.scan(candidate, APPROVED)
        self.assertEqual(self.engine.db.execute("SELECT watermark FROM metadata").fetchone()[0], CUTOFF)
        self.engine.close()
        self.engine = core.Core(self.path, CONFIG, self.source, enabled=True)
        self.source.page_mode = "ok"
        with self.assertRaisesRegex(core.Hold, "retry-after-not-elapsed"):
            self.engine.scan(candidate, APPROVED)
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
            engine = core.Core(self.path, CONFIG, self.source, enabled=True)
            try:
                return engine.claim(candidate, NOW)["id"]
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
        candidate = self.register()
        self.source.page_mode = "failure"
        with self.assertRaisesRegex(core.Hold, "retry-deferred"):
            self.engine.scan(candidate, APPROVED)
        with self.assertRaisesRegex(core.Hold, "retry-deferred"):
            self.engine.scan(candidate, "2026-11-30T10:01:00Z")
        self.engine.close()
        self.engine = core.Core(self.path, CONFIG, self.source, enabled=True)
        with self.assertRaisesRegex(core.Hold, "retry-exhausted"):
            self.engine.scan(candidate, NOW)
        self.assertEqual(self.engine.db.execute("SELECT watermark FROM metadata").fetchone()[0], CUTOFF)

    def test_candidate_scans_do_not_skip_another_candidates_history(self):
        first = self.register()
        second_manifest = dict(MANIFEST, tickets=["T-3"], ref="refs/frozen/other")
        second_bindings = {"T-3": {"epoch": "epoch", "evidence_digest": DIGEST,
                                   "evidence_revision": "evidence-revision-1", "evidence_at": BOUND}}
        second = self.engine.register(second_manifest, second_bindings, BOUND)
        self.source.status = "approved"
        self.engine.scan(first, NOW)
        self.engine.scan(second, NOW)
        self.assertEqual(self.engine.claim(second, NOW)["events"], {"T-3": "event"})


if __name__ == "__main__":
    unittest.main()
