# Frozen-candidate approval handoff core (URL-36)

This is a default-off library, not an active service. It has no live Jira
connector, credentials, scheduler, network client, delivery client, GitHub
mutation, merge or deployment operation. No activation is authorized by this
implementation. Michael owns any later operational verification and promotion.

**Local draft, not review-ready:** fixture recovery depends on an independently
verified quiescence and outcome proof; the provided verifier is not an
operational authentication mechanism. The fixture correction requires
independent exact-head review and all acceptance and activation gates. The
fixture checks are not permission to deploy or activate anything.

`fixture_receiver_check` revalidates the exact ledger intent and injected
source proofs against the fixture clock. It is not a receiver, authentication,
transport or delivery permission. A future independently authenticated receiver
must enforce identity, current proofs and time at acceptance: neither a returned
intent nor any finite series of earlier clock samples proves a later acceptance
is timely.

### Offline regression map

The tests are in `tests/frozen-candidate-handoff`. Names below omit the `test_`
prefix; they describe fixture evidence, not production properties.

- Write-fence findings: `test_write_fence_protocol.py` covers stale register,
  receipt and receiver cleanup using
  `retired_registration_does_not_write_or_report_success`,
  `retired_receipt_cannot_write_or_report_success`, and
  `retired_receiver_failure_does_not_mutate_new_owner_state`; the binding-time
  regression is `approval_before_binding_commit_never_qualifies`.
  `retired_scan_rolls_back_events_watermark_and_retry`,
  `retired_producer_does_not_create_intent_or_mutate_successor`,
  `retired_receiver_expiry_does_not_write_reconciliation_under_new_owner`, and
  `producer_response_loss_never_cleans_up_under_new_owner` cover the rest of
  the source-write and cleanup inventory.
- Binding/crash boundaries: `initial_transaction_exception_rolls_back_candidate_and_binding`,
  `ready_transaction_exception_cannot_tear_result_or_release`,
  `pending_crash_requires_exact_recovery_and_tombstones_epoch`,
  `ready_commit_response_loss_replay_preserves_times_and_result`, and
  `ready_without_matching_atomic_result_cannot_qualify_or_replay` cover
  rollback, recovery, tombstones and audit-only READY replay.
  `approval_during_initial_commit_is_before_ready_after`,
  `approval_after_initial_commit_before_ready_sample_is_denied`,
  `equal_to_ready_after_never_qualifies`,
  `event_after_ready_sample_before_ready_commit_qualifies_only_after_commit`,
  `approval_strictly_after_ready_can_qualify`,
  `future_evidence_does_not_create_pending_binding`,
  `invalid_or_regressed_clock_before_initial_lock_writes_no_binding`, and
  `clock_regression_after_pending_keeps_owner_and_noneligible_set` cover the
  trusted time and readiness boundaries. `verified_receipt_exact_replay_does_not_change_handoff`
  and `guard_rejects_cross_kind_and_candidate_before_any_mutation` cover replay
  and operation identity.
- Third-review counterexample, retired owner / source admission:
  `retired_owner_must_not_enter_adapter`,
  `recovery_during_and_between_admitted_pages_stays_held`,
  `admitted_before_invocation_reopen_requires_proof_and_fences_old_owner`,
  `between_pages_requires_complete_verified_account_across_reopen`,
  `verification_race_with_new_admission_must_not_retire`,
  `inflight_unknown_outcome_and_unverified_issuer_cannot_release`, and
  `other_connection_cannot_issue_or_finish_live_owner`.
- Third-review counterexample, shared history after the candidate cut:
  `shared_ticket_event_after_candidate_cut_must_not_qualify`,
  `known_newer_revocation_never_falls_back_to_old_approval`, and
  `receiver_holds_on_known_newer_shared_ticket_revocation`. The positive
  exact-cut and no-delivery control is `receiver_accepts_exact_once_without_delivery`.
- Third-review counterexample, final owner-release COMMIT across close:
  `final_owner_release_returns_only_opaque_audit_id`, which reopens the audit
  record and checks close, later, next day and a verified receipt;
  `receiver_clock_advance_during_proof_reads_is_reconciliation_only` covers
  the receiver decision. No fixture proves physical external acceptance time.
- Attributable recovery and conflicting outcomes:
  `all_admissions_reconciled_and_retry_budget_not_reset`,
  `reconciled_retry_preserves_budget_deadline_and_conflict_hold`, and
  `late_conflicting_failure_counts_distinct_attempt_and_maximum`.
- Original binding, evidence, actor, consumed-event and immutable-config cases:
  `candidate_evidence_and_event_binding_must_be_affirmative_and_exact`,
  `wrong_actor_path_partial_and_revocation_fail_closed`,
  `policy_is_validated_and_immutable_after_open`, and
  `known_bootstrap_event_is_never_replayed`.
- Same-bound and shared-ticket revocation: `same_bound_concurrent_revocation_scan_invalidates_claim`
  and `shared_ticket_other_candidate_scan_invalidates_stale_claim`.
- Page/replay, retry receipt and restart: `pagination_failure_does_not_advance`,
  `failure_receipt_time_controls_retry_after_across_restart`,
  `retry_exhaustion_survives_restart`, and
  `approval_claim_receipt_restart_and_duplicate`.
