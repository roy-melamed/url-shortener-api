"""Synthetic completion decisions only; this module has no I/O or transport."""

from dataclasses import dataclass, replace
from enum import StrEnum
import re


class Proof(StrEnum):
    VERIFIED = "verified"
    DENIED = "denied"
    UNKNOWN = "unknown"


class State(StrEnum):
    BLOCKED = "blocked"
    VERIFIED_UNSENT = "verified_unsent"
    ATTEMPT_RESERVED = "attempt_reserved"
    UNCERTAIN = "uncertain"
    RECEIPT_VERIFIED = "receipt_verified"
    ALREADY_HANDLED = "already_handled"


def opaque(value):
    """Accept bounded synthetic correlation tokens, not paths or free text."""
    return type(value) is str and re.fullmatch(r"[A-Za-z0-9_-]{1,48}", value) is not None


@dataclass(frozen=True)
class Binding:
    namespace: str
    job: str
    work: str
    operation: str
    sender: str
    sender_call: str
    worker_role: str
    worker_session: str
    request: str
    turn: str
    terminal: str
    artifact: str
    revision: str
    route: str
    review: str
    digest: str
    # Explicit sorted transitive closure; () is a verified empty closure.
    dependencies: tuple[tuple[str, str, str], ...]
    sequence: int
    producer_epoch: str
    declared: tuple[str, ...]


def valid_binding(binding):
    if type(binding) is not Binding:
        return False
    fields = (binding.namespace, binding.job, binding.work, binding.operation, binding.sender,
              binding.sender_call, binding.worker_role, binding.worker_session, binding.request,
              binding.turn, binding.terminal, binding.artifact, binding.revision, binding.route,
              binding.review, binding.digest, binding.producer_epoch)
    deps = binding.dependencies
    return (all(opaque(x) for x in fields) and type(binding.sequence) is int
            and binding.sequence >= 0 and type(deps) is tuple and len(deps) <= 16
            and all(type(d) is tuple and len(d) == 3 and all(opaque(x) for x in d) for d in deps)
            and tuple(sorted(deps)) == deps and len({d[0] for d in deps}) == len(deps)
            and type(binding.declared) is tuple and len(binding.declared) <= 16
            and all(opaque(x) for x in binding.declared)
            and tuple(sorted(set(binding.declared))) == binding.declared)


@dataclass(frozen=True)
class Recipient:
    session: str
    pane: str
    project: str
    role: str
    generation: int
    ready: Proof
    fenced: Proof


@dataclass(frozen=True)
class Observation:
    original: Binding
    terminal_binding: Binding
    current_binding: Binding
    original_proof: Proof
    terminal_proof: Proof
    authorization: Proof
    dependency_readiness: Proof
    hold_clear: Proof
    not_parked_or_refused: Proof
    operation_allowed: Proof
    history_complete_unsent: Proof
    exclusive_owner: Proof
    receipt_capability: Proof
    recipient: Recipient
    # Independent evidence, not an instruction to deliver.
    native: str
    legacy: str
    adjudication: str
    ledgers_agree: Proof


@dataclass(frozen=True)
class Receipt:
    attempt: str
    session: str
    pane: str
    project: str
    generation: int
    message: str
    sequence: int
    digest: str


@dataclass(frozen=True)
class Claim:
    binding: Binding
    recipient: Recipient
    state: State
    attempt: str = ""
    content_digest: str = ""
    receipt: Receipt | None = None
    reason: str = "AWAITING_RECEIPT"
    last_step: str = "intent"


@dataclass(frozen=True)
class Diagnostic:
    binding: Binding
    reason: str
    last_step: str


@dataclass(frozen=True)
class Store:
    fence: int
    trusted: Proof
    producer: str
    producer_epoch: str
    claims: tuple[Claim, ...] = ()
    diagnostics: tuple[Diagnostic, ...] = ()
    watermark: int = 0
    limit: int = 32
    saturated: bool = False


def _recipient_key(r):
    return r.session, r.pane, r.project, r.role, r.generation


