# Alert lifecycle

Prompt 46 reuses the existing Alert status enum. ACKNOWLEDGED records that the owner has seen the Alert. RESOLVED closes the lifecycle until an explicit reopen. DISMISSED is terminal. Analyst disposition, notes, assignment and activity-history reads are separate work.

| Current status | Permitted next statuses |
|---|---|
| OPEN | ACKNOWLEDGED, RESOLVED, DISMISSED |
| ACKNOWLEDGED | RESOLVED, DISMISSED |
| RESOLVED | OPEN |
| DISMISSED | None |

All other transitions, including a new request for the current state, return HTTP 409. Existing Alerts keep their status, severity, source, Detection, and timestamp data on migration. Existing status timestamps are unavailable until the first recorded transition. A transition to RESOLVED sets resolvedAt from PostgreSQL time. Reopening clears resolvedAt, and the prior resolution remains in immutable transition history.

## API

`PATCH /api/alerts/:id/status` requires an active dashboard session and an owned Alert. The strict JSON object has `status`, integer `expectedRevision`, UUID `requestId`, and optional `reason` containing at most 500 characters. Reasons are trimmed and empty or control-bearing values are rejected. The authenticated owner is the actor. Unknown, foreign and ownerless Alert identities all return HTTP 404. Agent credentials return HTTP 401 and invalid request shape returns HTTP 400.

`GET /api/alerts/:id` exposes statusRevision, statusChangedAt and allowedTransitions. A successful PATCH returns `data.alert` with id, current status, statusRevision, statusChangedAt, resolvedAt and allowedTransitions, and `data.replayed` indicates an identical retry. Responses use no-store. A replay after a later transition returns the current authoritative state. Reusing the ID for different normalized content or presenting a stale revision for a new action returns HTTP 409. Transport failures can be retried with the same request ID.

## Consistency and audit

The PostgreSQL transaction locks the owned Alert and its endpoint ownership, compares revisions, sets lifecycle fields, and appends a transition with the prior and new status, owner, actor, server time, revision, request ID and optional reason. A failed history write rolls back the status update. PostgreSQL rejects ordinary UPDATE or DELETE of transition records. Reference constraints preserve the audit record when a future deletion operation is considered. Application history has one record per Alert revision and one per Alert request ID. Existing Detection, Event, rule provenance, severity and evidence are outside this update.

After commit the server sends a best-effort `alert.status_changed` hint through the existing owner-checked WebSocket queue. The hint contains the endpoint, type and server send time. Browser views refresh the authoritative record. The detail page disables submission while pending, asks for confirmation before permanent dismissal, and refreshes the status on conflicts. Reasons are visible to the owner in [Alert activity](alert-activity-history.md).

Run `node scripts/verify.cjs all`, `node scripts/verify.cjs detection:scheduling`, `node scripts/verify.cjs telemetry:contracts`, and `node scripts/verify.cjs browser` against restricted disposable PostgreSQL fixtures and real Chromium. The REST authorization suite exercises all sixteen status pairs, replay, concurrency, rollback, ownership and legacy handling. Chromium exercises live notification, a real conflicting transition, reload, replay of generated Alert materialization, and account isolation.
