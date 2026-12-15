# Windows collector verification

- `node scripts/verify.cjs all` runs the general regression suite. It excludes the dedicated R7 and R8 runtime workflows.
- `node scripts/verify.cjs connectivity` runs the dedicated R7 connection workflow.
- `node scripts/verify.cjs collectors` runs the R8 file watcher, snapshot fallback, process delivery, and native WMI checks. Use the isolated Windows, PostgreSQL, and Chromium setup in [Windows agent end-to-end verification](end-to-end-verification.md).
- `node scripts/verify.cjs collectors:wmi` restores and builds the agent test project and runs only native WMI verification. It needs Windows, the .NET 8 SDK, and an account authorized to subscribe to native WMI process traces. It needs no PostgreSQL URL or frontend build. Run it from the repository root in an Administrator PowerShell if the host's existing WMI permissions require elevation. A fallback subscription causes failure.

## Process observations

The agent subscribes to WMI start and stop traces. When subscription startup fails, it compares periodic snapshots of running processes. WMI still observes system-wide notifications and the snapshot provider still enumerates system processes. The verification agent sets `GUARDIAN_AGENT_ProcessMonitoring__ProcessNameFilter` to a unique fixture image name. Both providers filter before metadata enrichment, caching, logging, and queuing. The default remains unrestricted. Keep this verification on an authorized Windows host.

The fixture copies the Windows command interpreter to a uniquely named executable in a disposable directory and gives it only the benign `pause` command. The suite releases it through standard input. Process ID and observed name identify the fixture for the test duration. Parent ID, executable path, and command line are best-effort WMI enrichment. The existing collector does not enrich usernames. Its UTC timestamp is observation time. Short-lived processes may appear and exit between snapshots, and PID reuse can cause incorrect correlation because the current cache is keyed by PID.

The existing bounded queue retains accepted events in order and drops new events when full. The consumer keeps one event in flight while retrying. Events may be lost on shutdown, restart, or a full queue. The test reuses the real agent, authentication, Express ingestion, PostgreSQL, and Chromium. Only the fixture’s start and stop should appear in the database.

## File observations

The runtime harness disables Desktop, Downloads, and shared temp roots and watches only its own temporary directory. The real watcher publishes create, modify, rename, and delete notifications to the production structured sink. Duplicate keys include event kind, current path, and previous path. A short debounce window can merge legitimate rapid writes. The test compares distinct paths and event types, verifies expiry, and restarts the watcher to check shutdown.

FileSystemWatcher emits a warning on overflow or provider errors. The collector does not replay missed changes or reconcile directory state following overflow. The test injects an overflow exception into the production diagnostic path with the watcher running. It uses a small workload that does not deliberately overflow Windows buffers. File data stays in the local structured sink. File transport, database persistence, and dashboard rendering are outside R8.

## Observed host and blocker

On Windows build 26300 with .NET SDK 8.0.423, a real file-watcher run produced six callbacks. Its first create callback arrived after 5 ms. The fallback test produced one start and one termination from real process snapshots after an injected subscription failure. The harness sampled about 41.3 MB working set, 13.0 MB private memory, 20 threads, and 321 handles. These are one-run harness observations.

The native WMI subscription returned `ManagementException: AccessDenied` in the Codex Windows session. Both the default and sandbox-approved execution paths reported a non-administrator Windows token. The standalone runner built with zero warnings and errors and executed one test, which rejected snapshot fallback and exited 1. The non-administrator token is confirmed for that run. Whether the subscription succeeds in the owner's Administrator PowerShell remains unverified, as do native WMI capture, short-lived WMI counts, and native-provider resource measurements.

The isolated agent-to-dashboard run passed. PostgreSQL contained exactly one start and one termination for the fixture. The start reached PostgreSQL in 5.18 seconds and the termination in 4.75 seconds, measured from each wait's start. Chromium rendered both event types for the owner and no events for the other account. The observed delivery cadence matches the five-second snapshot interval.

## Elevated stop-trace investigation

The owner's Administrator PowerShell run reached the termination assertion. In that version, reaching it required both native subscription calls to return, the fallback check to pass, a matching start event to arrive, and the fixture to exit. The exception text incorrectly said “snapshot” because both providers shared the same wait helper.

The old stop callback rejected an unnamed stop before looking at the cached start. This is a confirmed filtering defect under that input. The owner's output did not record the raw stop callback, so it cannot establish whether this defect caused that particular timeout. The handler now allows a nameless stop only when it matches an admitted cached start in filtered mode. Explicitly different names are still rejected, and cache removal is conditional on the same cached entry. The collector does not query the exited process for live metadata. PID reuse remains a limitation.

Run `node scripts/verify.cjs collectors:wmi` in Administrator PowerShell. It reports both subscription states, the fixture PID, confirmed exit, candidate stop callback counts, and short-lived capture observations.

### Named stop callback rejected

The next Administrator PowerShell run reported both subscriptions active, one matching native start at 1,425 ms, and fixture exit code 0 at 1,436 ms. It observed one named stop callback for that PID and published zero terminations. For a nonblank name, the only suppression branch in the resolver is a mismatch between the normalized stop name and the configured filter. Cache removal happens after that branch. The run did not report the raw stop name, so the provider representation responsible for the mismatch remains unknown.

The standalone test now emits JSON-escaped raw and normalized names, the filter, the cached start name and timestamp, and the explicit disposition for callbacks associated with the fixture PID. It also reports whether the cached entry was removed and whether the event was published. No comparison or acceptance rules changed in this follow-up. Run the same standalone command in Administrator PowerShell and retain the `WMI start evidence` and `WMI stop evidence` lines. Native WMI remains a required check.

The UAC-approved diagnostic run confirmed the provider representation. Start reported `guardiansnapshot355b0990b1aa.exe`, normalized to `guardiansnapshot355b0990b1aa`. Stop reported `guardiansnapsh` unchanged by normalization. The exact-name filter rejected that 14-character representation before cache removal. The collector now recognizes that observed representation only when it matches the first 14 characters of a longer, already admitted image for the same PID and the native stop timestamp is at or after the cached start observation. A prefix alone cannot admit a process. Unknown, stale, or ambiguously ordered observations still fail closed. PID reuse remains a limitation.

The corrected UAC-approved run passed with exit 0. Both native subscriptions were active and snapshot fallback was inactive. For the long-lived fixture, the native start arrived at 1,545 ms and process exit was confirmed at 1,580 ms. The stop resolved as `PublishedWithCache`, removed the cache entry, and published the termination. One of one start and one of one termination were observed, with no post-stop callbacks. For three short-lived fixtures, zero starts and zero stops were captured and zero duplicates were observed. The run confirms native delivery for the controlled long-lived process. Short-lived delivery remains best effort.
