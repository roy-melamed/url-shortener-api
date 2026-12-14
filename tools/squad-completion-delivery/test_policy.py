from copy import deepcopy
from dataclasses import asdict, replace
import json
import unittest

from policy import (
    Binding, Claim, Diagnostic, Observation, Proof, Recipient, State, Store,
    consider, reconcile, reserve,
)


V = Proof.VERIFIED
U = Proof.UNKNOWN
D = Proof.DENIED


def fixture(route="primary", dependencies=()):
    b = Binding("source", "job1", "work1", "review", "sender1", "call1",
                "developer", "worker1", "request1", "turn1", "terminal1",
                "artifact1", "revision1", route, "review1", "digest1", dependencies, 11)
    r = Recipient("sender1", "pane1", "project1", "michael", 4, V, V)
    return Observation(b, b, b, V, V, V, V, V, V, V, V, V, V, r,
                       "pending", "pending", "none", V)


def store():
    return Store(fence=10, trusted=V)


def reopened(snapshot):
    # A synthetic serialized snapshot, never a filesystem or real ledger.
    raw = json.loads(json.dumps(asdict(snapshot)))
    claims = []
    for item in raw["claims"]:
        binding = item["binding"]
        binding["dependencies"] = tuple(tuple(d) for d in binding["dependencies"])
        recipient = item["recipient"]
        recipient["ready"] = Proof(recipient["ready"])
        recipient["fenced"] = Proof(recipient["fenced"])
        claims.append(Claim(Binding(**binding), Recipient(**recipient), State(item["state"]),
                            item["attempt"], item["content_digest"], item["message"]))
    return Store(raw["fence"], Proof(raw["trusted"]), tuple(claims),
                 tuple(Diagnostic(**d) for d in raw["diagnostics"]), raw["watermark"], raw["limit"])


class FakeAtomicStore:
    """Single-threaded fixture for a compare-and-swap persistence boundary."""

    def __init__(self, value):
        self.value = value

    def commit(self, expected, updated):
        if expected != self.value:
            return False
        self.value = reopened(updated)
        return True


