# Windows Security event collector

Enable the collector with `GUARDIAN_AGENT_SecurityMonitoring__Enabled=true`. It defaults off and starts after normal agent enrollment or credential recovery. The allowlist contains only event **4688**, process creation, from `Microsoft-Windows-Security-Auditing` in the local `Security` channel. The query is fixed. Other proposed authentication, privilege, account, process-exit, policy-change and log-clear events are outside this allowlist.

## Windows provider and access

`EventLogWatcher` with `EventLogQuery` delivers matching events without reading the channel in a polling loop. `EventLogReader` is used only by the standalone test to check access and read at most one historical record. The watcher starts with `readExistingEvents: false` and no bookmark. There is no historical import, persisted checkpoint, replay suppression or restart-loss guarantee. Prompt 27 must tie any checkpoint advancement to durable acceptance. [EventLogWatcher](https://learn.microsoft.com/en-us/dotnet/api/system.diagnostics.eventing.reader.eventlogwatcher) · [EventLogQuery](https://learn.microsoft.com/en-us/dotnet/api/system.diagnostics.eventing.reader.eventlogquery)

The running Windows identity needs read access to the Security channel. An administrator group membership alone does not establish that the current Windows token is elevated. The collector runs under the existing agent identity. A future service identity needs explicitly authorized Security-channel access. The collector does not manage ACLs, privileges, or audit policy. Event 4688 requires effective **Audit Process Creation → Success**. A live subscription can be active with zero matching events. Where authorized, inspect policy read-only with `auditpol /get /subcategory:"Process Creation"`. [Windows event logging security](https://learn.microsoft.com/en-us/windows/win32/eventlog/event-logging-security) · [Event 4688](https://learn.microsoft.com/en-us/windows/security/threat-protection/auditing/event-4688)

```text
*[System[Provider[@Name='Microsoft-Windows-Security-Auditing'] and EventID=4688]]
```

## Data and lifecycle

Versions 0 and 1 use the named `NewProcessId`, `NewProcessName`, and creator `ProcessId` fields. Version 2 can also supply `ParentProcessName`. PIDs are decoded from hexadecimal. Executable names are limited to 255 characters and reduced to base names. Missing creator metadata remains null. Unknown versions, mismatched provider metadata, invalid required fields and malformed XML are rejected. XML parsing prohibits DTDs and external resolvers and caps the document at 65,536 characters. Full paths, computer names, account fields, SIDs, token details and command lines are excluded from the typed payload. Raw XML is transient and is never logged or stored.

The V1 envelope uses `WINDOWS_SECURITY`, `SECURITY_EVENT_OBSERVED`, and `windows.eventlog.security`. It assigns a UUID to each emitted observation. The Windows record ID is a nullable decimal string and is meaningful only within its source log lifetime. Windows occurrence and agent observation are distinct UTC timestamps with millisecond precision. PostgreSQL records a separate ingestion time. [Windows Security telemetry](windows-security-telemetry.md)

The callback performs bounded synchronous processing and disposes each event record. Concurrent callbacks that cannot acquire the parser slot are dropped and counted. The subscription disposes its native watcher during cancellation or failure. Recoverable access and provider failures produce sanitized diagnostics and retry after one minute. The sink logs only the producer ID, Windows event ID and version at Debug level before submitting to the shared worker.

## Verification

Run `node scripts/verify.cjs security:collector` on Windows. The command requires neither PostgreSQL nor a frontend build. It runs synthetic 4688 fixtures for versions 0, 1 and 2, checks the native query, then subscribes and launches one benign process with a unique synthetic name. The native test captures only the matching fixture and prints sanitized diagnostic and resource measurements. If the Security log denies access, run only that command in a Windows terminal elevated through standard UAC on an authorized test host. A successful historical read alone does not certify live delivery.

### Temporary verification on an authorized development host

Use a standard UAC-approved terminal on a development host authorized for this procedure. Confirm that the host is outside organizational management and inspect the existing setting with `auditpol /get /subcategory:"Process Creation"`. If it reports **No Auditing**, enable only Success with `auditpol /set /subcategory:"Process Creation" /success:enable`, then read the effective setting again. Run `node scripts/verify.cjs security:collector` from the repository root. In a `finally` block, if the test enabled Success, run `auditpol /set /subcategory:"Process Creation" /success:disable` and read the effective setting again to verify restoration. Preserve pre-existing settings. Keep the temporary window short because Windows generates process audit records system-wide. Agent installation must never silently change this policy. [Microsoft audit policy command reference](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/auditpol-set)

### Recorded verification

On Windows build 26300 with .NET 8.0.29, the standard-user run received access denied. An elevated diagnostic opened the Security channel and started the watcher, but the controlled process produced no 4688 while Process Creation reported **No Auditing**.

With authorized UAC elevation, the effective setting was verified as **Success** during the test. Windows generated one controlled event 4688, version 2. The live watcher delivered it, the parser matched the fixture PID and executable basename, and the local sink received the normalized envelope with a nonempty producer UUID, record ID, and valid UTC occurrence time. The watcher stopped cleanly. Both standalone checks passed with exit code 0. The final policy query confirmed restoration to **No Auditing**.

The 343 ms fixture window recorded 209 ms from event occurrence to callback observation, 109 ms of process CPU time, 41,288 KiB working set, 12,404 KiB private memory, 307 handles, and 20 threads. There were zero parser rejections and zero busy drops. Parsing time was not measured separately. These readings describe the fixture, including startup activity.

Versions 0 and 1 were verified using synthetic fixtures. Endpoints without effective Process Creation Success auditing may provide no 4688 telemetry. Existing process, file and network collector limitations, including TD-001, are unchanged.
