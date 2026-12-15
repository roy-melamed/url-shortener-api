"""Offline tests with fictional facts; no adapters or external state."""

from dataclasses import replace
import unittest

from baseline import Actor, Decision, Facts, Identity, Receipt, handoff_admission, wake_admission


IDENTITY = Identity("document-example", "review-example", "a" * 64, "project-example", "repo-example")
COORDINATOR = Actor("coordinator", "coordinator-example")
WORKER = Actor("worker", "worker-example")
RECEIPT = Receipt("work-example", "wake-example", COORDINATOR, "normalized-example", True)


def facts(actor=COORDINATOR):
    return Facts(
        IDENTITY, IDENTITY, True, True, ("dependency-example",),
        (("dependency-example", "clear"),), "clear", actor, actor, True,
        "work-example", "work-example", "operation-example", "operation-example", "clear",
    )


class PolicyTests(unittest.TestCase):
    def test_independent_positive_paths(self):
        self.assertEqual(wake_admission(facts()), Decision(True, "eligible"))
        self.assertEqual(
            handoff_admission(facts(WORKER), RECEIPT, (RECEIPT,)),
            Decision(True, "eligible"),
        )
        self.assertFalse(wake_admission(facts(WORKER)).admitted)
        self.assertFalse(handoff_admission(facts(), RECEIPT, (RECEIPT,)).admitted)

    def test_approval_is_exact_and_explicit(self):
        for altered in (
            replace(facts(), approval_verified=False),
            replace(facts(), approval_verified=None),
            replace(facts(), observed_identity=replace(IDENTITY, document="other")),
            replace(facts(), observed_identity=replace(IDENTITY, review="other")),
            replace(facts(), observed_identity=replace(IDENTITY, digest="b" * 64)),
            replace(facts(), observed_identity=replace(IDENTITY, project="other")),
            replace(facts(), observed_identity=replace(IDENTITY, repository="other")),
            replace(facts(), expected_identity=replace(IDENTITY, digest="bad")),
            replace(facts(), expected_identity=None),
        ):
            with self.subTest(altered=altered):
                self.assertEqual(wake_admission(altered), Decision(False, "approval_unverified"))

    def test_malformed_document_identity_withholds_both_gates(self):
        malformed = (
            "/fictional/invalid\x00PRD.md",
            "fictional\x00document",
            "fictional/\x01document",
            "fictional/\ndocument",
            "fictional/\x7fdocument",
            "fictional/\x85document",
            "fictional/\ud800document",
            "",
            " fictional/document",
            None,
        )
        for document in malformed:
            bad = replace(IDENTITY, document=document)
            for expected, observed in ((bad, bad), (bad, IDENTITY), (IDENTITY, bad)):
                for label, actor in (("wake", COORDINATOR), ("handoff", WORKER)):
                    with self.subTest(document=repr(document), pairing=(expected, observed), gate=label):
                        candidate = replace(facts(actor), expected_identity=expected, observed_identity=observed)
                        outcome = (wake_admission(candidate) if label == "wake" else
                                   handoff_admission(candidate, RECEIPT, (RECEIPT,)))
                        self.assertEqual(outcome, Decision(False, "approval_unverified"))

    def test_valid_fictional_document_names_remain_eligible(self):
        for document in ("document-example", "/fictional/PRD.md", "fictional/nested file.md",
                         "fictional/résumé-文档.md"):
            identity = replace(IDENTITY, document=document)
            wake = replace(facts(), expected_identity=identity, observed_identity=identity)
            handoff = replace(facts(WORKER), expected_identity=identity, observed_identity=identity)
            with self.subTest(document=document):
                self.assertEqual(wake_admission(wake), Decision(True, "eligible"))
                self.assertEqual(handoff_admission(handoff, RECEIPT, (RECEIPT,)), Decision(True, "eligible"))

    def test_dependency_and_hold_require_complete_clear_inventory(self):
        for altered in (
            replace(facts(), inventory_complete=False),
            replace(facts(), inventory_complete=None),
            replace(facts(), dependencies=None),
            replace(facts(), clearances=()),
            replace(facts(), clearances=(("dependency-example", "unknown"),)),
            replace(facts(), clearances=(("dependency-example", "held"),)),
            replace(facts(), dependencies=("dependency-example", "dependency-example")),
            replace(facts(), clearances=(("dependency-example", "clear"), ("extra", "clear"))),
            replace(facts(), clearances=(("dependency-example", "clear"),) * 2),
            replace(facts(), work_clearance="held"),
            replace(facts(), work_clearance=None),
        ):
            with self.subTest(altered=altered):
                self.assertFalse(wake_admission(altered).admitted)
        self.assertTrue(wake_admission(replace(facts(), dependencies=(), clearances=())).admitted)

    def test_actor_and_operation_must_match(self):
        for altered in (
            replace(facts(), actor_ready=False),
            replace(facts(), actor_ready=None),
            replace(facts(), expected_actor=None),
            replace(facts(), observed_actor=Actor("coordinator", "other")),
            replace(facts(), observed_actor=WORKER),
            replace(facts(), observed_work="other"),
            replace(facts(), observed_operation="other"),
            replace(facts(), expected_operation=""),
        ):
            with self.subTest(altered=altered):
                self.assertFalse(wake_admission(altered).admitted)

    def test_history_never_admits_again(self):
        for state in ("pending", "reserved", "delivered", "uncertain", "unknown", "", None):
            saved = replace(facts(), delivery=state)
            with self.subTest(state=state):
                self.assertEqual(wake_admission(saved), Decision(False, "delivery_not_clear"))
                self.assertEqual(wake_admission(saved), Decision(False, "delivery_not_clear"))

    def test_receipt_must_be_unique_exact_and_verified(self):
        for expected, supplied in (
            (RECEIPT, ()),
            (RECEIPT, (RECEIPT, RECEIPT)),
            (RECEIPT, (replace(RECEIPT, content="normalized-example more"),)),
            (RECEIPT, (replace(RECEIPT, actor=Actor("coordinator", "other")),)),
            (RECEIPT, (replace(RECEIPT, operation="other"),)),
            (RECEIPT, (replace(RECEIPT, verified=False),)),
            (replace(RECEIPT, work="other"), (replace(RECEIPT, work="other"),)),
            (None, (RECEIPT,)),
            (RECEIPT, None),
        ):
            with self.subTest(expected=expected, supplied=supplied):
                self.assertEqual(
                    handoff_admission(facts(WORKER), expected, supplied),
                    Decision(False, "receipt_unverified"),
                )

    def test_unsupported_state_and_malformed_facts_withhold(self):
        self.assertEqual(wake_admission(None), Decision(False, "invalid_facts"))
        self.assertFalse(wake_admission(replace(facts(), delivery="continuation")).admitted)
        self.assertFalse(wake_admission(replace(facts(), inventory_complete=1)).admitted)
        self.assertFalse(wake_admission(replace(facts(), actor_ready=1)).admitted)


if __name__ == "__main__":
    unittest.main()
