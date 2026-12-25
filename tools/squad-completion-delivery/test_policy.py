from copy import deepcopy
from dataclasses import asdict, replace
import json
import unittest

from policy import (
    Binding, Claim, Diagnostic, Observation, Proof, Receipt, Recipient, State, Store,
    consider, reconcile as policy_reconcile, reserve,
)


V = Proof.VERIFIED
U = Proof.UNKNOWN
D = Proof.DENIED


def fixture(route="primary", dependencies=()):
    b = Binding("source", "job1", "work1", "review", "sender1", "call1",
                "developer", "worker1", "request1", "turn1", "terminal1",
                "artifact1", "revision1", route, "review1", "digest1", dependencies, 11,
                "epoch1", tuple(d[0] for d in dependencies), tuple(d[0] for d in dependencies),
                tuple((d[0], ()) for d in dependencies))
    r = Recipient("sender1", "pane1", "project1", "michael", 4, V, V)
    return Observation(b, b, b, V, V, V, V, V, V, V, V, V, V, r,
                       "pending", "pending", "none", V)


def store():
    return Store(fence=10, trusted=V, producer="source", producer_epoch="epoch1")


def receipt(attempt="attempt1", message="message1", sequence=1, digest="content1",
            session="sender1", generation=4):
    return Receipt(attempt, session, "pane1", "project1", generation, message, sequence, digest)


def reconcile(state, namespace, job, received, proof, observation=None):
    if observation is None:
        matches = [c for c in state.claims if (c.binding.namespace, c.binding.job) == (namespace, job)]
        if matches:
            c = matches[0]
            observation = replace(fixture(), original=c.binding, terminal_binding=c.binding,
                                  current_binding=c.binding, recipient=c.recipient)
    return policy_reconcile(state, namespace, job, received, proof, observation)


def binding_from(raw):
    raw["dependencies"] = tuple(tuple(d) for d in raw["dependencies"])
    raw["declared"] = tuple(raw["declared"])
    raw["registered"] = tuple(raw["registered"])
    raw["graph"] = tuple((row[0], tuple(row[1])) for row in raw["graph"])
    return Binding(**raw)


def reopened(snapshot):
    # A synthetic serialized snapshot, never a filesystem or real ledger.
    raw = json.loads(json.dumps(asdict(snapshot)))
    claims = []
    for item in raw["claims"]:
        binding = item["binding"]
        binding = binding_from(binding)
        recipient = item["recipient"]
        recipient["ready"] = Proof(recipient["ready"])
        recipient["fenced"] = Proof(recipient["fenced"])
        receipt_data = item["receipt"]
        claims.append(Claim(binding, Recipient(**recipient), State(item["state"]),
                            item["attempt"], item["content_digest"],
                            Receipt(**receipt_data) if receipt_data is not None else None,
                            item["reason"], item["last_step"], item["conflict_ref"],
                            Receipt(**item["conflict_receipt"]) if item["conflict_receipt"] else None,
                            item["conflict_overflow"]))
    diagnostics = tuple(Diagnostic(binding_from(d["binding"]), d["reason"], d["last_step"])
                        for d in raw["diagnostics"])
    return Store(raw["fence"], Proof(raw["trusted"]), raw["producer"], raw["producer_epoch"],
                 tuple(claims), diagnostics, raw["watermark"], raw["limit"], raw["saturated"], raw["revision"],
                 raw["native_authority"])


class FakeAtomicStore:
    """Single-threaded fixture for a compare-and-swap persistence boundary."""

    def __init__(self, value):
        self.value = value

    def commit(self, expected, updated):
        if expected.revision != self.value.revision or expected != self.value:
            return False
        self.value = reopened(updated)
        return True