def _valid_receipt(c, r):
    return (type(r) is Receipt and all(opaque(x) for x in (
        r.attempt, r.session, r.pane, r.project, r.message, r.digest))
        and type(r.generation) is int and r.generation >= 0
        and type(r.sequence) is int and r.sequence >= 0
        and (r.attempt, r.session, r.pane, r.project, r.generation, r.digest) ==
        (c.attempt, c.recipient.session, c.recipient.pane, c.recipient.project,
         c.recipient.generation, c.content_digest))


def _store_valid(s):
    return (type(s) is Store and type(s.fence) is int and s.fence >= 0
            and opaque(s.producer) and opaque(s.producer_epoch) and type(s.saturated) is bool
            and type(s.watermark) is int and s.watermark >= 0
            and type(s.limit) is int and 1 <= s.limit <= 256
            and type(s.claims) is tuple and type(s.diagnostics) is tuple
            and len(s.claims) + len(s.diagnostics) <= s.limit
            and s.trusted == Proof.VERIFIED
            and all(type(c) is Claim and valid_binding(c.binding)
                    and type(c.recipient) is Recipient
                    and all(opaque(x) for x in (c.recipient.session, c.recipient.pane,
                                                c.recipient.project))
                    and c.recipient.role == "michael" and c.recipient.session == c.binding.sender
                    and type(c.recipient.generation) is int and c.recipient.generation >= 0
                    and c.recipient.ready == Proof.VERIFIED and c.recipient.fenced == Proof.VERIFIED
                    and c.state in (State.ATTEMPT_RESERVED, State.UNCERTAIN, State.RECEIPT_VERIFIED)
                    and type(c.state) is State and opaque(c.attempt) and opaque(c.content_digest)
                    and opaque(c.reason) and opaque(c.last_step)
                    and ((c.state == State.RECEIPT_VERIFIED and _valid_receipt(c, c.receipt))
                         or (c.state != State.RECEIPT_VERIFIED and c.receipt is None))
                    and (c.binding.namespace, c.binding.producer_epoch) == (s.producer, s.producer_epoch)
                    and c.binding.sequence > s.fence for c in s.claims)
            and all(type(d) is Diagnostic and valid_binding(d.binding) and opaque(d.reason)
                    and opaque(d.last_step) for d in s.diagnostics)
            and len({(c.binding.namespace, c.binding.job) for c in s.claims}) == len(s.claims)
            and len({(c.binding.namespace, c.binding.worker_session, c.binding.request)
                     for c in s.claims}) == len(s.claims)
            and len({c.attempt for c in s.claims}) == len(s.claims)
            and len({(d.binding.namespace, d.binding.job) for d in s.diagnostics}) == len(s.diagnostics)
            and len([c for c in s.claims if c.state != State.RECEIPT_VERIFIED])
            == len({_recipient_key(c.recipient) for c in s.claims if c.state != State.RECEIPT_VERIFIED})
            and len([c for c in s.claims if c.receipt is not None])
            == len({(c.receipt.session, c.receipt.message) for c in s.claims if c.receipt is not None})
            and len([c for c in s.claims if c.receipt is not None])
            == len({(c.receipt.session, c.receipt.sequence) for c in s.claims if c.receipt is not None}))


def _diagnose(store, binding, reason, step):
    if not _store_valid(store) or not valid_binding(binding):
        return store
    row = Diagnostic(binding, reason, step)
    # One bounded current diagnostic per job; never evict an existing claim.
    remaining = tuple(d for d in store.diagnostics if
                      (d.binding.namespace, d.binding.job) != (binding.namespace, binding.job))
    if len(store.claims) + len(remaining) + 1 > store.limit:
        return replace(store, saturated=True)
    return replace(store, diagnostics=(*remaining, row))


