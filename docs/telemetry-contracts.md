# Production telemetry contracts

Schema version 1 supports the following event types on both ingestion routes. The agent mappings in `agent/Models/TelemetryEnvelope.cs` and the production registry in `backend/src/validations/telemetry.validation.js` define the wire contract.

| Category | Event type | Source | Producer and payload |
|---|---|---|---|
| PROCESS | PROCESS_STARTED | windows.wmi, windows.process_snapshot | WMI process trace or snapshot fallback, ProcessEventPayload |
| PROCESS | PROCESS_TERMINATED | windows.wmi, windows.process_snapshot | WMI process trace or snapshot fallback, ProcessEventPayload |
| FILE | FILE_CREATED | windows.filesystemwatcher | FileSystemWatcher, FileEventPayload |
| FILE | FILE_MODIFIED | windows.filesystemwatcher | FileSystemWatcher, FileEventPayload |
| FILE | FILE_DELETED | windows.filesystemwatcher | FileSystemWatcher, FileEventPayload |
| FILE | FILE_RENAMED | windows.filesystemwatcher | FileSystemWatcher, FileEventPayload |
| NETWORK | NETWORK_CONNECTION_OBSERVED | windows.network | Windows IP Helper owner-PID tables, NetworkEventPayload |
| WINDOWS_SECURITY | SECURITY_EVENT_OBSERVED | windows.eventlog.security | Security EventLogWatcher 4688, WindowsSecurityEventPayload |

## Envelope and payload

Each listed key is required, including nullable keys. Unknown keys are rejected. The envelope carries `eventId` (UUID), `schemaVersion` (integer 1), `category` (registered string, max 32), `eventType` (registered string, max 100), `source` (registered string, max 64), `occurredAt` (UTC), and `payload` (typed object). UTC timestamps allow seconds with up to three fractional digits and a trailing Z, with five minutes of future skew. The agent converts offsets to UTC and truncates sub-millisecond ticks. Delayed observations remain admissible. Endpoint, owner, and ingestion time are server-controlled. Bounded text fields reject NUL.

| Family | Exact V1 fields and constraints |
|---|---|
| Process | `processId` is an integer 1–2,147,483,647. `parentProcessId` has that range or null. `processName`, `parentProcessName`, and `username` are strings up to 255 characters or null. `executablePath` and `commandLine` are strings up to 32,767 or null. Snapshot occurrence means observation time. A PID is local and reusable. |
| File | `path` is 1–32,767 characters, `fileName` 1–255, and `extension` 0–255. `fileSizeBytes` is null or an integer 0–9,007,199,254,740,991. Delete requires null size. `previousPath` is 1–32,767 characters for rename and null otherwise. Zero is an actual size. Paths are observation data. File content is outside the contract. |
| Network | `localAddress` is a parsed IP string up to 64 characters, with an optional numeric IPv6 scope up to 4,294,967,295. `addressFamily` is IPv4 or IPv6 and applies to both addresses. `localPort` is an integer 0–65,535. Nullable `remoteAddress` and `remotePort` are present together, with a present remote port in 1–65,535. `protocol` is TCP or UDP, `observationKind` is TCP_LISTENER, TCP_CONNECTION or UDP_ENDPOINT, and `direction` is null. `processId` is a nullable PID and `processName` is nullable up to 255 characters, with null required when PID is null. |
| Windows Security | `channel` is Security, `provider` is Microsoft-Windows-Security-Auditing, payload `eventId` is integer 4688, and `eventVersion` is integer 0, 1 or 2. `recordId` is null or an unpadded decimal string from 0 through 18,446,744,073,709,551,615. The native .NET API exposes signed 64-bit IDs. `processId` is a PID, `processName` a nonblank basename up to 255 characters, `parentProcessId` a nullable PID, and `parentProcessName` a nullable basename up to 255, required null for versions 0 and 1. `observedAt` is agent observation UTC under the envelope rules and occurrence comes from Windows. Raw XML, full paths, command lines, and account fields are outside this payload. |

