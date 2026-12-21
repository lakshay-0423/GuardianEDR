# Observation identity

Guardian EDR keeps each Event and its source provenance independent. A PostgreSQL Event UUID identifies a stored observation. Within an endpoint, a producer Event UUID identifies delivery replay. Neither identifies an operating-system process instance, and a Windows Security record ID belongs to its source record.

## Identity capability matrix

| Source | Available identity and context in V1 | Timing | Limits |
|---|---|---|---|
| PROCESS · WMI | PID, optional basename, image path, parent PID and parent basename. Win32_Process enrichment is best effort. A termination may reuse held start metadata. | Collector time. Stop trace `TIME_CREATED` is used internally for a narrow fixture truncation check, and is not emitted as the occurrence timestamp. | No verified process creation timestamp or boot/session identifier on the wire. Enrichment can race exit or PID reuse. Stop trace names may be truncated. |
| PROCESS · snapshot | PID and optional basename, path, parent PID and parent name through the shared best-effort enrichment path. The source records membership changes between samples. | Collector sample time. The actual start or exit may precede the sample. | Enrichment is optional and may be cached on exit. No verified process start time or boot/session ID. Processes can start and exit between samples. |
| FILE · watcher | Operation, path, basename, extension, optional size and previous path for renames. | Watcher observation time. | No process PID, actor, verified file object ID, or complete change history. |
| NETWORK · IP Helper | Protocol, IP family, local address and port, optional remote address and port, optional PID/basename, TCP state or null, and observation kind. | Collector poll time for a new or changed sample. | PID and name are optional. The collector uses process start time only as a guard when enriching the name and does not transmit it. UDP bindings provide no peer or TCP state. Short-lived entries can be missed. |
| WINDOWS_SECURITY · 4688 | New PID and basename, optional exact decimal record ID, version 0/1/2, optional creator PID, optional creator basename on V2. | Windows Event occurrence time and agent observation time are separate. | No full image path, command line, verified process instance ID, or boot/session ID. Creator metadata can be absent. Audit policy and channel access govern visibility. |

The sources are implemented in `WmiProcessMonitor.cs`, `FileSystemWatcherMonitor.cs`, `WindowsNetworkProvider.cs` and `NetworkMonitoringHostedService.cs`, and `SecurityEventParser.cs`. The normalized contract is defined in `telemetry.validation.js` and [Telemetry contracts](telemetry-contracts.md).

Ingestion time is PostgreSQL Event `createdAt`. Detection evaluation time belongs to the Detection and does not describe when a process ran. The assessment accepts UTC occurrence instants and ignores ingestion and evaluation order. Security observation time, WMI collection time, snapshot sample time and network sample time are distinct evidence. The tolerances establish a bounded comparison and cannot establish clock accuracy.

Strong same-instance identity would require a trusted, endpoint-scoped process-instance discriminator such as a verified creation instant combined with boot/session identity and PID, plus source-specific lifetime and executable corroboration. The current contracts carry no such discriminator. TD-002 stays open. Potential collection changes require a future versioned contract and native measurement across sources.