def _reason(store, obs):
    if not _store_valid(store):
        return "STORE_UNTRUSTED"
    if type(obs) is not Observation or not valid_binding(obs.original):
        return "ORIGINAL_INVALID"
    b = obs.original
    if (b.namespace, b.producer_epoch) != (store.producer, store.producer_epoch):
        return "FENCE_DOMAIN_MISMATCH"
    if b.sequence <= store.fence:
        return "PRE_FENCE"
    if obs.original_proof != Proof.VERIFIED or obs.terminal_proof != Proof.VERIFIED:
        return "ORIGINAL_UNVERIFIED"
    if obs.terminal_binding != b:
        return "TERMINAL_MISMATCH"
    if obs.current_binding != b:
        return "BINDING_CHANGED"
    for name, proof in (("AUTHORIZATION_UNVERIFIED", obs.authorization),
                        ("DEPENDENCY_UNVERIFIED", obs.dependency_readiness),
                        ("HOLD_UNVERIFIED", obs.hold_clear),
                        ("PARK_REFUSAL_UNVERIFIED", obs.not_parked_or_refused),
                        ("OPERATION_UNVERIFIED", obs.operation_allowed)):
        if proof != Proof.VERIFIED:
            return name
    if obs.ledgers_agree != Proof.VERIFIED:
        return "RECEIPT_CONFLICT"
    if obs.adjudication == "handled" or obs.native == "final" or obs.legacy == "delivered":
        return "ALREADY_HANDLED"
    if (obs.adjudication != "none" or obs.native != "pending"
            or obs.legacy not in ("pending", "absent")
            or obs.history_complete_unsent != Proof.VERIFIED):
        return "DELIVERY_UNPROVEN"
    if obs.exclusive_owner != Proof.VERIFIED:
        return "OWNER_UNVERIFIED"
    if obs.receipt_capability != Proof.VERIFIED:
        return "RECEIPT_UNAVAILABLE"
    r = obs.recipient
    if (type(r) is not Recipient or not all(opaque(x) for x in (r.session, r.pane, r.project))
            or r.role != "michael" or r.session != b.sender
            or type(r.generation) is not int or r.generation < 0
            or r.fenced != Proof.VERIFIED):
        return "RECIPIENT_UNVERIFIED"
    if r.ready != Proof.VERIFIED:
        return "RECIPIENT_NOT_READY"
    return "VERIFIED_UNSENT"


def consider(store, observation):
    """Evaluate a normalized observation; watermark is never send authority."""
    reason = _reason(store, observation)
    binding = observation.original if type(observation) is Observation else None
    if not _store_valid(store) or not valid_binding(binding):
        return store, State.BLOCKED, reason
    existing = [c for c in store.claims if
                (c.binding.namespace, c.binding.job) == (binding.namespace, binding.job)]
    other_turn = [c for c in store.claims if
                  (c.binding.namespace, c.binding.worker_session, c.binding.request) ==
                  (binding.namespace, binding.worker_session, binding.request)
                  and c.binding.job != binding.job]
    if other_turn or (existing and existing[0].binding != binding):
        updated = _diagnose(store, binding, "IDENTITY_CONFLICT", "identity")
        return updated, State.BLOCKED, "SATURATED" if updated.saturated else "IDENTITY_CONFLICT"
    if existing:
        claim = existing[0]
        if claim.reason == "RECEIPT_CONFLICT":
            return store, State.BLOCKED, claim.reason
        return store, claim.state, claim.reason
    if reason == "ALREADY_HANDLED":
        return store, State.ALREADY_HANDLED, reason
    if reason != "VERIFIED_UNSENT":
        updated = _diagnose(store, binding, reason, "intake")
        return updated, State.BLOCKED, "SATURATED" if updated.saturated else reason
    if store.saturated:
        return store, State.BLOCKED, "SATURATED"
    return store, State.VERIFIED_UNSENT, reason


