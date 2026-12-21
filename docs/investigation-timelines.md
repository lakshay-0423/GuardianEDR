# Investigation timelines

The dashboard links to endpoint timelines from the endpoint inventory and endpoint details. The Investigation cases page lists owned cases and opens each case timeline. Cases show the findings linked at the selected case revision, the Events that support those findings, and the case activity recorded through that revision. Unlink activity remains visible after a finding leaves the active set. Unrelated endpoint history stays outside the case.

## API and pagination

Use `GET /api/endpoints/:id/timeline` or `GET /api/cases/:id/timeline` with an authenticated dashboard session. Every page rechecks ownership in PostgreSQL. Foreign, ownerless, and unknown resources return the same 404. Responses use the dashboard's no-store policy.

| Parameter | Behavior |
| --- | --- |
| `from`, `to` | ISO 8601 timestamps with a timezone. The start is inclusive and the end is exclusive. The default covers the 24 hours ending at server time. A supplied end with no start uses the preceding 24 hours. The largest permitted interval is 30 days. |
| `type` | One of `EVENT`, `DETECTION`, `ALERT`, `CORRELATION_FINDING`, or `CASE_ACTIVITY`. The last two are case-only. |
| `category` | One of `PROCESS`, `FILE`, `NETWORK`, or `WINDOWS_SECURITY`. A Correlation Finding matches either source category. Case activity has no category. |
| `limit` | 1–50 entries, default 25. |
| `cursor` | Opaque keyset cursor from this API. Keep the original filters when following it. Start without a cursor after changing filters or refreshing. |

Successful responses contain `endpointId`, `title`, the effective UTC `range`, typed `entries`, a replay cursor for the current page, and a nullable `nextCursor`. Entries contain a stable typed ID, endpoint and source references, the primary timestamp and type, category, summary, selected provenance fields, related record references, and an optional late-arrival assessment. The APIs omit raw Event payloads and unrestricted evidence.

Entries sort by primary timestamp descending, then by a fixed entry-type rank and source UUID. The tie-breaker gives browser pagination a stable display order. Case activity also exposes its revision. A cursor preserves the original range and a server-time watermark, plus the case revision for case pages. The cursor does not hold open a database snapshot across requests. For example, a record whose server timestamp predates the watermark can become visible after the first request if its transaction commits later. Refresh starts a new window.

## Timestamp and evidence semantics

| Entry | Primary timestamp | Additional context |
| --- | --- | --- |
| Event | Reported occurrence time | Server ingestion time and producer identity when recorded. Agent observation time is currently available only for Windows Security observations with a valid recorded value. |
| Detection | Persisted evaluation time | Immutable rule version, policy revision, and source Event. |
| Alert | Record creation time | Source Event and Detection references where available. Legacy Alerts retain their title and severity even when provenance is absent. |
| Correlation Finding | Persisted evaluation time | Rule version, relationship type, and separate source Event identities. The relationship is assessed and can be uncertain. |
| Case activity | Server-recorded action time | Actor, revision, status change, and associated finding where applicable. |

The API marks a normalized Event as late when stored ingestion time is at least five minutes after its reported occurrence. Legacy or negative intervals are classified as unknown. Producer clocks and collector delays affect this interpretation. The timeline cannot establish causal order or recover an observation that a collector missed.

A case represents each supporting Event UUID once and lists every case-linked finding that references it. Separate Windows Security and PROCESS observations retain their original IDs. Endpoint entries provide forward references from Alerts and Detections. The endpoint timeline does not enumerate all reverse associations for each Event. Correlation Findings provide links to existing authorized source Event views. Case activity identifies the recorded action and linked record, when available.

## Query and refresh bounds

The database applies owner, endpoint, time, category, entry type, and cursor predicates before returning a globally merged page. Each source branch returns at most the requested page size plus one, and a single join stage groups case evidence. Time and UUID indexes support endpoint Event and Alert queries and timed case activity; Detection reuses its existing index. Case evidence follows the selected case's bounded active membership. The schema migration only adds indexes, which add database storage and write costs.

Owner-scoped WebSocket hints contain only the existing message type, endpoint ID, and hint timestamp. A burst collapses into a single refresh indicator. Applying the refresh starts a fresh first page; incoming hints leave the active page and scroll position intact. A reconnect also offers refresh. Dashboard session changes abort stale timeline requests and discard the previous view. Case hints are endpoint scoped, so a change to another owned case on that endpoint can prompt reconciliation.

## Verification

Run `node scripts/verify.cjs investigation:cases` for disposable PostgreSQL timeline queries, migrations, and EXPLAIN ANALYZE fixtures. Run `node scripts/verify.cjs browser` for the Chromium workflow and `node scripts/verify.cjs all` for full regression coverage. The query plans are observations from disposable data, including a 10,000-Event endpoint and a case with three linked findings. Production cache, payload sizes, traffic, and cardinalities vary.
