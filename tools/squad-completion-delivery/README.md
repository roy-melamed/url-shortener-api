# Offline completion delivery contract

This Python standard-library model accepts only caller-supplied synthetic,
normalized facts. It models the original dispatch, terminal binding, complete
current route/dependency/hold authorization, cutover fence, exclusive owner,
recipient boundary, and conservative delivery evidence. `consider` has no
delivery side effect. `reserve` models a single atomic intent after a second
observation; `reconcile` can only confirm its exact modeled receipt or retain
uncertainty. A watermark is not authorization. Callers must preserve the
original sources, which are immutable inputs here.

The in-memory immutable store is not a database, lock, clock, durable fence,
transport, route resolver, or receipt verifier. Persistence/reopen and competing
scans in tests are synthetic fixtures; caller-supplied proof is not operational
authority. A synthetic compare-and-swap demonstrates the required atomic
boundary; the policy alone cannot enforce concurrency. The modeled sequence
fence is not a clock and elapsed time never authorizes a retry. Real adapters,
provenance, shared fencing, supported conditional
recipient delivery, storage recovery and read-only diagnostic exposure remain
separate blocked work. No installation, activation, real notification, worker
replay, Jira action or scheduler change is provided.

The fixture binds the fence to a producer and epoch, and retains declared
prerequisites separately from the complete bound closure. Its simulated
transaction reserves both completion and exact recipient; unresolved attempts
retain the recipient across reopen. Native receipts are immutable typed facts,
unique by recipient session/message and session/sequence, with conflicting
evidence pinned rather than retried. Reasons and last verified steps are bounded
in the claim or diagnostic and a saturated fixture withholds new reservations.
None of these supplied facts proves real producer or receipt authority.

The synthetic binding includes a bounded adjacency witness. Its reachable
nodes must exactly match the bound closure, with explicit leaf entries. A
native authority/session slot remains occupied despite pane or generation
changes. A receipt or cross-ledger contradiction preserves the original receipt
and quarantines that slot and its already committed claims. The fake CAS uses
the store revision; this does not provide trusted rollback detection or
independent persistence. Dependency readiness remains one normalized aggregate
proof, not separately modeled proof for each graph node. There is no modeled
conflict-resolution transition; conflicts remain blocked.

Existing-claim reads and receipt reconciliation share the same current
original/recipient binding check; a historical receipt cannot substitute for
current authority. First conflict metadata is immutable. One bounded typed
contradictory receipt and a single overflow flag are reserved in each claim;
repeated identical evidence is read-only, including after fixture reopen.
This is not proof that a real failed store commit can persist a safety veto.

Run `python3 -B -m unittest discover -s tools/squad-completion-delivery -p 'test_*.py' -v`.
