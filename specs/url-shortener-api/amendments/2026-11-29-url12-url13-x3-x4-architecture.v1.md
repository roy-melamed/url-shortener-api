# URL-12 / URL-13 architecture handoff — X-3 / X-4 v1

**Date:** 2026-11-29 · **Version:** 1 · **Scope:** additive design and readiness only

**Authority:** approved PRD §6 FR-3/4/5 and AC-05–08; `requirements.md`
AC-FR-3.1–3.3, AC-FR-4.1–4.4, AC-FR-5.3 and AC-NFR-6;
`design.md` AD-1/2/5/6/16/17 and §§3.2, 4.2, 5.2, 13.3 and 14;
[Jim’s PO decision v1](2026-11-29-url12-url13-x3-x4-decision.v1.md), SHA-256
`4deb54432a6ae6f7b426fc14a5bc93b8b51a6270044988bd9e3a5accc5837a07`.
This supersedes only conflicting delete-only, disable/expiry and cache guidance for
these two tickets. The 2026-11-15 PO amendment's Oracle reuse/no-new-resources
constraint remains active. No other ticket scope, approval, or history changes.

**Verified baseline:** remote main `af673e51c88d58a6728a24b5b66b59712a1ef67a`.
[URL-11](https://melamed.atlassian.net/browse/URL-11) is Approved;
[Pam’s full post-merge PASS](https://github.com/roy-melamed/url-shortener-api/pull/31#issuecomment-7077988403)
tested its merge `fd6e85d458190a9916e385d72983dd0f89dcc974`, an ancestor of that
baseline. The obsolete URL-11 readiness sentence does not reopen it. URL-12/13
are To Do, Agents assignee, Developer Agent Owner. Their Jira bodies still carry
predecision warnings; URL-13 also names legacy SQS. Michael should reconcile
active text/dependency milestones and assign ready work before Ryan starts.

## 1. URL-12 — link management and durable state

- Keep owner-only `GET /v1/links`, `GET /v1/links/{id}`,
  `PATCH /v1/links/{id}` (only validated `destinationUrl`), and irreversible
  `DELETE /v1/links/{id}` (`204` on success). List remains cursor-paginated
  (maximum 100, deterministic `(created_at, id)` order); scope every page to the
  caller even when reusing a cursor. No bulk API and no new expiry edits.
- Add `PUT /v1/links/{id}/disabled` with a strict body `{ "disabled": true }`
  or `{ "disabled": false }`; return `204` only after the desired state commits.
  Repeating the same desired state succeeds without another transition.
  Include a `disabled` boolean in owner list/get representations so owners can
  find and re-enable the existing link; do not change the URL-11 create contract.
- Reuse trusted JWT/API-key auth and the existing principal limiter. Use the
  authenticated **user ID** in parameterized owner predicates for reads and
  writes, not the rate-limit subject. Missing/invalid auth → `401`, existing
  non-owned ID → `403`, absent ID → `404`, invalid ID/body → `400`. A separate
  existence check after an owner-scoped miss may return only a boolean.
- URL-12 owns one additive migration: nullable `links.disabled_at` (NULL means
  enabled), plus internal `redirect_revision BIGINT NOT NULL DEFAULT 0`.
  The schema defaults preserve existing rows and creation. Serialize mutations
  at the row; atomically change the flag or destination, update `updated_at`
  and increment the revision on a real change. No clock-derived revision or
  JS number coercion. Unrelated analytics writes do not change it. Re-enable
  clears only the disable flag: it does not reset expiry, ownership or counts.
- Disable preserves the row, registered slug and analytics under existing
  retention rules; already-admitted genuine clicks may still aggregate.
  Hard delete removes the row (including `click_count`) and all five aggregate
  tables' rows for that link in the same transaction via existing FKs:
  `click_buckets_daily`, `referrer_buckets_daily`, `country_buckets_daily`,
  `referrer_totals`, `country_totals`. Other links are unchanged; permanent slug
  reservation is never released. This is a link-level test, not proof by
  account-cascade substitution or by a mock store.

## 2. URL-13 — public redirect and cache coherence

Use the same Fastify composition and existing PostgreSQL pool in the local and
Oracle runtime (direct private DB connection). Preserve static/reserved routes
and strict case-sensitive ASCII slug validation. For public GET/HEAD, an extant
expired link is `410 GONE` at `expiresAt` equality, including when disabled;
otherwise a disabled link is the same generic `404 NOT_FOUND` as absent/deleted.
This is a design choice, not a PO-approved status code. Non-active responses have
no `Location` or click emission. Active returns `302` and `Cache-Control:
no-store`; set `no-store` on public error responses as well. HEAD sends no body.

Keep a bounded, per-process Tier-1 LRU (positive 60 s, absent-key 30 s), but
**never use a positive entry as authority to redirect**:

1. For each potential positive response, use one indexed primary-DB
   `READ COMMITTED` statement by slug. Read ID, expiry, disable flag and
   revision from one snapshot; also fetch destination on a cache miss or ID/revision
   mismatch (conditional projection is sufficient). A same-ID/same-revision
   hit may reuse only its cached destination. If a delayed result conflicts with
   a newer locally observed revision or absence, discard it and re-read within
   the original deadline or fail closed; do not overwrite the newer entry.
   Do not use a replica, long-lived transaction snapshot, asynchronous
   invalidation or a stale fallback. Bound pool wait and query time; unavailable
   authority returns a sanitized `503`, never `302`.
2. Decide from that snapshot; recheck absolute expiry immediately before
   selecting the response even if a warm entry or delayed read says active.
   Confirm the write only after commit. Redirect decisions whose DB snapshots
   follow that commit see the new state, including across processes and rapid
   toggles; there is no post-confirmation cache grace. The authoritative read is
   the admission point for an overlapping request: a redirect admitted before
   the disable commit can finish in flight, but cannot authorize any subsequent
   request. This does not promise recall or order of delivery across connections.
3. If the authoritative row is missing, return `404` immediately. **The selected
   deletion window is zero**, within the PO's ≤60 s ceiling. Serving a cached
   positive on a missing row would let disable-then-delete resurrect a redirect
   on another process. Test a still-warm entry immediately after deletion,
   just before +60 s, and at/after +60 s: all must be `404`, not a simulated
   stale success. Keep the 60 s maximum lifetime on positive payload entries.
4. Only a successful authoritative no-row observation may seed a 30 s negative
   entry. Never negatively cache disabled, expired or unavailable state.
   Measure TTLs with monotonic elapsed time from before the DB read; do not
   refresh on hits or late completion. At equality re-read. A previously missed,
   then created, otherwise active slug may still yield `404` within that window
   but resolves at/after it. A re-enable cannot start a negative grace window.

**Tradeoff:** positive hits now cost one indexed read; the LRU avoids destination
refetch on same-revision hits and absorbs repeated misses. This is less DB-load
reduction than D-9's original unguarded LRU, but does not require shared cache,
CDN, fleet notifications, new resources or downtime for coherence. Record local
query counts and let URL-17 measure latency/pool pressure against its existing
budgets; do not claim capacity or silently relax disable on a performance miss.

URL-13 owns one privacy-safe click message on each successful redirect and a
bounded, non-blocking producer seam: ULID `eventId`, link ID, UTC day,
normalized referrer host only, country code or `ZZ`. Keep visitor IP transient,
never in messages, DB or logs; sanitize failures; no synchronous click DB
write. Use local injected GeoIP/messages for deterministic tests. Oracle
transport is approved **Redis Streams**, not historical SQS. No configured
Redis producer is evidenced in the baseline; verify existing authorized target,
adapter access and a safe fixture before enabling transport or claiming real
enqueue. A fake sink is test-only, not a production success fallback. URL-26
remains Relates: provider-backed country provisioning is separate.

## 3. Readiness and QA handoff

| Gate | Runnable work and required evidence | What remains open |
| --- | --- | --- |
| **URL-12 first** | After Michael reconciles active Jira text, Ryan can implement all management routes and the additive schema on refreshed main. On disposable PostgreSQL, migrate from the existing schema and exercise actual HTTP delete with rows in all five aggregate tables for the target and a control link; assert physical removal, untouched control data, permanent reservation and no mutation on non-owner/failed calls. Verify owned pagination/get/edit, JWT/API key, disable/enable/no-op/revision, expiry unchanged, deletion cannot be reversed, and untouched create/QR behavior. | Pam can record the management/cascade criteria on the exact URL-12 merge; full URL-12 PASS waits for merged real-route disable/re-enable integration (AC-X3-1). Do not block or defer the cascade check until URL-13 or URL-14. |
| **URL-13 next** | Pure handler/cache work may be prepared against the reviewed contract. Base the integrating PR on fresh main containing the verified URL-12 schema/routes. Run actual link creation and management with a disposable migrated DB, two independent app/cache instances, injected clocks and a captured sink. Verify warm disable/re-enable, fast toggles and a delayed old read across apps; edit and disable-then-delete; GET/HEAD, 302/no-store, absent/disabled 404, strict warm 410, timed create/delete bounds, reserved routing, bounded DB failure and privacy/message shape. | This integration on Pam's tested merged SHA closes URL-12's outward-behavior leg independently of URL-14. URL-13's producer evidence is not proof of aggregation or real transport. |
| **URL-14 joint evidence** | Preserve existing URL-13 → URL-14 link; use URL-13's merged, usable producer contract as the work-start milestone, not full URL-13 Jira acceptance. URL-14 owns consumer, dedup, rollups and safe handling of events for deleted links. Pam later tests the joint path on the exact merged main: one admitted redirect becomes one increment; duplicate delivery does not add a second; delayed click cannot recreate deleted analytics. | URL-13 cannot claim full AC-FR-4.4/Pam PASS until actual enqueue/consumer evidence in an authorized fixture satisfies the joint criterion. Pending fixture/access is BLOCKED, not passed or deferred. No reciprocal ticket-level Blocks edge. |

Preserve native URL-11 → URL-12/13, URL-12 → URL-17/23, URL-13 → URL-14/17,
and URL-26 Relates. The added sequencing is by a **merged deliverable**, not
whole-ticket approval: URL-12 schema/routes → URL-13 real redirect → URL-14
joint count. Michael coordinates ticket language and evidence; no Jira write
here. Ryan records actual local/disposable commands and exits, including
`npm run lint`, `npm run typecheck`, `npm run test:coverage`, `npm run build`
and the focused integration paths. Use existing guarded disposable PostgreSQL
fixtures/CI; missing or skipped required DB suites do not satisfy cascade or
real integration. Normal Dwight review, required CI, Michael verified merge and
Pam exact-merged-SHA QA still apply. No tests, PR review, release action or resource
provisioning were performed by this architecture handoff.
