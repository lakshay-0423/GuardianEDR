# Versioned telemetry schema

See the [production contract inventory](telemetry-contracts.md) for exact bounds, source semantics, and cross-family coverage.

The [shared v1 fixtures](../backend/test/fixtures/telemetry-v1.json) document JSON spelling and nullability. The C# harness compares actual HTTP request JSON and file mapping against these fixtures. Backend tests parse the same samples with the Zod registry. Production ingestion is still `POST /api/agent/events` with the current R5 agent access token.

```json
{
  "eventId": "cec3fa60-17bb-4b10-81c1-57fd3de835f1",
  "schemaVersion": 1,
  "category": "PROCESS",
  "eventType": "PROCESS_STARTED",
  "source": "windows.process_snapshot",
  "occurredAt": "2025-01-02T03:04:05.123Z",
  "payload": {
    "processId": 42,
    "processName": "fixture.exe",
    "executablePath": null,
    "parentProcessId": 12,
    "parentProcessName": null,
    "commandLine": "fixture.exe --synthetic",
    "username": null
  }
}
```

| Version 1 category | Event types | Allowed source | Production ingestion |
|---|---|---|---|
| `PROCESS` | `PROCESS_STARTED`, `PROCESS_TERMINATED` | `windows.wmi`, `windows.process_snapshot` | Enabled |
| `FILE` | `FILE_CREATED`, `FILE_MODIFIED`, `FILE_DELETED`, `FILE_RENAMED` | `windows.filesystemwatcher` | Enabled |
| `NETWORK` | `NETWORK_CONNECTION_OBSERVED` | `windows.network` | Enabled |
| `WINDOWS_SECURITY` | `SECURITY_EVENT_OBSERVED` | `windows.eventlog.security` | Enabled for event 4688 |

The process collector assigns a random UUID during observation creation. A correlated stop gets its own UUID even when it reuses start metadata. Queueing, repeated serialization and credential renewal reuse the same observation. Collector adapters assign the source, which communicates provenance and provides no attestation of endpoint integrity. Missing process strings and parent identity use explicit nulls. Process IDs are positive signed 32-bit integers. Names and usernames allow up to 255 characters. Executable paths and command lines allow up to 32,767 characters.

File mapping uses `path`, `fileName`, `extension`, `fileSizeBytes`, and `previousPath`. Rename uses `previousPath` for the old path and `path` for the new path. Other operations use a null previous path. The envelope carries file metadata. Network ingestion requires `observationKind`, `addressFamily`, nullable TCP `state`, and nullable `processName` alongside the endpoint fields, protocol, PID and direction. UDP endpoints and TCP listeners have null remote fields. Direction is null. Scoped IPv6 addresses retain their numeric scope. See [network ingestion](network-telemetry.md).

Windows Security collection supports Security event 4688 from `Microsoft-Windows-Security-Auditing`, versions 0–2. The payload contains the record ID when available, event version, process PID and executable base name, optional creator PID and base name, and UTC observation time. The envelope occurrence time comes from Windows. The production validator rejects other Security event IDs. [Windows Security telemetry](windows-security-telemetry.md)

## Timestamps and persistence

`occurredAt` is producer observation metadata. Version 1 accepts an ISO 8601 UTC string with seconds, a literal `Z`, and up to three fractional digits. The C# mapper converts to UTC at millisecond precision. Values over five minutes in the future are rejected. Historical observations can arrive later. The database assigns ingestion time through the existing `Event.createdAt`, projected as `ingestedAt`. The server derives endpoint identity from current credentials. Client-supplied endpoint IDs, ownership, and ingestion timestamps are rejected.

The additive migration keeps `Event.id`, event payloads, timestamps, and `Alert.sourceEventId` unchanged. It adds nullable producer ID, version, category, and source. No historical IDs or sources are fabricated. Historical process types are projected as category `PROCESS`, with null producer ID, version, and source. REST keeps the existing dashboard process view and timestamp alias and exposes normalized metadata through both event routes.

PostgreSQL enforces uniqueness on `(endpointId, producerEventId)`. The current R5 transaction gates the write. An insert returns HTTP 201 and `duplicate: false`. Identical replay returns HTTP 200 and `duplicate: true` with the original record. Equality compares version, category, type, source, UTC occurrence instant, and validated payload by value. Object property order and server fields are excluded. A changed payload or other changed producer content returns 409 and preserves the first row. Separate endpoints have independent ID namespaces. The agent treats 409 as a terminal invalid event for delivery.

Unversioned process requests with `eventType`, `timestamp`, and `payload` still return 201 and retain null envelope metadata. Legacy timestamps accept explicit ISO 8601 offsets for older agents, including `+00:00`. Both forms reject numeric or ambiguous local-time timestamps. This compatibility path helps roll out the backend before the Windows agent. It has no replay protection and can be retired after older agents leave service. Unknown versions, types, category combinations, sources, payload keys, or production-disabled families receive 400.

## Extending the contract

Register category, types, source allowlist, and strict payload schemas in the in-process registry. Add shared fixtures before enabling ingestion. A future breaking contract gets a new version entry and tests, with older versions parsed according to their own rules. Production activation requires an implemented and verified collector and transport. Keep command lines, account identifiers, and local paths out of ingestion logs. Authorized telemetry may still contain sensitive process metadata and should be handled accordingly.

**TD-001:** R8 native WMI captured 0/3 short-lived starts and 0/3 short-lived stops. Normalization and durable delivery can only work on observations a collector actually emits.