class PolicyTests(unittest.TestCase):
    def test_noncanonical_recipient_never_inherits_historical_positive(self):
        for generation, invalid in ((4, 4.0), (1, True), (0, False)):
            with self.subTest(generation=generation, invalid=invalid):
                a = fixture()
                a = replace(a, recipient=replace(a.recipient, generation=generation))
                good_receipt = receipt(generation=generation)
                s, status, _ = reserve(store(), a, a, "attempt1", "content1")
                self.assertEqual(status, State.ATTEMPT_RESERVED)
                s, status, _ = reconcile(s, "source", "job1", good_receipt, V, a)
                self.assertEqual(status, State.RECEIPT_VERIFIED)
                s = reopened(s)
                baseline = s
                malformed = replace(a, recipient=replace(a.recipient, generation=invalid), native="final")
                after, status, _ = consider(s, malformed)
                self.assertEqual(status, State.BLOCKED)
                self.assertEqual(after, baseline)
                after, status, _ = reconcile(after, "source", "job1", good_receipt, V, malformed)
                self.assertEqual(status, State.BLOCKED)
                self.assertEqual(after, baseline)
                self.assertEqual((len(after.claims), after.claims[0].receipt), (1, good_receipt))
                self.assertEqual(after.claims[0].conflict_receipt, None)
                self.assertEqual(reserve(after, malformed, malformed, "attempt2", "content2")[1], State.BLOCKED)

    def test_noncanonical_receipt_not_equal_to_verified_historical_receipt(self):
        a = fixture()
        s, _, _ = reserve(store(), a, a, "attempt1", "content1")
        s, status, _ = reconcile(s, "source", "job1", receipt(), V, a)
        self.assertEqual(status, State.RECEIPT_VERIFIED)
        s = reopened(s)
        for malformed in (replace(receipt(), sequence=1.0), replace(receipt(), sequence=True),
                          replace(receipt(), generation=4.0), replace(receipt(), sequence="1")):
            with self.subTest(malformed=malformed):
                after, status, reason = reconcile(s, "source", "job1", malformed, V, a)
                self.assertEqual((status, reason), (State.BLOCKED, "RECEIPT_INVALID"))
                self.assertEqual(after, s)
                self.assertEqual((len(after.claims), after.claims[0].receipt), (1, receipt()))
                self.assertEqual(after.claims[0].conflict_receipt, None)
        self.assertEqual(reconcile(s, "source", "job1", receipt(), V, a)[1], State.RECEIPT_VERIFIED)
        one = replace(a, recipient=replace(a.recipient, generation=1))
        one_receipt = receipt(generation=1)
        state, _, _ = reserve(store(), one, one, "attempt1", "content1")
        state, _, _ = reconcile(state, "source", "job1", one_receipt, V, one)
        state = reopened(state)
        blocked, status, reason = reconcile(state, "source", "job1",
                                            replace(one_receipt, generation=True), V, one)
        self.assertEqual((status, reason), (State.BLOCKED, "RECEIPT_INVALID"))
        self.assertEqual((blocked, blocked.claims[0].receipt), (state, one_receipt))

    def test_noncanonical_historical_observation_and_proof_withhold(self):
        a = fixture()
        for source in ({"native": "final"}, {"legacy": "delivered"}, {"adjudication": "handled"}):
            for malformed in (replace(a.recipient, generation=4.0),
                              replace(a.recipient, ready="verified"),
                              replace(a.recipient, fenced="verified")):
                obs = replace(a, recipient=malformed, **source)
                state, status, _ = consider(store(), obs)
                self.assertEqual(status, State.BLOCKED)
                self.assertEqual(state.claims, ())
        s, _, _ = reserve(store(), a, a, "attempt1", "content1")
        s, _, _ = reconcile(s, "source", "job1", receipt(), V, a)
        for field in ("original_proof", "terminal_proof", "authorization", "ledgers_agree"):
            obs = replace(a, **{field: "verified"})
            before = reopened(s)
            blocked, status, _ = consider(before, obs)
            self.assertEqual(status, State.BLOCKED)
            self.assertEqual(blocked, before)
        after, status, reason = reconcile(s, "source", "job1", receipt(), "verified", a)
        self.assertEqual((status, reason), (State.BLOCKED, "RECEIPT_PROOF_INVALID"))
        self.assertEqual(after, s)

    def test_valid_primary_additional_and_late_completion(self):
        for obs in (fixture(), fixture("additional", (("dep1", "rev2", "hash2"),))):
            with self.subTest(route=obs.original.route):
                original = deepcopy(obs)
                self.assertEqual(consider(store(), obs)[1], State.VERIFIED_UNSENT)
                s, state, _ = reserve(store(), obs, obs, "attempt1", "content1")
                self.assertEqual(state, State.ATTEMPT_RESERVED)
                self.assertEqual(obs, original)
                self.assertEqual(s.claims[0].binding, obs.original)
                s, state, _ = reconcile(s, "source", "job1", receipt(), V)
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
                terminal = consider(store(), replace(obs, terminal_binding=b))[2]
                current = consider(store(), replace(obs, current_binding=b))[2]
                self.assertEqual(terminal, "TERMINAL_GRAPH_INVALID" if key == "dependencies" else "TERMINAL_MISMATCH")
                self.assertEqual(current, "CURRENT_GRAPH_INVALID" if key == "dependencies" else "BINDING_CHANGED")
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
                    expected = {"authorization": "AUTHORIZATION_UNVERIFIED",
                                "dependency_readiness": "DEPENDENCY_UNVERIFIED",
                                "hold_clear": "HOLD_UNVERIFIED",
                                "not_parked_or_refused": "PARK_REFUSAL_UNVERIFIED",
                                "operation_allowed": "OPERATION_UNVERIFIED"}[field]
                    self.assertEqual((state, reason), (State.BLOCKED, expected))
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
        for r, proof, expected in (
            (receipt(session="other"), V, "RECEIPT_RECIPIENT_MISMATCH"),
            (receipt(generation=5), V, "RECEIPT_RECIPIENT_MISMATCH"),
            (receipt(digest="wrong"), V, "RECEIPT_DIGEST_MISMATCH"),
            (receipt(message=""), V, "RECEIPT_INVALID"),
            (receipt(), U, "RECEIPT_PROOF_UNVERIFIED"),
        ):
            x, state, reason = reconcile(s, "source", "job1", r, proof)
            self.assertEqual(state, State.UNCERTAIN)
            self.assertEqual(reopened(x).claims[0].reason, expected)
            self.assertEqual(reserve(reopened(x), obs, obs, "attempt2", "content1")[1], State.UNCERTAIN)
            x, state, _ = reconcile(reopened(x), "source", "job1", receipt(), V)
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
        self.assertEqual(s.diagnostics, (Diagnostic(obs.original, "HOLD_UNVERIFIED", "intake"),))
        full = replace(store(), limit=1, diagnostics=(Diagnostic(replace(obs.original, job="job2"), "BLOCKED", "intake"),))
        s, state, reason = reserve(full, fixture(), fixture(), "attempt1", "content1")
        self.assertEqual((state, reason), (State.BLOCKED, "SATURATED"))
        self.assertEqual(s, replace(full, saturated=True, revision=full.revision + 1))
        bad = replace(fixture().original, job="../private/path")
        self.assertEqual(consider(store(), replace(fixture(), original=bad))[2], "ORIGINAL_INVALID")
        self.assertEqual(consider(store(), replace(fixture(), original=bad))[0].diagnostics, ())

    def test_corrupt_and_duplicate_store_rejected(self):
        obs = fixture()
        s, _, _ = reserve(store(), obs, obs, "attempt1", "content1")
        corrupt = replace(s, claims=(s.claims[0], s.claims[0]))
        self.assertEqual(consider(corrupt, obs)[2], "STORE_UNTRUSTED")
        self.assertEqual(reconcile(corrupt, "source", "job1", receipt(), V)[2], "STORE_UNTRUSTED")

    def test_declared_dependencies_and_producer_fence_survive_restart(self):
        obs = fixture("additional", (("dep1", "review2", "digest2"),))
        changed = replace(obs.original, declared=())
        self.assertEqual(consider(store(), replace(obs, current_binding=changed))[2], "BINDING_CHANGED")
        for changes in ({"namespace": "other"}, {"producer_epoch": "epoch2"}):
            changed = replace(obs.original, **changes)
            altered = replace(obs, original=changed, terminal_binding=changed, current_binding=changed)
            self.assertEqual(consider(reopened(store()), altered)[2], "FENCE_DOMAIN_MISMATCH")
        self.assertEqual(consider(reopened(store()), obs)[1], State.VERIFIED_UNSENT)

    def test_distinct_jobs_compete_for_same_recipient_in_both_orders(self):
        first = fixture()
        b = replace(first.original, job="job2", worker_session="worker2", request="request2")
        second = replace(first, original=b, terminal_binding=b, current_binding=b)
        for one, two in ((first, second), (second, first)):
            with self.subTest(first=one.original.job):
                persisted = FakeAtomicStore(store())
                a = reopened(persisted.value)
                b = reopened(persisted.value)
                claim1, _, _ = reserve(a, one, one, "attempt1", "content1")
                claim2, _, _ = reserve(b, two, two, "attempt2", "content2")
                self.assertTrue(persisted.commit(a, claim1))
                self.assertFalse(persisted.commit(b, claim2))
                current, state, reason = reserve(reopened(persisted.value), two, two,
                                                 "attempt2", "content2")
                self.assertEqual((state, reason), (State.BLOCKED, "RECIPIENT_OCCUPIED"))
                self.assertEqual(len(current.claims), 1)
                current, state, _ = reconcile(current, "source", one.original.job, receipt(), U)
                self.assertEqual(state, State.UNCERTAIN)
                self.assertEqual(reserve(reopened(current), two, two, "attempt2", "content2")[2],
                                 "RECIPIENT_OCCUPIED")

    def test_native_receipt_unique_and_replay_conflict_persists(self):
        first = fixture()
        b = replace(first.original, job="job2", worker_session="worker2", request="request2")
        second = replace(first, original=b, terminal_binding=b, current_binding=b)
        s, _, _ = reserve(store(), first, first, "attempt1", "content1")
        s, state, _ = reconcile(s, "source", "job1", receipt(), V)
        self.assertEqual(state, State.RECEIPT_VERIFIED)
        same, state, reason = reconcile(reopened(s), "source", "job1", receipt(), V)
        self.assertEqual((state, reason), (State.RECEIPT_VERIFIED, "EXISTING_RECEIPT"))
        self.assertEqual(same, s)
        conflict, state, reason = reconcile(reopened(s), "source", "job1", receipt(message="other"), V)
        self.assertEqual((state, reason), (State.BLOCKED, "RECEIPT_CONFLICT"))
        self.assertEqual(conflict.claims[0].receipt, receipt())
        self.assertEqual(consider(reopened(conflict), first)[1], State.BLOCKED)
        self.assertEqual(reconcile(reopened(conflict), "source", "job1", receipt(), V)[1], State.BLOCKED)
        s, state, _ = reserve(reopened(s), second, second, "attempt2", "content2")
        self.assertEqual(state, State.ATTEMPT_RESERVED)
        for r in (receipt(attempt="attempt2", digest="content2"),
                  receipt(attempt="attempt2", digest="content2", message="other")):
            blocked, state, reason = reconcile(reopened(s), "source", "job2", r, V)
            self.assertEqual((state, reason), (State.BLOCKED, "RECEIPT_CONFLICT"))
            self.assertEqual(blocked.claims[0].receipt, receipt())
            self.assertIsNone(blocked.claims[1].receipt)
            self.assertEqual(consider(reopened(blocked), second)[1], State.BLOCKED)
            self.assertEqual(reconcile(reopened(blocked), "source", "job2",
                                       receipt(attempt="attempt2", digest="content2",
                                               message="other", sequence=2), V)[1], State.BLOCKED)

    def test_durable_reasons_boundary_and_saturation(self):
        obs = fixture()
        for field, expected in (("hold_clear", "HOLD_UNVERIFIED"),
                                ("dependency_readiness", "DEPENDENCY_UNVERIFIED"),
                                ("receipt_capability", "RECEIPT_UNAVAILABLE")):
            boundary = replace(obs, **{field: U})
            s, state, reason = reserve(store(), obs, boundary, "attempt1", "content1")
            self.assertEqual((state, reason), (State.BLOCKED, expected))
            self.assertEqual(reopened(s).diagnostics[0], Diagnostic(obs.original, expected, "intake"))
        s, _, _ = reserve(store(), obs, obs, "attempt1", "content1")
        s, _, _ = reconcile(s, "source", "job1", receipt(), U)
        for _ in range(3):
            s = reopened(s)
            self.assertEqual(consider(s, obs)[2], "RECEIPT_PROOF_UNVERIFIED")
            self.assertEqual((s.claims[0].reason, s.claims[0].last_step), ("RECEIPT_PROOF_UNVERIFIED", "intent"))
        limited = replace(s, limit=1)
        other = replace(obs.original, job="job2", worker_session="worker2", request="request2")
        other_obs = replace(obs, original=other, terminal_binding=other, current_binding=other)
        saturated, state, reason = reserve(limited, other_obs, other_obs, "attempt2", "content2")
        self.assertEqual((state, reason), (State.BLOCKED, "SATURATED"))
        self.assertEqual(saturated.claims, limited.claims)
        self.assertTrue(reopened(saturated).saturated)

    def test_complete_graph_witness_and_identical_malformed_snapshots(self):
        base = fixture()
        deps = (("dep1", "review2", "digest2"), ("dep2", "review3", "digest3"))
        valid = replace(base.original, dependencies=deps, declared=("dep1",), registered=("dep1",),
                        graph=(("dep1", ("dep2",)), ("dep2", ())))
        obs = replace(base, original=valid, terminal_binding=valid, current_binding=valid)
        self.assertEqual(consider(store(), obs)[1], State.VERIFIED_UNSENT)
        self.assertEqual(reserve(store(), obs, obs, "attempt1", "content1")[2], "RESERVED")
        for changes in (
            {"declared": ("missing",)}, {"graph": (("dep1", ("missing",)), ("dep2", ()))},
            {"graph": (("dep1", ("dep1",)), ("dep2", ()))},
            {"graph": (("dep1", ("dep2",)), ("dep2", ("dep1",)))},
            {"graph": (("dep1", ()), ("dep2", ()))},
            {"graph": (("dep1", ("dep2",)),)},
            {"graph": (("dep1", ("dep2",)), ("dep2", None))},
            {"dependencies": (deps[0], deps[0])},
            {"dependencies": (deps[0], ("dep1", "different", "digest3"))},
        ):
            with self.subTest(changes=changes):
                bad = replace(valid, **changes)
                invalid = replace(obs, original=bad, terminal_binding=bad, current_binding=bad)
                s, state, reason = reserve(store(), invalid, invalid, "attempt1", "content1")
                self.assertEqual(state, State.BLOCKED)
                self.assertIn(reason, ("ORIGINAL_INVALID", "ORIGINAL_GRAPH_INVALID"))
                self.assertEqual(s.claims, ())
        changed = replace(valid, declared=("dep2",))
        self.assertEqual(consider(store(), replace(obs, current_binding=changed))[2], "BINDING_CHANGED")
        missing_at_boundary = replace(obs, dependency_readiness=U)
        self.assertEqual(reserve(store(), obs, missing_at_boundary, "attempt1", "content1")[2],
                         "DEPENDENCY_UNVERIFIED")

    def test_stable_session_slot_survives_generation_and_pane_changes(self):
        a = fixture()
        b = replace(a.original, job="job2", worker_session="worker2", request="request2")
        for first_recipient, second_recipient in (
            (a.recipient, replace(a.recipient, generation=5)),
            (replace(a.recipient, generation=5), a.recipient),
            (a.recipient, replace(a.recipient, pane="pane2")),
        ):
            one = replace(a, recipient=first_recipient)
            two = replace(a, original=b, terminal_binding=b, current_binding=b, recipient=second_recipient)
            s, state, _ = reserve(store(), one, one, "attempt1", "content1")
            self.assertEqual(state, State.ATTEMPT_RESERVED)
            s, state, reason = reserve(reopened(s), two, two, "attempt2", "content2")
            self.assertEqual((state, reason), (State.BLOCKED, "RECIPIENT_OCCUPIED"))
            self.assertEqual(len(s.claims), 1)
        replaced = replace(a, recipient=replace(a.recipient, session="other"))
        self.assertEqual(consider(store(), replaced)[2], "RECIPIENT_UNVERIFIED")
        alias = replace(a, recipient=replace(a.recipient, authority="unverified"))
        self.assertEqual(consider(store(), alias)[2], "RECIPIENT_UNVERIFIED")

    def test_later_ledger_conflict_refences_verified_and_successor(self):
        a = fixture()
        b = replace(a.original, job="job2", worker_session="worker2", request="request2")
        other = replace(a, original=b, terminal_binding=b, current_binding=b,
                        recipient=replace(a.recipient, generation=5))
        for successor_first in (False, True):
            s, _, _ = reserve(store(), a, a, "attempt1", "content1")
            s, _, _ = reconcile(s, "source", "job1", receipt(), V)
            if successor_first:
                s, status, _ = reserve(s, other, other, "attempt2", "content2")
                self.assertEqual(status, State.ATTEMPT_RESERVED)
            s, status, reason = consider(s, replace(a, ledgers_agree=D))
            self.assertEqual((status, reason), (State.BLOCKED, "RECEIPT_CONFLICT"))
            self.assertEqual(s.claims[0].receipt, receipt())
            self.assertEqual(s.claims[0].conflict_ref, "LEDGER_CONFLICT")
            if successor_first:
                self.assertEqual(s.claims[1].reason, "RECIPIENT_CONFLICT")
                self.assertEqual(reconcile(s, "source", "job2",
                                           receipt(attempt="attempt2", digest="content2"), V)[1], State.BLOCKED)
            else:
                s, status, reason = reserve(s, other, other, "attempt2", "content2")
                self.assertEqual((status, reason), (State.BLOCKED, "RECIPIENT_OCCUPIED"))
            s = reopened(s)
            self.assertEqual(consider(s, a)[1], State.BLOCKED)
            self.assertEqual(reconcile(s, "source", "job1", receipt(), V)[1], State.BLOCKED)
            self.assertEqual(s.claims[0].receipt, receipt())

    def test_nonidentical_receipt_pins_conflict_and_stable_slot(self):
        a = fixture()
        b = replace(a.original, job="job2", worker_session="worker2", request="request2")
        other = replace(a, original=b, terminal_binding=b, current_binding=b,
                        recipient=replace(a.recipient, pane="pane2"))
        s, _, _ = reserve(store(), a, a, "attempt1", "content1")
        s, _, _ = reconcile(s, "source", "job1", receipt(), V)
        different = receipt(message="other", sequence=2)
        s, status, _ = reconcile(s, "source", "job1", different, V)
        self.assertEqual(status, State.BLOCKED)
        self.assertEqual((s.claims[0].receipt, s.claims[0].conflict_receipt), (receipt(), different))
        s = reopened(s)
        self.assertEqual(reserve(s, other, other, "attempt2", "content2")[2], "RECIPIENT_OCCUPIED")
        self.assertEqual(reconcile(s, "source", "job1", receipt(), V)[1], State.BLOCKED)

    def test_receipt_read_requires_coherent_current_observation(self):
        a = fixture()
        s, _, _ = reserve(store(), a, a, "attempt1", "content1")
        s, _, _ = reconcile(s, "source", "job1", receipt(), V)
        s, status, reason = reconcile(s, "source", "job1", receipt(), V,
                                      observation=replace(a, ledgers_agree=D))
        self.assertEqual((status, reason), (State.BLOCKED, "RECEIPT_CONFLICT"))
        self.assertEqual((s.claims[0].receipt, s.claims[0].conflict_ref), (receipt(), "LEDGER_CONFLICT"))
        self.assertEqual(reconcile(reopened(s), "source", "job1", receipt(), V)[1], State.BLOCKED)

    def test_prior_conflict_quarantines_verified_successor(self):
        a = fixture()
        b = replace(a.original, job="job2", worker_session="worker2", request="request2")
        other = replace(a, original=b, terminal_binding=b, current_binding=b)
        s, _, _ = reserve(store(), a, a, "attempt1", "content1")
        s, _, _ = reconcile(s, "source", "job1", receipt(), V)
        s, _, _ = reserve(s, other, other, "attempt2", "content2")
        r2 = receipt(attempt="attempt2", digest="content2", message="message2", sequence=2)
        s, _, _ = reconcile(s, "source", "job2", r2, V)
        s, status, _ = consider(s, replace(a, ledgers_agree=D))
        self.assertEqual(status, State.BLOCKED)
        s = reopened(s)
        self.assertEqual(s.claims[1].receipt, r2)
        self.assertEqual(s.claims[1].reason, "RECIPIENT_CONFLICT")
        self.assertEqual(reconcile(s, "source", "job2", r2, V)[1], State.BLOCKED)

    def test_changed_original_identity_quarantines_receipt(self):
        a = fixture()
        s, _, _ = reserve(store(), a, a, "attempt1", "content1")
        s, _, _ = reconcile(s, "source", "job1", receipt(), V)
        changed = replace(a.original, revision="different")
        inconsistent = replace(a, original=changed, terminal_binding=changed, current_binding=changed)
        s, status, reason = consider(s, inconsistent)
        self.assertEqual((status, reason), (State.BLOCKED, "IDENTITY_CONFLICT"))
        s = reopened(s)
        self.assertEqual(s.claims[0].receipt, receipt())
        self.assertEqual(s.claims[0].conflict_ref, "IDENTITY_CONFLICT")
        self.assertEqual(reconcile(s, "source", "job1", receipt(), V)[1], State.BLOCKED)

    def test_receipt_collisions_in_both_arrival_orders_and_saturation(self):
        a = fixture()
        b = replace(a.original, job="job2", worker_session="worker2", request="request2")
        other = replace(a, original=b, terminal_binding=b, current_binding=b)
        for first, second in ((a, other), (other, a)):
            for same_message in (True, False):
                with self.subTest(job=first.original.job, same_message=same_message):
                    s, _, _ = reserve(store(), first, first, "attempt1", "content1")
                    r1 = receipt()
                    s, status, _ = reconcile(s, "source", first.original.job, r1, V)
                    self.assertEqual(status, State.RECEIPT_VERIFIED)
                    s, status, _ = reserve(s, second, second, "attempt2", "content2")
                    self.assertEqual(status, State.ATTEMPT_RESERVED)
                    r2 = receipt(attempt="attempt2", digest="content2",
                                 message="message1" if same_message else "message2",
                                 sequence=2 if same_message else 1)
                    s, status, reason = reconcile(s, "source", second.original.job, r2, V)
                    self.assertEqual((status, reason), (State.BLOCKED, "RECEIPT_CONFLICT"))
                    s = reopened(s)
                    self.assertEqual(s.claims[0].receipt, r1)
                    self.assertEqual(s.claims[0].conflict_receipt, r2)
                    self.assertEqual(s.claims[1].reason, "RECIPIENT_CONFLICT")
                    self.assertEqual(reconcile(s, "source", first.original.job, r1, V)[1], State.BLOCKED)
        s, _, _ = reserve(replace(store(), limit=1), a, a, "attempt1", "content1")
        s, _, _ = reconcile(s, "source", "job1", receipt(), V)
        s, status, _ = consider(s, replace(a, ledgers_agree=D))
        self.assertEqual(status, State.BLOCKED)
        self.assertEqual(reopened(s).claims[0].reason, "RECEIPT_CONFLICT")
        s, status, reason = reserve(s, other, other, "attempt2", "content2")
        self.assertEqual((status, reason), (State.BLOCKED, "SATURATED"))
        self.assertEqual(reopened(s).claims[0].receipt, receipt())
        self.assertTrue(s.saturated)

    def test_cross_entry_binding_drift_both_orders_preserves_first_evidence(self):
        a = fixture()
        b = replace(a.original, job="job2", worker_session="worker2", request="request2")
        other = replace(a, original=b, terminal_binding=b, current_binding=b)
        for drift in (replace(a.recipient, pane="pane2"), replace(a.recipient, generation=5)):
            for consider_first in (True, False):
                with self.subTest(drift=drift, consider_first=consider_first):
                    s, _, _ = reserve(store(), a, a, "attempt1", "content1")
                    s, _, _ = reconcile(s, "source", "job1", receipt(), V)
                    persisted = FakeAtomicStore(s)
                    changed = replace(a, recipient=drift, native="final")
                    initial = persisted.value
                    if consider_first:
                        s, status, reason = consider(initial, changed)
                    else:
                        s, status, reason = reconcile(initial, "source", "job1", receipt(), V, changed)
                    self.assertEqual((status, reason), (State.BLOCKED, "BINDING_CHANGED"))
                    self.assertTrue(persisted.commit(initial, s))
                    s = reopened(persisted.value)
                    self.assertEqual((s.claims[0].receipt, s.claims[0].conflict_ref),
                                     (receipt(), "BINDING_CHANGED"))
                    saved = s
                    if consider_first:
                        s, status, _ = reconcile(s, "source", "job1", receipt(), V, changed)
                    else:
                        s, status, _ = consider(s, changed)
                    self.assertEqual(status, State.BLOCKED)
                    self.assertEqual(s, saved)
                    self.assertEqual(consider(s, a)[1], State.BLOCKED)
                    self.assertEqual(reconcile(s, "source", "job1", receipt(), V, a)[1], State.BLOCKED)
                    self.assertEqual(reserve(s, other, other, "attempt2", "content2")[1], State.BLOCKED)
                    self.assertEqual(len(s.claims), 1)

    def test_conflict_order_witness_and_saturation_are_monotone(self):
        a = fixture()
        b = replace(a.original, job="job2", worker_session="worker2", request="request2")
        other = replace(a, original=b, terminal_binding=b, current_binding=b)
        different = receipt(message="other", sequence=2)
        third = receipt(message="third", sequence=3)
        changed = replace(a.original, revision="different")
        identity = replace(a, original=changed, terminal_binding=changed, current_binding=changed)
        for receipt_first in (True, False):
            for successor in (False, True):
                with self.subTest(receipt_first=receipt_first, successor=successor):
                    s, _, _ = reserve(replace(store(), limit=2 if successor else 1),
                                      a, a, "attempt1", "content1")
                    s, _, _ = reconcile(s, "source", "job1", receipt(), V)
                    if successor:
                        s, status, _ = reserve(s, other, other, "attempt2", "content2")
                        self.assertEqual(status, State.ATTEMPT_RESERVED)
                    persisted = FakeAtomicStore(s)
                    before = persisted.value
                    if receipt_first:
                        s, status, _ = reconcile(before, "source", "job1", different, V, a)
                    else:
                        s, status, _ = consider(before, identity)
                    self.assertEqual(status, State.BLOCKED)
                    self.assertTrue(persisted.commit(before, s))
                    s = reopened(persisted.value)
                    first_ref = s.claims[0].conflict_ref
                    self.assertEqual(first_ref, "RECEIPT_MISMATCH" if receipt_first else "IDENTITY_CONFLICT")
                    if not receipt_first:
                        before = s
                        s, status, _ = reconcile(s, "source", "job1", different, V, a)
                        self.assertEqual(status, State.BLOCKED)
                        self.assertEqual(s.revision, before.revision + 1)
                    self.assertEqual((s.claims[0].receipt, s.claims[0].conflict_receipt),
                                     (receipt(), different))
                    self.assertEqual(s.claims[0].conflict_ref, first_ref)
                    if successor:
                        self.assertEqual(s.claims[1].reason, "RECIPIENT_CONFLICT")
                        self.assertEqual(s.claims[1].attempt, "attempt2")
                    s = reopened(s)
                    baseline = s
                    s, _, _ = consider(s, identity)
                    self.assertEqual(s, baseline)
                    s, _, _ = reconcile(s, "source", "job1", different, V, a)
                    self.assertEqual(s, baseline)
                    s, _, _ = reconcile(s, "source", "job1", receipt(attempt="wrong", message="wrong"), V, a)
                    self.assertEqual(s, baseline)
                    s, _, _ = reconcile(s, "source", "job1", third, U, a)
                    self.assertEqual(s, baseline)
                    s, _, _ = reconcile(s, "source", "job1", third, V, a)
                    self.assertEqual(s.claims[0].conflict_receipt, different)
                    self.assertTrue(s.claims[0].conflict_overflow)
                    self.assertEqual(s.claims[0].conflict_ref, first_ref)
                    self.assertEqual(reconcile(reopened(s), "source", "job1", third, V, a)[0], s)

    def test_stale_conflict_commit_rereads_current_before_decision(self):
        a = fixture()
        s, _, _ = reserve(store(), a, a, "attempt1", "content1")
        s, _, _ = reconcile(s, "source", "job1", receipt(), V)
        persisted = FakeAtomicStore(s)
        stale = reopened(s)
        drift = replace(a, recipient=replace(a.recipient, pane="pane2"))
        proposal, status, _ = consider(stale, drift)
        self.assertEqual(status, State.BLOCKED)
        different = receipt(message="other", sequence=2)
        current, status, _ = reconcile(persisted.value, "source", "job1", different, V, a)
        self.assertEqual(status, State.BLOCKED)
        self.assertTrue(persisted.commit(s, current))
        self.assertFalse(persisted.commit(stale, proposal))
        current = reopened(persisted.value)
        reread, status, _ = consider(current, drift)
        self.assertEqual(status, State.BLOCKED)
        self.assertEqual(reread, current)
        self.assertEqual((reread.claims[0].conflict_ref, reread.claims[0].conflict_receipt),
                         ("RECEIPT_MISMATCH", different))


if __name__ == "__main__":
    unittest.main()