def reserve(store, observation, boundary, attempt, content_digest):
    """Model an atomic claim after a second full authorization observation."""
    store, state, reason = consider(store, observation)
    if state != State.VERIFIED_UNSENT:
        return store, state, reason
    boundary_reason = _reason(store, boundary)
    if boundary_reason != "VERIFIED_UNSENT":
        updated = _diagnose(store, observation.original, boundary_reason, "intake")
        return updated, State.BLOCKED, "SATURATED" if updated.saturated else boundary_reason
    if boundary.original != observation.original or boundary.recipient != observation.recipient:
        updated = _diagnose(store, observation.original, "BOUNDARY_CHANGED", "intake")
        return updated, State.BLOCKED, "SATURATED" if updated.saturated else "BOUNDARY_CHANGED"
    if any(_recipient_key(c.recipient) == _recipient_key(boundary.recipient)
           and c.state != State.RECEIPT_VERIFIED for c in store.claims):
        updated = _diagnose(store, observation.original, "RECIPIENT_OCCUPIED", "intake")
        return updated, State.BLOCKED, "SATURATED" if updated.saturated else "RECIPIENT_OCCUPIED"
    if not opaque(attempt) or not opaque(content_digest) or any(c.attempt == attempt for c in store.claims):
        updated = _diagnose(store, observation.original, "ATTEMPT_INVALID", "boundary")
        return updated, State.BLOCKED, "SATURATED" if updated.saturated else "ATTEMPT_INVALID"
    diagnostics = tuple(d for d in store.diagnostics if
                        (d.binding.namespace, d.binding.job) !=
                        (observation.original.namespace, observation.original.job))
    if len(store.claims) + len(diagnostics) + 1 > store.limit:
        return replace(store, saturated=True), State.BLOCKED, "SATURATED"
    claim = Claim(observation.original, observation.recipient, State.ATTEMPT_RESERVED,
                  attempt, content_digest)
    return replace(store, claims=(*store.claims, claim), diagnostics=diagnostics), claim.state, "RESERVED"


def reconcile(store, namespace, job, receipt, proof):
    """Model receipt reconciliation; missing or mismatched proof never reopens a claim."""
    if not _store_valid(store):
        return store, State.BLOCKED, "STORE_UNTRUSTED"
    matches = [c for c in store.claims if (c.binding.namespace, c.binding.job) == (namespace, job)]
    if len(matches) != 1:
        return store, State.BLOCKED, "CLAIM_MISSING"
    claim = matches[0]
    if claim.reason == "RECEIPT_CONFLICT":
        return store, State.BLOCKED, "RECEIPT_CONFLICT"
    if claim.state == State.RECEIPT_VERIFIED:
        if proof == Proof.VERIFIED and receipt == claim.receipt:
            return store, claim.state, "EXISTING_RECEIPT"
        updated = replace(claim, reason="RECEIPT_CONFLICT", last_step="receipt")
        return replace(store, claims=tuple(updated if c == claim else c for c in store.claims)), State.BLOCKED, "RECEIPT_CONFLICT"
    if claim.state not in (State.ATTEMPT_RESERVED, State.UNCERTAIN):
        return store, State.BLOCKED, "CLAIM_INVALID"
    if proof != Proof.VERIFIED:
        failure = "RECEIPT_PROOF_UNVERIFIED"
    elif type(receipt) is not Receipt:
        failure = "RECEIPT_INVALID"
    elif receipt.attempt != claim.attempt:
        failure = "RECEIPT_ATTEMPT_MISMATCH"
    elif (receipt.session, receipt.pane, receipt.project, receipt.generation) != (
        claim.recipient.session, claim.recipient.pane, claim.recipient.project, claim.recipient.generation
    ):
        failure = "RECEIPT_RECIPIENT_MISMATCH"
    elif receipt.digest != claim.content_digest:
        failure = "RECEIPT_DIGEST_MISMATCH"
    elif not _valid_receipt(claim, receipt):
        failure = "RECEIPT_INVALID"
    else:
        failure = ""
    valid = failure == ""
    collision = valid and any(c.receipt is not None and
        (c.receipt.session == receipt.session and
         (c.receipt.message == receipt.message or c.receipt.sequence == receipt.sequence))
        for c in store.claims if c != claim)
    reason = "RECEIPT_CONFLICT" if collision else ("RECEIPT_VERIFIED" if valid else failure)
    valid = valid and not collision
    updated = replace(claim, state=State.RECEIPT_VERIFIED if valid else State.UNCERTAIN,
                      receipt=receipt if valid else None, reason=reason,
                      last_step="receipt" if valid else "intent")
    return replace(store, claims=tuple(updated if c == claim else c for c in store.claims)), updated.state, (
        reason)
