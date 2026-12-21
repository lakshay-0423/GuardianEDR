# Investigation case API

All routes require an authenticated dashboard session. Successful payloads use the existing `{ success, data }` envelope. Authenticated reads use `Cache-Control: no-store`. Unknown, foreign, and inaccessible case or finding IDs return 404. Agent credentials cannot use these routes.

| Method | Path | Inputs |
| --- | --- | --- |
| GET | `/api/cases` | Optional `status`, `endpointId`, `page`, and `limit`. |
| POST | `/api/cases` | `requestId`, `endpointId`, `title`, optional `description`, and optional `findings`. |
| GET | `/api/cases/:id` | Case summary and current revision. |
| PATCH | `/api/cases/:id/status` | `requestId`, `expectedRevision`, and `status`. |
| GET | `/api/cases/:id/findings` | Active associations with optional `kind`, `page`, and `limit`. |
| POST | `/api/cases/:id/findings` | `requestId`, `expectedRevision`, `kind`, and `findingId`. |
| DELETE | `/api/cases/:id/findings/:associationId` | JSON body with `requestId` and `expectedRevision`. |
| GET | `/api/cases/:id/activity` | Optional `type`, `limit`, and exclusive `before` revision. |

Finding references contain a UUID `findingId` and a `kind` of `ALERT`, `DETECTION`, or `CORRELATION_FINDING`. Case creation accepts up to 20 distinct references. A case can hold up to 100 active associations. Titles and descriptions are bounded at 160 and 2,000 characters. Page size defaults to 20 and is capped at 50. Offset pages are capped at 100. Activity uses descending revision order to support stable traversal while new activity is appended.

Use a fresh request UUID for each intended operation and retain it when retrying the same operation after an uncertain response. Create replay ignores the order of the supplied initial references. Successful operation replays return the current case and do not write duplicate history. A matching active link returns its existing association without changing the case. A stale revision, incompatible reuse of a recorded request ID, or invalid lifecycle transition returns 409. For a revision conflict, reload the case before attempting a new operation.

Use `node scripts/verify.cjs investigation:cases` with a disposable PostgreSQL fixture to verify the schema, API, and audit behavior. See [the model and lifecycle](investigation-case-model.md).
