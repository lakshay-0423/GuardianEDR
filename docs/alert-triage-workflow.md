# Alert triage workflow

Alert details let the endpoint owner append investigation notes and record a triage disposition. Both are analyst work. Rule matches never set a disposition, and triage never changes lifecycle status, severity, confidence, rule provenance, or source evidence.

| Disposition | Meaning |
|---|---|
| UNREVIEWED | No current analyst assessment. This is also the default for historical Alerts. |
| SUSPICIOUS | The analyst sees grounds for additional investigation. |
| BENIGN_EXPECTED_ACTIVITY | The observation is consistent with expected activity. |
| FALSE_POSITIVE | The rule matched, and the analyst assessed the finding as a false positive. |
| CONFIRMED_THREAT | The analyst concluded that the finding represents a threat. |
| INCONCLUSIVE | The available evidence was insufficient to classify the finding. |

Every actual disposition change, including returning to UNREVIEWED, requires a trimmed explanation of 1–500 characters. Same-value submissions with new request IDs return a conflict. Notes accept up to 2,000 input characters and store trimmed, non-empty text. Line breaks are allowed. Corrections are new notes. The dashboard displays note text and explanations as plain text and provides no attachment or automatic link handling. Keep credentials, secrets, and raw telemetry out of both fields.

## API

| Request | Contract |
|---|---|
| `GET /api/alerts/:id/notes` | Optional `limit` from 1–50 (default 20) and exclusive `before` cursor. Returns newest-first `entries` and `nextBefore`. |
| `POST /api/alerts/:id/notes` | Strict JSON with UUID `requestId` and `text`. Returns 201 for creation or 200 for an identical replay. |
| `PATCH /api/alerts/:id/disposition` | Strict JSON with UUID `requestId`, `expectedRevision`, `disposition`, and `reason`. Returns the current disposition and revision. An identical replay returns the latest authorized state. |

Alert detail includes the current disposition, its revision, and the server timestamp of the last change. The initial revision is zero. An active dashboard session and endpoint ownership are required. Mutation ownership and authorship come from that session. Unknown, foreign, and ownerless Alerts return HTTP 404. Invalid input returns 400. A stale revision or different content under the same request identity returns 409. Create-note and disposition operations can use the same UUID because their identities are scoped to the operation type.

## Audit and synchronization

`AlertNote` stores text, Alert, author, owner, request identity, per-Alert position, and database-generated time. Notes have database update, delete and truncate protection. The existing activity stream holds `NOTE_ADDED` with the note ID and `DISPOSITION_CHANGED` with the previous and new assessments and the reason. Note text is stored once. The current disposition is projected from the latest owned disposition entry.

The transaction locks the owned Alert and its endpoint before checking replay or revision. A failed activity insert rolls back note creation. The disposition activity is the authoritative write. The migration preserves historical activity IDs and timestamps and adds independent per-Alert activity ordering. Lifecycle revisions and disposition revisions advance independently. Detection replay leaves analyst state intact.

After commit, the existing owner-scoped WebSocket queue can send an `alert.triage_changed` hint with type, endpoint ID and server send time. It carries no note text, explanation, assessment, or Alert ID. Receivers use authenticated REST to reconcile.

Retention and privileged administrator limitations follow [Alert activity history](alert-activity-history.md). No Alert-specific request throttle is configured. Pagination and input validation bound individual requests.

Verification uses `node scripts/verify.cjs all`, `node scripts/verify.cjs browser`, `node scripts/verify.cjs detection:scheduling`, and `node scripts/verify.cjs telemetry:contracts` with disposable PostgreSQL and Chromium.
