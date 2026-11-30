# Frozen-candidate approval handoff core (URL-36)

This is a default-off library, not an active service. It has no live Jira
connector, credentials, scheduler, network client, delivery client, GitHub
mutation, merge or deployment operation. No activation is authorized by this
implementation. Michael owns any later operational verification and promotion.

## Interfaces and trust boundaries

`create_ledger(path, config)` is explicit one-time initialization. The caller
must establish and preserve a private directory, authentic configuration, UTC
clock and a no-replay cutoff; `consumed_event_ids` must include `10694`. Never
reinitialize a missing/corrupt production ledger. `Core` refuses to open unless
`enabled=True` is explicitly supplied and an existing ledger has matching
configuration, schema and integrity. SQLite uses WAL, FULL synchronous mode and
immediate transactions. A lost or modified ledger, unknown schema/config,
failed integrity check, or I/O/contention failure is a hold, not permission to
start a fresh history.

`Source` is a **trusted, read-only injected adapter contract**, not an actual
connector. Before operational activation it must be independently implemented
and verified to authenticate the source, prove immutable frozen ref/SHA/tree, current
main baseline and **complete** net-new tickets/commits/PRs, verify Pam's evidence,
read full paginated status history through the requested bound, detect evidence
edits/revocation/conflicting bindings, and reconcile external receipts. A
caller-provided boolean is not external evidence by itself. In particular,
`baseline_content_included` must be based on a defensible content/inclusion
proof and complete manifest; **main need not be a literal ancestor of stage**
(e.g. squash promotion). If any part of that proof or complete current history
is unavailable, the adapter must raise a hold, not fabricate an attestation.
This repository does not provide or certify that production adapter.

`register` requires an affirmative adapter-observed link from each issue's
Evidence Review epoch, evidence digest and authoritative evidence revision to
the exact canonical candidate and Pam digest while still in that status,
before any matching approval. The
SQLite uniqueness constraint prevents a competing candidate for that
issue/epoch. The candidate digest covers the canonical manifest including Pam's
exact-candidate PASS. `scan` pages all allowlisted ticket histories into memory,
rejects malformed, repeated or incomplete pages and commits events and
watermark atomically. It overlaps the persisted watermark, rejects stable ID
conflicts and never advances after a partial scan. `Retryable(seconds)` records
a bounded attempt and earliest next scan using an injected trusted clock at
failure receipt, not the earlier scan bound; callers must respect the persisted
Retry-After minimum. Exhaustion, malformed retry
metadata or stale concurrent scans hold; there is no hidden sleep or polling
loop. Event `10694` is bootstrap-consumed, never an approval for a new handoff.

`claim` requires a complete candidate-specific scan through the current instant,
fresh independent adapter observations for every ticket and exact configured
Roy account/status IDs, a post-binding, post-cutoff latest matching event,
affirmative adapter verification linking that exact event and epoch to the
manifest and Pam digest, and unchanged evidence, manifest, main and source ref.
The ledger's monotonic revision fences bindings and completed scans (including
same-bound rescans and shared-ticket history) against concurrent claim commits.
It reserves one UTC window
and one candidate in a transaction, incrementing a durable fence. No outside
window catch-up or duplicate candidate/window claim is allowed. The returned
stable ID, manifest, event IDs and fence are the only queue handoff intent;
there is **no delivery side effect**. Treat any process interruption after a
claim as ambiguous and reconcile externally before attempting any action.
`mark_ambiguous` must be committed before any delivery attempt and records the
attempt; `record_receipt` accepts only a receipt
verified by the trusted reconciliation adapter and records it durably.
Unverified receipt or stale fence holds. This is not a claim of exactly-once
external delivery: the receiver must deduplicate/reconcile the stable ID.
`inspect_handoff` reopens the recorded intent and receipt for reconciliation;
it performs no delivery.

Michael independently verifies Roy's exact binding for every included ticket,
source/manifest, protections, Dwight's actual assigned-session exact-head
submitted review, current-main CI, threads and head before a protected
promotion. Pam independently verifies resulting main. Production needs separate
exact-artifact/target Roy authorization. These are outside this core.

## Deterministic offline verification and restart

Run `python3 -B -m unittest discover -s tests/frozen-candidate-handoff -v`.
The tests use synthetic IDs, fixture-only adapters, private temporary SQLite
ledgers and no external services. Restart tests close and reopen the same
ledger, retain claim/retry state, and require reconciliation for ambiguous
handoffs. These tests do not prove production authentication, live Jira
pagination/visibility, actual adapter completeness, host power-loss guarantees,
external receiver deduplication, scheduling, or operational activation.