- Shared-source contenders and claim denial: `overlapping_scan_must_not_issue_a_source_page`,
  `different_candidate_contender_issues_no_pages`,
  `gate_serializes_real_read_boundaries_across_connections`,
  `claim_must_not_bypass_pending_retry`, and
  `retry_blocks_claim_even_after_deadline_until_fresh_scan`.
- Exact attempts, deadline order and stale completion:
  `two_attributable_failures_preserve_max_in_both_arrival_orders`,
  `failure_replay_is_idempotent_conflict_holds_and_keeps_stricter_deadline`,
  `late_failure_after_success_stays_fail_closed_on_reopen`,
  `stale_success_and_failure_cannot_clear_current_owner`,
  `before_exact_after_deadline_scan_and_claim`, and
  `public_success_cannot_clear_retry_without_complete_scan`.
- Interrupted operation and recovery: `interrupted_owner_survives_reopen_requires_exact_verified_recovery`,
  `issued_io_interruption_survives_reopen_without_progress`,
  `crash_before_failure_commit_preserves_owner_and_watermark`,
  `recovery_of_verified_failure_preserves_deadline_and_budget`, and
  `unknown_schema_fails_closed`.
- Window, proof cut, regression and restart:
  `claim_at_window_last_instant_with_fresh_cut`,
  `cut_freshness_exactly_30_seconds_is_denied`,
  `future_scan_cut_and_freshness_just_below_30_seconds`,
  `missing_or_mixed_scan_and_proof_cuts_hold`,
  `window_close_observed_during_read_persists_across_restart`, and
  `new_day_does_not_reuse_old_scan`.
- Decision/commit/return: `decision_clock_after_write_lock_denies_at_close`,
  `window_closes_after_decision_before_commit`,
  `window_closes_after_decision_commit_no_deliverable_return`,
  `window_closes_while_waiting_for_post_commit_lock`,
  `window_closes_after_postcheck_commit_before_return`, and
  `invalid_time_before_return_is_reconciliation_only`.
- Receiver and late receipts:
  `receiver_checks_exact_fresh_intent_and_rejects_tampering`,
  `receiver_rejects_revocation_and_wrong_evidence`,
  `receiver_at_exact_close_reconciles_without_delivery`,
  `receiver_clock_advance_during_proof_reads_is_reconciliation_only`,
  `receiver_rejects_ambiguous_intent`, and
  `reconciled_late_intent_cannot_be_carried_to_next_day`.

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

The in-progress schema v7 adds one durable source owner and monotonically
fenced attempt generation per ledger. Registration, scan, claim proof and
receipt verification reserve that same gate before adapter calls. A contender
does not issue a source page; pending retry blocks claim even after its deadline
until a complete eligible scan. Exact-attempt failures store their retry
deadline and candidate dirty marker transactionally; a completed scan clears
its own dirty marker and the shared retry state only within its watermark
transaction. Each adapter read acquires a durable owner-fenced admission latch.
An interrupted owner survives reopen with no automatic expiry. Fixture-only
`recover_source` uses a separate injected verifier and currently releases only
an exact attempt with zero admitted reads, or an independently verified
quiescent attempt with a complete ordered account of every admitted read.
Already recorded results must match; attributable retryable outcomes preserve
the maximum deadline and one budget count per attempt. Identical recovery proof
replays are idempotent; conflicting proof creates a durable uncertainty hold.
Abandoned scans never advance the candidate watermark.
Unknown/conflicting outcome remains a hold;
a conflicting later failure conservatively extends the persisted deadline.
The recovery verifier is an injected, untrusted-until-independently-verified
boundary, not live operational authentication.

Source-derived business mutations use the same in-transaction owner,
generation, issuer and completed-journal guard. The mutation, operation-specific
result and owner release commit together. A stale continuation holds without
writing, including for receiver-denial cleanup. Registration first commits
non-eligible `PENDING` bindings under a locked trusted-clock sample, then under
the same owner commits the complete `READY` set using an immutable trusted
`ready_after` sampled after the first COMMIT. An approval must be strictly later
than `ready_after`; caller timestamps cannot backdate this threshold. An
interrupted pending set cannot be enrolled again in its epoch: independently
verified exact-attempt quiescence and complete I/O/pending identity may retire
it only to a non-eligible tombstone. Exact READY replay verifies the original
atomic terminal result and preserves the stored times. These fixtures do not
prove physical external Jira ordering, real process quiescence, or trusted
clock custody; operational activation remains separately blocked.

`claim` requires a complete candidate-specific scan at a fresh common cut,
fresh independent adapter observations for every ticket and exact configured
Roy account/status IDs, a post-binding, post-cutoff latest matching event,
affirmative adapter verification linking that exact event and epoch to the
manifest and Pam digest, and unchanged evidence, manifest, main and source ref.
The ledger's monotonic revision fences bindings and completed scans (including
same-bound rescans and shared-ticket history) against concurrent claim commits.
It reserves one UTC window
and one candidate in a transaction, incrementing a durable fence. No outside
window catch-up or duplicate candidate/window claim is allowed. The producer
returns only a stable opaque audit ID, never a manifest, event payload, or
delivery authorization. The offline fixture receiver resolves that ID against
the ledger, independently checks exact candidate, fence, current proofs and
time, then records at most one fixture acceptance. It has **no delivery side
effect**. Any interruption or rejected proof requires reconciliation.
`mark_ambiguous` records an ambiguous state; `record_receipt` accepts only a
receipt verified by the trusted reconciliation adapter and records it durably.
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
