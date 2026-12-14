# Endpoint heartbeat reliability

The Windows worker sends heartbeats over HTTPS with its current R5 agent access token. The backend authorizes the endpoint and its credential session before applying a heartbeat. The dashboard reads the resulting state through owner-scoped REST endpoints. Owner-scoped WebSocket messages tell the dashboard when to refresh.

## Request and response

Send `POST /api/agent/heartbeat/stream` with an empty JSON object after the agent starts. The response is HTTP 201 with `data.streamId`, a server-issued UUID bound to the authenticated endpoint and credential session. Opening a stream does not update endpoint liveness or publish a notification.

Send `POST /api/agent/heartbeat` with an `Authorization: Bearer <agent-access-token>` header and a JSON object.

| Field | Contract |
|---|---|
| `streamId`, `sequence` | Supply both or omit both. Use the server-issued UUID and an integer from 1 to 2,147,483,647. |
| `cpuUsage`, `memoryUsage` | Optional finite numeric percentages from 0 to 100, or null. Missing and null values both clear an unavailable metric when the sample is accepted. Zero is a valid measurement. |
| `timestamp` | Optional agent measurement time in ISO 8601 with a UTC offset or `Z`, up to 40 characters. The server validates the syntax and discards the value after validation. |

The strict contract rejects extra fields, including any attempt to set identity, ownership, connectivity, or containment. Credentials determine endpoint identity. The existing agent HTTPS policy and explicit loopback development exception apply. A heartbeat returns HTTP 200 with `data.endpoint` and `data.streamCurrent`. The endpoint contains the agent and endpoint IDs, `connectivity`, `containment`, trusted `lastSeenAt`, metrics, and the legacy `status` projection. An authorized heartbeat with a superseded stream, duplicate sequence, or no ordering pair still refreshes liveness. Only the current stream can change metric values. The agent can use `streamCurrent` to reopen a superseded stream.

PostgreSQL samples `clock_timestamp()` under the authorized endpoint lock. This is the time the server accepts the request for update. It can follow HTTP arrival if the request waits for the lock. The database persists the later of that time and the previous `heartbeatReceivedAt`. Database timestamps are stored as timestamp with time zone and serialized as UTC. Agent clock skew does not affect server liveness or imply the agent clock is accurate.

## Metric ordering

Each worker increments its sequence for every newly collected sample it attempts to send. PostgreSQL accepts a sample only if its stream and credential session match the endpoint’s current stream and its sequence exceeds the last accepted one. A lost request can leave a harmless sequence gap. Sequence and stream state persist through backend restarts. Access-token renewal preserves the credential-session ID and stream. An agent restart, a new credential session, or sequence exhaustion opens a fresh stream and resets the sequence. Delayed samples from superseded streams cannot replace the current measurements.

The stream orders attempts from one supported worker per endpoint. Multiple concurrent worker processes using credentials for the same endpoint can supersede each other’s streams. A deliverable authenticated request, including a delayed request, is evidence of communication at server acceptance time. The protocol does not attest when the measurements were taken.

## State and migration

- `connectivity` is `UNKNOWN` until the backend has trusted liveness evidence, `ONLINE` after an accepted heartbeat, and `OFFLINE` after the last accepted heartbeat exceeds the timeout.
- `containment` is `NOT_ISOLATED` or `ISOLATED`. It records state only. No containment action or proof of network enforcement is provided. An endpoint can be online or offline with isolation recorded.

Apply the additive `20261210100000_heartbeat_state` migration before starting the updated backend. Upgrade the Windows worker to enable ordered metrics. A fresh enrollment begins with unknown connectivity.

| Legacy row | Connectivity after migration | Containment after migration |
|---|---|---|
| `ONLINE` | `UNKNOWN` | `NOT_ISOLATED` |
| `OFFLINE` with legacy `lastSeenAt` | `OFFLINE` | `NOT_ISOLATED` |
| `ISOLATED` | `UNKNOWN` | `ISOLATED` |
| Missing legacy `lastSeenAt` | `UNKNOWN` | Preserved using the same mapping |
| Ownerless | Same historical mapping | Same historical mapping |

The migration preserves identities, ownership, relationships, stored metrics, and historical columns. Legacy agent-supplied timestamps are retained for history and never copied into trusted liveness. Ownerless endpoints stay inaccessible to agent operations and dashboard users and are excluded from scans. The legacy database `status` and `lastSeenAt` fields are deprecated and receive no updates. The REST compatibility field `status` derives from recorded isolation first, then online connectivity, then `OFFLINE` for both offline and unknown connectivity. REST `lastSeenAt` now derives from trusted receipt time. Both endpoint projections expose the latest stored CPU and memory values, which may still be pre-upgrade snapshots until the first ordered sample.

The summary counts each owned endpoint in exactly one of the online, offline, or unknown totals. The count of endpoints with recorded isolation overlaps any connectivity group.

## Scans, retries, and operations

| Setting | Default |
|---|---:|
| `AGENT_HEARTBEAT_INTERVAL_SECONDS` | 300 seconds |
| `ENDPOINT_OFFLINE_THRESHOLD_SECONDS` | 900 seconds |
| `ENDPOINT_STATUS_CHECK_INTERVAL_SECONDS` | 60 seconds |
| Agent `Heartbeat:FallbackIntervalSeconds` | 300 seconds |
| Agent `Registration:TimeoutSeconds` | 15 seconds |

The server requires the offline threshold to cover two heartbeat intervals plus one scan interval. The worker waits the advertised interval after a successful request. Request duration adds to the observed cadence. A healthy monitor typically transitions an endpoint within one scan interval after the timeout. Lock contention, database outages, and backlogs can extend that time. Unknown endpoints with no trusted heartbeat remain unknown.

The monitor locks and changes up to 500 stale owned rows per scan using the indexed connectivity and receipt columns. PostgreSQL skips rows locked by an active heartbeat or another scanner. If a scan commits first, a later heartbeat can restore online state. The offline transition is idempotent and returns only changed endpoint IDs. The application publishes minimal owner-scoped notifications after commit for offline transitions, online transitions, and accepted samples. Duplicate and stale samples do not add notifications when connectivity is already online. R3 publication stays in process and the dashboard coalesces refreshes. Run one backend process with its monitor and WebSocket publisher. Database updates remain safe if jobs overlap, but the application has no cross-process publication or durable replay.

The agent uses one awaited stream or heartbeat request at a time, with a configured HTTP timeout. On transient failures it retries with exponential backoff and jitter, capped at 120 seconds. It honors positive `Retry-After` up to 300 seconds. Each send collects fresh metrics and advances the sequence. There is no heartbeat queue. A missing initial CPU delta or failed native read yields null. The worker stops on cancellation or authorization denial. On HTTP 401 it delegates renewal and terminal rejection to the shared R5 manager. Permanent revocation still requires owner-authorized recovery.

## Verification

Run `node scripts/verify.cjs all` on Windows with the dedicated disposable PostgreSQL control database and Chromium available. For separate checks use `node scripts/verify.cjs server`, `node scripts/verify.cjs agent`, `node scripts/verify.cjs frontend`, and `node scripts/verify.cjs browser`. The suites exercise fresh and populated upgrades, PostgreSQL row locks and concurrent scans, credential authorization, browser state transitions, and the Windows worker with synthetic metrics and HTTP responses. [Fixture setup](testing.md)