class PolicyTests(unittest.TestCase):
    def test_valid_primary_additional_and_late_completion(self):
        for obs in (fixture(), fixture("additional", (("dep1", "rev2", "hash2"),))):
            with self.subTest(route=obs.original.route):
                original = deepcopy(obs)
                self.assertEqual(consider(store(), obs)[1], State.VERIFIED_UNSENT)
                s, state, _ = reserve(store(), obs, obs, "attempt1", "content1")
                self.assertEqual(state, State.ATTEMPT_RESERVED)
                self.assertEqual(obs, original)
                self.assertEqual(s.claims[0].binding, obs.original)
                s, state, _ = reconcile(s, "source", "job1", "attempt1", "sender1",
                                         4, "message1", "content1", V)
                self.assertEqual(state, State.RECEIPT_VERIFIED)
                self.assertEqual(consider(reopened(s), obs)[1], State.RECEIPT_VERIFIED)

    def test_post_fence_and_watermark_not_authority(self):
        obs = fixture()
        for sequence in (0, 10):
            old = replace(obs.original, sequence=sequence)
            o = replace(obs, original=old, terminal_binding=old, current_binding=old)
            self.assertEqual(consider(replace(store(), watermark=999), o)[2], "PRE_FENCE")
        self.assertEqual(consider(replace(store(), trusted=U), obs)[2], "STORE_UNTRUSTED")
        self.assertEqual(consider(replace(store(), fence=-1), obs)[2], "STORE_UNTRUSTED")
        self.assertEqual(consider(replace(store(), watermark=999), obs)[1], State.VERIFIED_UNSENT)

    def test_each_original_identity_and_terminal_mismatch(self):
        obs = fixture()
        for key in ("namespace", "job", "work", "operation", "sender", "sender_call",
                    "worker_role", "worker_session", "request", "turn", "terminal",
                    "artifact", "revision", "route", "review", "digest", "dependencies"):
            value = (("other", "review", "digest"),) if key == "dependencies" else "different"
            with self.subTest(key=key):
                b = replace(obs.original, **{key: value})
                self.assertEqual(consider(store(), replace(obs, terminal_binding=b))[2], "TERMINAL_MISMATCH")
                self.assertEqual(consider(store(), replace(obs, current_binding=b))[2], "BINDING_CHANGED")
        self.assertEqual(consider(store(), replace(obs, original_proof=U))[2], "ORIGINAL_UNVERIFIED")
        self.assertEqual(consider(store(), replace(obs, terminal_proof=D))[2], "ORIGINAL_UNVERIFIED")

    def test_route_hold_and_dependency_facts_fail_closed(self):
        obs = fixture("additional", (("dep1", "rev2", "hash2"),))
        for field in ("authorization", "dependency_readiness", "hold_clear",
                      "not_parked_or_refused", "operation_allowed"):
            for value in (D, U):
                with self.subTest(field=field, value=value):
                    mutated = replace(obs, **{field: value})
                    before = deepcopy(mutated)
                    s, state, reason = reserve(store(), mutated, mutated, "attempt1", "content1")
                    self.assertEqual((state, reason), (State.BLOCKED, "AUTHORIZATION_UNVERIFIED"))
                    self.assertEqual(s.claims, ())
                    self.assertEqual(mutated, before)

    def test_existing_and_ambiguous_delivery(self):
        obs = fixture()
        for field, value in (("adjudication", "handled"), ("native", "final"),
                             ("legacy", "delivered")):
            with self.subTest(field=field):
                result = consider(store(), replace(obs, **{field: value}))
                self.assertEqual(result[1], State.ALREADY_HANDLED)
                self.assertEqual(result[0].claims, ())
        for field, value in (("native", "unknown"), ("legacy", "uncertain"),
                             ("legacy", "sending"), ("legacy", "observed"),
                             ("adjudication", "unknown"), ("history_complete_unsent", U),
                             ("ledgers_agree", D)):
            with self.subTest(field=field):
                s, state, reason = consider(store(), replace(obs, **{field: value}))
                self.assertEqual(state, State.BLOCKED)
                self.assertEqual(len(s.claims), 0)
                self.assertIn(reason, ("DELIVERY_UNPROVEN", "RECEIPT_CONFLICT"))
        self.assertEqual(consider(store(), replace(obs, legacy="absent"))[1], State.VERIFIED_UNSENT)
        conflict = replace(obs, adjudication="handled", ledgers_agree=D)
        self.assertEqual(consider(store(), conflict)[2], "RECEIPT_CONFLICT")

    def test_recipient_ownership_and_second_boundary(self):
        obs = fixture()
        for changed in (replace(obs.recipient, session="other"), replace(obs.recipient, role="other"),
                        replace(obs.recipient, ready=U), replace(obs.recipient, fenced=U)):
            self.assertEqual(consider(store(), replace(obs, recipient=changed))[1], State.BLOCKED)
        for field in ("exclusive_owner", "receipt_capability"):
            self.assertEqual(consider(store(), replace(obs, **{field: U}))[1], State.BLOCKED)
        for changed in (replace(obs, hold_clear=D), replace(obs, recipient=replace(obs.recipient, generation=5)),
                        replace(obs, current_binding=replace(obs.current_binding, revision="new"))):
            s, state, _ = reserve(store(), obs, changed, "attempt1", "content1")
            self.assertEqual(state, State.BLOCKED)
            self.assertEqual(s.claims, ())

    def test_duplicate_scan_restart_and_uncertain_receipt(self):
        obs = fixture()
        s, _, _ = reserve(store(), obs, obs, "attempt1", "content1")
        for s in (reopened(s), s):
            unchanged, state, _ = reserve(s, obs, obs, "attempt2", "content1")
            self.assertEqual(state, State.ATTEMPT_RESERVED)
            self.assertEqual(unchanged, s)
        for args in (("other", 4, "message1", "content1", V),
                     ("sender1", 5, "message1", "content1", V),
                     ("sender1", 4, "message1", "wrong", V),
                     ("sender1", 4, "", "content1", V),
                     ("sender1", 4, "message1", "content1", U)):
            x, state, _ = reconcile(s, "source", "job1", "attempt1", *args)
            self.assertEqual(state, State.UNCERTAIN)
            self.assertEqual(reserve(reopened(x), obs, obs, "attempt2", "content1")[1], State.UNCERTAIN)
            x, state, _ = reconcile(reopened(x), "source", "job1", "attempt1",
                                     "sender1", 4, "message1", "content1", V)
            self.assertEqual(state, State.RECEIPT_VERIFIED)

    def test_unique_job_and_worker_request(self):
        obs = fixture()
        s, _, _ = reserve(store(), obs, obs, "attempt1", "content1")
        changed = replace(obs.original, job="job2")
        other = replace(obs, original=changed, terminal_binding=changed, current_binding=changed)
        self.assertEqual(consider(s, other)[2], "IDENTITY_CONFLICT")
        changed = replace(obs.original, revision="revision2")
        other = replace(obs, original=changed, terminal_binding=changed, current_binding=changed)
        self.assertEqual(consider(s, other)[2], "IDENTITY_CONFLICT")
        self.assertEqual(len(s.claims), 1)

    def test_competing_synthetic_claims_require_atomic_persistence(self):
        obs = fixture()
        persisted = FakeAtomicStore(store())
        a = reopened(persisted.value)
        b = reopened(persisted.value)
        first, state, _ = reserve(a, obs, obs, "attempt1", "content1")
        self.assertEqual(state, State.ATTEMPT_RESERVED)
        second, state, _ = reserve(b, obs, obs, "attempt2", "content1")
        self.assertEqual(state, State.ATTEMPT_RESERVED)
        self.assertTrue(persisted.commit(a, first))
        self.assertFalse(persisted.commit(b, second))
        self.assertEqual(reserve(persisted.value, obs, obs, "attempt2", "content1")[1],
                         State.ATTEMPT_RESERVED)
        self.assertEqual(len(persisted.value.claims), 1)

    def test_diagnostics_are_bounded_deduplicated_and_redacted(self):
        obs = replace(fixture(), hold_clear=U)
        s = store()
        for _ in range(4):
            s, state, _ = consider(reopened(s), obs)
            self.assertEqual(state, State.BLOCKED)
        self.assertEqual(s.diagnostics, (Diagnostic("job1", "AUTHORIZATION_UNVERIFIED", "intake"),))
        full = replace(store(), limit=1, diagnostics=(Diagnostic("job2", "BLOCKED", "intake"),))
        s, state, reason = reserve(full, fixture(), fixture(), "attempt1", "content1")
        self.assertEqual((state, reason), (State.BLOCKED, "SATURATED"))
        self.assertEqual(s, full)
        bad = replace(fixture().original, job="../private/path")
        self.assertEqual(consider(store(), replace(fixture(), original=bad))[2], "ORIGINAL_INVALID")
        self.assertEqual(consider(store(), replace(fixture(), original=bad))[0].diagnostics, ())

    def test_corrupt_and_duplicate_store_rejected(self):
        obs = fixture()
        s, _, _ = reserve(store(), obs, obs, "attempt1", "content1")
        corrupt = replace(s, claims=(s.claims[0], s.claims[0]))
        self.assertEqual(consider(corrupt, obs)[2], "STORE_UNTRUSTED")
        self.assertEqual(reconcile(corrupt, "source", "job1", "attempt1", "sender1", 4,
                                   "message1", "content1", V)[2], "STORE_UNTRUSTED")


if __name__ == "__main__":
    unittest.main()