TCP listener state is Listen and its remote pair is null. UDP state and remote pair are null. For TCP connections, `state` is Closed, SynSent, SynReceived, Established, FinWait1, FinWait2, CloseWait, Closing, LastAck, TimeWait, DeleteTcb, or null. Wildcard addresses and local port zero are preserved. A changed TCP state may emit another observation. Disappearance evicts correlation state without emitting a termination event.

## Persistence and reading

R5 session validation determines the endpoint inside the write transaction. PostgreSQL stores the validated JSONB payload, assigns the database event ID and ingestion time, and enforces uniqueness on endpoint ID and producer UUID across categories. The shared bounded queue and DPAPI spool preserve producer IDs through agent restart, token renewal and retries. Windows record IDs, PIDs, and network tuples provide source context. Each independently emitted observation receives its own producer UUID.

Replay compares normalized content. Key order and equivalent UTC fractional-second spellings are immaterial, including the Security observation instant. Other strings retain exact meaning, including Unicode and record ID text. Conflicts leave the original record intact. The batch accepts 1–100 events and has a 768 KiB JSON limit. Shared protected spool admission separately caps serialized records at 256 KiB. Each result correlates by index and producer ID where available. Outcomes are accepted, duplicate or rejected with a reason. A repeated ID within a batch is rejected after the first occurrence. An existing conflicting identity returns IDENTITY_CONFLICT. Durable entries without acknowledgment are eligible for retry within the documented retention policy. [Delivery semantics](telemetry-delivery.md)

`GET /api/events` filters and counts using the same owner predicate and sorts by occurrence and database ID descending. Global process results use the compatibility `process` projection. Other families expose their typed payloads. `GET /api/endpoints/:id/events` exposes the stored payload of an authorized endpoint. All four views render category-specific observations and inherit authenticated session isolation. Network supports protocol and kind filtering, and Security supports version filtering. Legacy process submissions use `eventType`, `timestamp`, and `payload`. Historical rows retain their original IDs, nullable normalization fields, and alert references. No producer identity is fabricated.

## Compatibility and verification

V1 is strict. Deploy backend support before emitting even additive keys. Use a new schema version for incompatible shapes or meaning, retain historical projections, test older senders, and update the golden fixtures and generated corpus together. Unsupported versions fail closed.

Run `node scripts/verify.cjs telemetry:contracts` to generate all eight types with the C# mapper and production serializer, reopen the DPAPI spool, and validate the restored JSON using the production Node registry. The representative golden JSON is `backend/test/fixtures/telemetry-v1.json`. Run `node scripts/verify.cjs all` for PostgreSQL replay, rejection, query and authorization checks and general regressions. Run `node scripts/verify.cjs security:ingestion` with Windows, disposable PostgreSQL and Chromium for native four-family delivery and browser checks. Required audit policy and privileges must be provisioned explicitly.

| Runtime coverage | Remaining limits |
|---|---|
| Process starts and terminations in the Windows fixture, with both native WMI subscriptions and the snapshot fallback also verified separately | TD-001 WMI captured 0/3 short-lived starts and 0/3 terminations in the controlled rerun. TD-002 PID reuse limits identity correlation. |
| Four file operations through the Windows fixture | TD-003 FileSystemWatcher can overflow without complete reconciliation. |
| IPv4 and IPv6 listeners delivered through the Windows fixture, with native TCP connection and UDP binding tests | Polling can miss brief connections. UDP bindings lack remote metadata. |
| Actual Security 4688 version 2, with versions 0 and 1 tested synthetically | TD-009 covers 4688 only. TD-010 no bookmark or history replay. TD-011 effective Success auditing and channel access are required. |

The Prompt 29 Windows run delivered all four families through the shared batch and verified Chromium isolation across the investigation views. A nine-record, 6,086-byte protected backlog survived agent restart and drained after the lost acknowledgment replay. The audit window ended with its original **No Auditing** setting verified. Coverage remains observation-based and gives no guarantee for activity missed before durable acceptance.
