# URL-12/URL-13 Product Decision: Disable and Cache Windows v1

**Decision date:** 2026-11-29  
**Status:** Product Owner decision recorded as an additive requirements
amendment. The approved PRD, requirements, design, and historical artifacts
remain unchanged.
**Affected work:** [URL-12](https://melamed.atlassian.net/browse/URL-12) and
[URL-13](https://melamed.atlassian.net/browse/URL-13).

## Product decisions

1. Link owners may permanently delete their links and may reversibly disable
   and re-enable them. Both operations are owner-authorized link management
   (PRD FR-3.1); delete also removes associated analytics (FR-5.3).
2. The bounded cache windows are accepted: after permanent deletion, a
   previously cached active link may continue redirecting for at most 60
   seconds; a newly created slug that was previously negatively cached may
   continue returning 404 for at most 30 seconds. These windows settle the
   corresponding X-4 create/delete immediacy questions. They do not authorize
   shared-cache invalidation or change the specified Tier-1 cache design.
3. Expiration behavior is unchanged: expiration is not extended by a cache
   entry; an expired link must return `410 Gone`, including on a warm-cache
   hit, as specified by PRD FR-4.2 and the existing design.

## Testable requirements

- **AC-X3-1 — Owner operations:** When an authenticated owner disables an
  active link, it becomes disabled and no longer behaves as active after the
  operation is applied. The owner can re-enable that same link without
  recreating it. Permanent deletion is a distinct, irreversible operation and
  removes the link and its associated analytics.
- **AC-X3-2 — Authorization:** When a non-owner attempts to disable, re-enable,
  delete, or otherwise mutate a link, the API rejects the request with the
  existing non-owner authorization behavior (`403 FORBIDDEN`) and makes no
  state or analytics change. Unauthenticated requests use the existing
  authentication behavior (`401`).
- **AC-X4-1 — Delete cache bound:** Following permanent deletion, a previously
  cached active redirect may continue for no more than 60 seconds; after that
  bound, the deleted link returns the existing unknown/deleted `404` JSON
  response. Verify both just-before/at-or-after the bound using controlled
  time/cache tests.
- **AC-X4-2 — Negative-cache creation bound:** Following creation of a slug
  that was negatively cached while absent, the cached `404` may persist for no
  more than 30 seconds; after that bound, the created link resolves as active.
  Verify immediately before and at/after the bound using controlled
  time/cache tests.
- **AC-EXPIRY — Expiry precedence:** Expiration remains independent of these
  create/delete windows. A cached entry must not extend `expiresAt`; a warm
  cached expired link returns `410 Gone` immediately.

## Settled scope versus design details

The decisions above settle product scope: permanent delete and reversible
disable/re-enable are both supported; the deletion and previously-missed-slug
cache windows are accepted; expiry remains strict. They do not select endpoint
shape, persistence representation, cache-key/invalidation mechanics, or
disabled-link response status.

## Explicitly unresolved for architecture review

The Product Owner specified no cache exception for disable/re-enable. Do not
infer that the 60-second deletion window or 30-second new-slug negative-cache
window applies to disabling, re-enabling, or repeated toggles. Dwight should
recommend and document behavior for cached entries across those transitions,
including whether state changes are immediate or bounded and how rapid
disable/re-enable sequences are made coherent.

The response for a disabled link is also unspecified. Existing PRD statuses
define active redirect (`301/302`), expired (`410`), and unknown/deleted
(`404`), but not disabled. Dwight should evaluate a disabled response that
does not redirect and is consistent with the existing API contract; a `404`
JSON response (unavailable like unknown/deleted, distinct from expired `410`)
is a candidate, not a Product Owner decision. Do not claim a status code is
approved until resolved through design or a further Product Owner decision.

## Evidence reviewed

- Approved immutable [`PRD.md`](../../PRD.md), FR-3.1–3.2, FR-4.1–4.3, FR-5.3.
- Current [`requirements.md`](../requirements.md), FR-3/FR-4/FR-5 and §8.5
  X-3/E1.
- Current [`design.md`](../design.md), especially §3.2, §3.3, §5.3, §10.4,
  and §13.3.
- Current Jira descriptions/dependencies for URL-12 and URL-13.
- URL-11 latest Pam acceptance comment: PASS for exact current-main SHA
  `fd6e85d458190a9916e385d72983dd0f89dcc974`; QA evidence:
  https://github.com/roy-melamed/url-shortener-api/pull/31#issuecomment-7077988403.
  This supersedes the obsolete URL-11 description's prior readiness statement
  for the accepted scope; CAPTCHA remains deferred/unexecuted as recorded.

This artifact records requirements only. It does not update Jira, authorize
implementation, or claim that URL-12/URL-13 implementation or testing has
passed.

