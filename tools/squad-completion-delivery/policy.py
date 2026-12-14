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


def valid_binding(binding):
    if type(binding) is not Binding:
        return False
    fields = (binding.namespace, binding.job, binding.work, binding.operation, binding.sender,
              binding.sender_call, binding.worker_role, binding.worker_session, binding.request,
              binding.turn, binding.terminal, binding.artifact, binding.revision, binding.route,
              binding.review, binding.digest)
    deps = binding.dependencies
    return (all(opaque(x) for x in fields) and type(binding.sequence) is int
            and binding.sequence >= 0 and type(deps) is tuple and len(deps) <= 16
            and all(type(d) is tuple and len(d) == 3 and all(opaque(x) for x in d) for d in deps)
            and tuple(sorted(deps)) == deps and len({d[0] for d in deps}) == len(deps))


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
class Claim:
    binding: Binding
    recipient: Recipient
    state: State
    attempt: str = ""
    content_digest: str = ""
    message: str = ""


@dataclass(frozen=True)
class Diagnostic:
    job: str
    reason: str
    last_step: str


@dataclass(frozen=True)
class Store:
    fence: int
    trusted: Proof
    claims: tuple[Claim, ...] = ()
    diagnostics: tuple[Diagnostic, ...] = ()
    watermark: int = 0
    limit: int = 32


def _store_valid(s):
    return (type(s) is Store and type(s.fence) is int and s.fence >= 0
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
                    and ((c.state == State.RECEIPT_VERIFIED and opaque(c.message))
                         or (c.state != State.RECEIPT_VERIFIED and c.message == ""))
                    and c.binding.sequence > s.fence for c in s.claims)
            and all(type(d) is Diagnostic and opaque(d.job) and opaque(d.reason)
                    and opaque(d.last_step) for d in s.diagnostics)
            and len({(c.binding.namespace, c.binding.job) for c in s.claims}) == len(s.claims)
            and len({(c.binding.namespace, c.binding.worker_session, c.binding.request)
                     for c in s.claims}) == len(s.claims)
            and len({c.attempt for c in s.claims}) == len(s.claims)
            and len({d.job for d in s.diagnostics}) == len(s.diagnostics))


def _diagnose(store, binding, reason, step):
    if not _store_valid(store) or not valid_binding(binding):
        return store
    row = Diagnostic(binding.job, reason, step)
    # One bounded current diagnostic per job; never evict an existing claim.
    remaining = tuple(d for d in store.diagnostics if d.job != binding.job)
    if len(store.claims) + len(remaining) + 1 > store.limit:
        return store
    return replace(store, diagnostics=(*remaining, row))


def _reason(store, obs):
    if not _store_valid(store):
        return "STORE_UNTRUSTED"
    if type(obs) is not Observation or not valid_binding(obs.original):
        return "ORIGINAL_INVALID"
    b = obs.original
    if b.sequence <= store.fence:
        return "PRE_FENCE"
    if obs.original_proof != Proof.VERIFIED or obs.terminal_proof != Proof.VERIFIED:
        return "ORIGINAL_UNVERIFIED"
    if obs.terminal_binding != b:
        return "TERMINAL_MISMATCH"
    if obs.current_binding != b:
        return "BINDING_CHANGED"
    if any(p != Proof.VERIFIED for p in (
        obs.authorization, obs.dependency_readiness, obs.hold_clear,
        obs.not_parked_or_refused, obs.operation_allowed,
    )):
        return "AUTHORIZATION_UNVERIFIED"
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
        return _diagnose(store, binding, "IDENTITY_CONFLICT", "identity"), State.BLOCKED, "IDENTITY_CONFLICT"
    if existing:
        claim = existing[0]
        return store, claim.state, "EXISTING_CLAIM"
    if reason == "ALREADY_HANDLED":
        return store, State.ALREADY_HANDLED, reason
    if reason != "VERIFIED_UNSENT":
        return _diagnose(store, binding, reason, "intake"), State.BLOCKED, reason
    return store, State.VERIFIED_UNSENT, reason


def reserve(store, observation, boundary, attempt, content_digest):
    """Model an atomic claim after a second full authorization observation."""
    store, state, reason = consider(store, observation)
    if state != State.VERIFIED_UNSENT:
        return store, state, reason
    if (_reason(store, boundary) != "VERIFIED_UNSENT" or boundary.original != observation.original
            or boundary.recipient != observation.recipient):
        return _diagnose(store, observation.original, "BOUNDARY_CHANGED", "boundary"), State.BLOCKED, "BOUNDARY_CHANGED"
    if not opaque(attempt) or not opaque(content_digest) or any(c.attempt == attempt for c in store.claims):
        return _diagnose(store, observation.original, "ATTEMPT_INVALID", "boundary"), State.BLOCKED, "ATTEMPT_INVALID"
    diagnostics = tuple(d for d in store.diagnostics if d.job != observation.original.job)
    if len(store.claims) + len(diagnostics) + 1 > store.limit:
        return store, State.BLOCKED, "SATURATED"
    claim = Claim(observation.original, observation.recipient, State.ATTEMPT_RESERVED,
                  attempt, content_digest)
    return replace(store, claims=(*store.claims, claim), diagnostics=diagnostics), claim.state, "RESERVED"


def reconcile(store, namespace, job, attempt, session, generation, message, digest, proof):
    """Model receipt reconciliation; missing or mismatched proof never reopens a claim."""
    if not _store_valid(store):
        return store, State.BLOCKED, "STORE_UNTRUSTED"
    matches = [c for c in store.claims if (c.binding.namespace, c.binding.job) == (namespace, job)]
    if len(matches) != 1:
        return store, State.BLOCKED, "CLAIM_MISSING"
    claim = matches[0]
    if claim.state == State.RECEIPT_VERIFIED:
        return store, claim.state, "EXISTING_RECEIPT"
    if claim.state not in (State.ATTEMPT_RESERVED, State.UNCERTAIN):
        return store, State.BLOCKED, "CLAIM_INVALID"
    valid = (proof == Proof.VERIFIED and claim.attempt == attempt and claim.recipient.session == session
             and claim.recipient.generation == generation and claim.content_digest == digest
             and opaque(message))
    updated = replace(claim, state=State.RECEIPT_VERIFIED if valid else State.UNCERTAIN,
                      message=message if valid else "")
    return replace(store, claims=tuple(updated if c == claim else c for c in store.claims)), updated.state, (
        "RECEIPT_VERIFIED" if valid else "RECEIPT_UNPROVEN")
