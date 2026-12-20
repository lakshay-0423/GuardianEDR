# Alert activity history

The Alert detail Activity section shows recorded actions newest first. It displays the actor, UTC server timestamp, status values and any transition reason as text. A coverage notice appears when no creation activity is recorded. The history is available only to the current endpoint owner, and each entry also has to match that owner.

| Type | Actor | Recorded values |
|---|---|---|
| `ALERT_CREATED` | `SYSTEM`, no user ID | Initial status, server time and Alert ID as operation identity. Sequence zero. |
| `STATUS_CHANGED` | `USER`, the authenticated owner's UUID | Previous and new status, server time, request ID, positive lifecycle revision and optional trimmed reason of up to 500 characters. |

Reopening is a status change from `RESOLVED` to `OPEN`. The existing `AlertStatusTransition` table is the single activity stream. Its typed columns and CHECK constraints define supported shapes. The original migration labels historical rows `STATUS_CHANGED` and `USER` while preserving their UUIDs, actors, reasons, revisions and timestamps. It never backfills historical creation activities. Ownerless Alert creation has no attributed activity. The activity sequence is independent of lifecycle and disposition revisions.

PostgreSQL records owned creation inside the Alert INSERT transaction. Insertion failure rolls back the Alert and, for automatic materialization, the surrounding Detection result transaction. An INSERT skipped by Detection replay creates no audit row. Status updates append within their existing transaction, and same-request replay never appends. Operation IDs are scoped by Alert and type. Status reasons are owner-visible audit content and should contain no credentials, secrets, or raw telemetry. The API accepts no arbitrary activity metadata.

## Read API

`GET /api/alerts/:id/activity` requires an active dashboard session. Unknown, foreign and ownerless Alerts return HTTP 404. Agent credentials cannot read activity. Responses are marked no-store.

Optional query parameters are `type` (one of the four supported types), `limit` (1–50, default 20), and `before` (the exclusive activity sequence cursor from a prior response). A response returns `entries`, `total` (all owner-visible entries matching the type filter), `nextBefore` (null at the end), and `creationRecorded` (independent of filter). Activity sequences are unique per Alert. Newly appended entries do not shift older cursor pages. The dashboard refreshes after lifecycle and triage updates.

## Immutability and retention

Application endpoints expose no update or deletion operation for activity. PostgreSQL triggers reject ordinary update, delete, and truncate operations. Reference restrictions protect activity against cascading Alert and User deletion. Database administrators with sufficient privileges can change triggers, restore snapshots or rewrite storage. This is not cryptographic tamper-proof logging or external audit retention.

Retention, erasure, exports and future deletion workflows need an explicit privileged policy. Prompt 48 adds `NOTE_ADDED` and `DISPOSITION_CHANGED` using the independent activity sequence. See [Alert triage workflow](alert-triage-workflow.md) for their typed fields and writers.

Verification uses `node scripts/verify.cjs all`, `node scripts/verify.cjs detection:scheduling`, `node scripts/verify.cjs browser`, and `node scripts/verify.cjs telemetry:contracts` with disposable PostgreSQL and actual Chromium.
