# Detection alert generation

Prompt 39 adds automatic alerts using the existing Alert table. A matched rule creates an alert only when its membership in the job's sealed policy explicitly enables `createAlert`. The additive migration defaults existing and new memberships to false. Detection-only rules and prior detections remain unchanged at rollout. Test policies exist only in disposable fixtures.

## Identity and transaction

The leased worker writes matched Detections, opt-in Alerts, and job completion in one PostgreSQL transaction. Failed materialization rolls back both new results and completion. The existing bounded retry and lease recovery handle failures. A successful commit leaves the result visible even if the worker exits before publication. There is no separate alert backlog or automatic historical backfill.

The unique `Alert.detectionId` handles replay. Existing rows are left untouched on duplicate attempts, preserving status and timestamps. Source Event, endpoint, Detection, and rule revision relationships preserve provenance. Alerts start OPEN and snapshot the rule title, description, and effective severity. Evidence remains on the linked Detection, with Event metadata supplying the producer ID, source, and occurrence time. Separate observations and rules retain separate alerts, including PROCESS and WINDOWS_SECURITY observations of related activity. Incident grouping is a later phase.

Each inserted alert can emit the existing owner-scoped `alert.created` refresh hint after commit. The notification carries no evidence. Publication uses the existing in-memory queue and session rechecks. REST is authoritative after missed hints.

## Read API and dashboard

- `GET /api/alerts` accepts optional `endpointId`, `severity`, `status`, `page` and `limit`. Query keys and values are validated. Defaults are page 1 and limit 25. Limits are at most 100 per page, with page numbers bounded to 1,000. Counts and rows share the same owner predicate and snapshot.
- `GET /api/alerts/:id` returns an owned alert with selected Event metadata and linked Detection evidence and rule version. Foreign, ownerless, and unknown IDs return the same 404. Legacy alerts may have no source or Detection. Raw Event payloads are outside this projection.
- The authenticated Alerts page provides a list, pagination, manual and realtime refresh, and basic details. The session-keyed view discards the previous owner's state on account switching. Prompt 42 owns the broader investigation interface.

## Verification

`node scripts/verify.cjs browser` checks four-family synthetic authenticated ingestion, forced rollback, lost acknowledgment and replay, idempotent materialization, owner-only access, pagination, and live Chromium refresh. `node scripts/verify.cjs detection:scheduling` covers process restart after commit, nonmatching work and distinct alerts. `node scripts/verify.cjs all` and `node scripts/verify.cjs telemetry:contracts` cover the existing backend, frontend and telemetry regressions.

Two development runs finalized four jobs and inserted four Alerts in 89–199 ms, including competing finalization calls. Each prevented three later duplicate insert attempts, sampled four database connections, left zero pending jobs, and delivered four hints to the owner and zero to the foreign session. This small synthetic fixture does not establish production capacity.
