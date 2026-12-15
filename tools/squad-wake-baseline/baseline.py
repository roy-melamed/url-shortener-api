"""Pure policy comparisons; inputs are assertions from a separately trusted caller.

Construct all records explicitly: an expected and observed approval identity,
verified approval, complete dependency inventory and clearances, expected and
observed ready actor, stable work/operation identities and delivery disposition.
For handoffs also supply exactly one previously verified, normalized receipt and
its expected full identity and content. Missing, unknown or conflicting facts
withhold. No default identity, binding, state, transport, clock or I/O exists.
An admit result is not authority to send; adapters must revalidate and reserve.
"""

from dataclasses import dataclass
import re


@dataclass(frozen=True)
class Identity:
    document: str
    review: str
    digest: str
    project: str
    repository: str


@dataclass(frozen=True)
class Actor:
    role: str
    binding: str


@dataclass(frozen=True)
class Receipt:
    work: str
    operation: str
    actor: Actor
    content: str
    verified: bool


@dataclass(frozen=True)
class Facts:
    expected_identity: Identity
    observed_identity: Identity
    approval_verified: bool
    inventory_complete: bool
    dependencies: tuple[str, ...]
    clearances: tuple[tuple[str, str], ...]
    work_clearance: str
    expected_actor: Actor
    observed_actor: Actor
    actor_ready: bool
    expected_work: str
    observed_work: str
    expected_operation: str
    observed_operation: str
    delivery: str


@dataclass(frozen=True)
class Decision:
    admitted: bool
    reason: str


def _text(value: object) -> bool:
    return type(value) is str and bool(value) and value == value.strip()


def _document(value: object) -> bool:
    """Validate fictional document identity text without resolving any path."""
    return (_text(value) and all(
        not (ord(char) < 0x20 or 0x7f <= ord(char) <= 0x9f or 0xd800 <= ord(char) <= 0xdfff)
        for char in value
    ))


def _identity(value: object) -> bool:
    return (
        type(value) is Identity
        and _document(value.document)
        and all(_text(part) for part in (
            value.review, value.project, value.repository
        ))
        and type(value.digest) is str
        and re.fullmatch(r"[0-9a-f]{64}", value.digest) is not None
    )


def _actor(value: object) -> bool:
    return type(value) is Actor and _text(value.role) and _text(value.binding)


def _common(facts: object, expected_role: str) -> Decision:
    if type(facts) is not Facts:
        return Decision(False, "invalid_facts")
    if (
        not _identity(facts.expected_identity)
        or not _identity(facts.observed_identity)
        or facts.expected_identity != facts.observed_identity
        or facts.approval_verified is not True
    ):
        return Decision(False, "approval_unverified")
    if (
        facts.inventory_complete is not True
        or type(facts.dependencies) is not tuple
        or type(facts.clearances) is not tuple
        or not all(_text(item) for item in facts.dependencies)
        or len(set(facts.dependencies)) != len(facts.dependencies)
        or not all(
            type(item) is tuple and len(item) == 2
            and _text(item[0]) and type(item[1]) is str and item[1] == "clear"
            for item in facts.clearances
        )
    ):
        return Decision(False, "dependencies_unverified")
    keys = tuple(item[0] for item in facts.clearances)
    if len(set(keys)) != len(keys) or set(keys) != set(facts.dependencies):
        return Decision(False, "dependencies_unverified")
    if type(facts.work_clearance) is not str or facts.work_clearance != "clear":
        return Decision(False, "work_not_clear")
    if (
        not _actor(facts.expected_actor)
        or not _actor(facts.observed_actor)
        or facts.expected_actor != facts.observed_actor
        or facts.expected_actor.role != expected_role
        or facts.actor_ready is not True
    ):
        return Decision(False, "actor_unverified")
    if (
        not all(_text(item) for item in (
            facts.expected_work, facts.observed_work,
            facts.expected_operation, facts.observed_operation,
        ))
        or facts.expected_work != facts.observed_work
        or facts.expected_operation != facts.observed_operation
    ):
        return Decision(False, "operation_unverified")
    if type(facts.delivery) is not str or facts.delivery != "clear":
        return Decision(False, "delivery_not_clear")
    return Decision(True, "eligible")


def wake_admission(facts: Facts) -> Decision:
    """Evaluate wake facts only; no worker handoff follows from this result."""
    return _common(facts, "coordinator")


def _receipt(value: object) -> bool:
    return (
        type(value) is Receipt
        and _text(value.work)
        and _text(value.operation)
        and _actor(value.actor)
        and value.actor.role == "coordinator"
        and _text(value.content)
        and value.verified is True
    )


def handoff_admission(
    facts: Facts, expected_receipt: Receipt, receipts: tuple[Receipt, ...]
) -> Decision:
    """Evaluate worker facts and one exact, independently verified wake receipt."""
    decision = _common(facts, "worker")
    if not decision.admitted:
        return decision
    if (
        not _receipt(expected_receipt)
        or type(receipts) is not tuple
        or len(receipts) != 1
        or not _receipt(receipts[0])
        or receipts[0] != expected_receipt
        or expected_receipt.work != facts.expected_work
    ):
        return Decision(False, "receipt_unverified")
    return Decision(True, "eligible")
