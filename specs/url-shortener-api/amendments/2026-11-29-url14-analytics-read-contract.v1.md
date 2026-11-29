# URL-14 owner analytics read contract — v1

**Status:** Additive architecture/readiness handoff, 2026-11-29.  
**Baseline:** `74e62b48d136bde84cfbd570a4cf115759524ed5` ([merged PR #42](https://github.com/roy-melamed/url-shortener-api/pull/42)). Approved PRD FR-5 and FR-7; requirements AC-FR-5.1, AC-09 and NFR-4; design §§4.3, 5.1–5.2, 6.1 and 13-c3; AD-2/9/10 and D-14; [URL-14](https://melamed.atlassian.net/browse/URL-14).

The pinned main has aggregate tables and the local write/maintenance slice, but no analytics GET handler or published analytics response schema in the repository. The approved contract fixes the endpoint, ownership, aggregate meaning, date-span ceiling and unknown-country mapping. The details below fill unpublished wire and boundary choices; they do not amend the approved requirements or change any existing endpoint. [URL-23](https://melamed.atlassian.net/browse/URL-23) can snapshot this schema once implemented. If a previously published incompatible analytics contract is discovered, preserve it and route the compatibility decision to Michael before shipping.

## HTTP and response

`GET /v1/links/{id}/analytics` returns `200 application/json` for the owner, with `Cache-Control: no-store`:

```json
{
  "totalClicks": "9007199254740993",
  "referrerBreakdown": [
    { "referrerHost": "example.invalid", "count": "9007199254740993" }
  ],
  "countryBreakdown": [
    { "country": "US", "label": "US", "count": "9007199254740992" },
    { "country": null, "label": "unknown", "count": "1" }
  ]
}
```

- Every count is a nonnegative base-10 **JSON string** (`^(0|[1-9][0-9]*)$`). This preserves PostgreSQL `BIGINT` beyond JS safe integer precision without caps, rounding, or number/string switching. Project `click_count`, aggregate counts, and PostgreSQL `SUM(bigint)` as text before crossing the driver or being placed inside JSON. Do not narrow a `SUM` to `bigint` or convert via `Number`. A zero-click link returns `"0"` and two empty arrays.
- `totalClicks` always comes from `links.click_count` and means all-time, even when filtering. With no range, read both permanent rollup tables. With a range, sum each dimension separately from its daily bucket table over the selected UTC days. No fallback to all-time for empty or purged days and no implied completeness for historical windows. An empty range result has empty breakdowns, not a reset total.
- Return canonical stored host only or `(direct)`, without re-normalization. Sort referrers by host and known countries by code in deterministic ASCII order; unknown is last. Known `label` is the country code, not a locale-dependent name. Map internal `ZZ` to `{ "country": null, "label": "unknown", "count": "…" }` in both modes. Never expose `ZZ`, visitor IPs, URLs or query strings, raw click data, or dedup IDs through this endpoint.

## UTC range, authorization, and read consistency

- Omit both `from` and `to` for all-time breakdowns, or provide each once as a strict Gregorian `YYYY-MM-DD` date (years `0001`–`9999`). They denote UTC-midnight boundaries: `from` inclusive, `to` exclusive, with **1–30 UTC days** between them. For example, `2026-01-01` to `2026-01-31` selects January 1–30. Use calendar-day arithmetic and bound `DATE` parameters, independent of server timezone or DST. Reject missing partners, duplicates, unknown keys, invalid dates, timestamps/offsets, equal or reversed endpoints, and spans over 30 days with the existing `400 VALIDATION_ERROR` envelope. Do not clamp or silently reinterpret inputs.
- Use the existing trusted Bearer JWT/API-key verifier and authenticated request limiter. Use `principal.userId` for ownership and `principal.subject` only for limiting. Match link/QR conventions: `401 UNAUTHENTICATED` for missing/invalid credentials, `400 VALIDATION_ERROR` for an invalid UUID or query after auth/limiting, `403 FORBIDDEN` for an existing non-owned link, `404 NOT_FOUND` for an absent/deleted link, existing quota `429`/retry guidance, and sanitized `503 INTERNAL` on store unavailability. No analytics data on error. Disabled or expired links remain readable by their owner; redirect eligibility is not analytics ownership.
- Use one parameterized read on the existing PostgreSQL pool. Derive an owner-scoped link relation (`id` and `user_id`) and anchor both independent breakdowns and total to it, in one statement snapshot; do not join referrer and country rows to each other. On an owner miss, use only an existence boolean to distinguish `403` from `404`. No mutations, new migrations, cache, or resource dependencies. Keep canonical logging and omit bound input, payloads, and storage details.

## Verification handoff

Use Fastify injection with the existing guarded, migrated disposable PostgreSQL fixture (`TEST_ACCOUNT_DATABASE_URL` on dedicated loopback/CI); use fixed UTC dates, synthetic hosts, seeded aggregates and fixture credentials. Verify the actual route and SQL, not just mocks:

1. Owner JWT and API key get the same result; non-owner credentials get `403` and no aggregates. Check anonymous/invalid/revoked credentials, invalid UUID, missing and deleted links, disabled/expired owner reads, and a separate link with distinct control data. Verify applicable limiter response and canonical error envelope.
2. Seed permanent totals and daily buckets with before/start/last-included/end dates. Compare all-time and filtered arrays, stable ordering, exact interval inclusion, `ZZ` mapping in both modes, no fallback when daily data is absent, and an unchanged all-time total. Verify empty and zero-click results.
3. Assert quoted exact decimal strings above `2^53−1` for `totalClicks`, a permanent breakdown count, and a filtered sum from multiple rows. Exercise valid leap day, one-day and 30-day spans, a 31-day rejection, bad calendar dates, partial/duplicate/unknown query keys and other invalid interval cases. Verify a range crossing a DST change gives the same result under a non-UTC DB session timezone. Inspect responses/logs for absent private fields.

**Readiness:** No known blocker for this read-only slice. Later technical review and Pam’s exact-merged-SHA checks are separate; no implementation, tests, or QA were performed for this handoff. Redis producer/consumer, worker/runtime operations, joint counting, export, provisioning and deployment remain outside this handoff. The approved no-new-resources boundary is unchanged.
