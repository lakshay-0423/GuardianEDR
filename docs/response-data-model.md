# Response persistence foundation

The additive migration 20261222190000_response_foundation creates six tables, two enums, indexes, constraints and triggers. It adds no endpoint grants, configuration flags or historical commands. Existing endpoint ownership is referenced through the existing composite key. See the [request contract](response-command-contract.md) and [architecture](response-architecture.md).

| Table | Authority and identity |
|---|---|
| ResponseRequest | Immutable owner, actor, endpoint, request UUID, action, version, parameters, fingerprint and deadline. Sole lifecycle state and revision |
| ResponseAuthorization | One decision per internal request UUID, bound to its actor. Server authorization time and bounded deadline |
| ResponseCommand | Unique command UUID and unique authorization reference. Server issue time and expiration. Follow authorization to the frozen request for target, intent and current revision |
| ResponseExecutionAttempt | Distinct attempt UUID and server acknowledgment time. One acknowledged reservation per command in v1 |
| ResponseResult | Attempt reference, bounded outcome, verification flag and server receipt time. An unknown result may be followed by one verified resolution |
| ResponseActivity | Server-generated UUID, request reference, requesting actor scope, revision, state and database time |

Request.requestId is the external idempotency UUID. Child requestId columns reference ResponseRequest.id. Actor equals owner under the current single-owner model. Endpoint and owner must match an existing owned endpoint. Descendants inherit scope through restrictive foreign keys. They carry no independently selectable endpoint. The activity actor identifies the originating user even for system transitions. Device proof, independent approval and operator grants are future requirements.

PostgreSQL computes a SHA-256 fingerprint of a fixed JSON array containing owner, actor, endpoint, external UUID, action, version, parameters and epoch deadline. It is internal provenance. Future envelope signing requires its own reviewed wire format. Replay compares typed fields. A unique partial endpoint index serializes AVAILABLE through STARTED and UNKNOWN. Callers should predicate changes on the expected revision. The database requires exactly one increment and validates the predecessor and associated record.

Child insertion, state change and automatic history insertion share a transaction. Invalid transitions roll back all three. Only state and revision may change on the root. Triggers reject ordinary updates on descendants, direct activity inserts, deletion and truncation. Privileged database administration remains a trust boundary. Audit metadata contains typed references only. Retention must account for restrictive owner and endpoint references.

## Disposable verification

Run `node scripts/verify.cjs response:schema` using the restricted fixture control database. The investigation fixture deploys the pre-response schema, creates two owners, owned and ownerless endpoints, telemetry, Detection, Alerts, a linked case and activity, then compares ordered rows after upgrade. The regular `all` path deploys the full migration chain to a fresh fixture. Both exercise the response assertions. The fixture simulates database records only.
