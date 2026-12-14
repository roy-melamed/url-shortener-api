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

Run `python3 -B -m unittest discover -s tools/squad-completion-delivery -p 'test_*.py' -v`.
