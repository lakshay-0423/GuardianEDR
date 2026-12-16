# File event ingestion

The Windows agent uses FileSystemWatcher and the existing short-window deduplicator. For each accepted observation, it maps the existing producer UUID and metadata to an R9 FILE envelope and submits it to the same bounded, DPAPI-protected R10 spool used by process events. Both categories can share a batch. File paths are observations, so the server retains them as strings and performs no filesystem operations on them.

| Event type | Required path fields | Size |
|---|---|---|
| `FILE_CREATED`, `FILE_MODIFIED` | `path`, null `previousPath` | Observed nonnegative byte count or null |
| `FILE_DELETED` | `path`, null `previousPath` | Null |
| `FILE_RENAMED` | New `path` and old `previousPath` | Observed byte count or null |

The v1 envelope uses category `FILE`, source `windows.filesystemwatcher`, and UTC occurrence time. Payload includes file name and extension. See the [synthetic rename fixture](../backend/test/fixtures/telemetry-v1.json). Filesystem contents and hashes are outside the collector. A stable producer ID follows a durable record across retries, renewals, and restarts. PostgreSQL reuses the endpoint/producer-ID uniqueness constraint and the original first-write payload. No migration is required.

## Collection scope and internal storage

Existing `FileMonitoring` enablement, Desktop, Downloads, temporary directory, additional roots, recursion, and buffer settings still apply. Default roots can expose personal path and file-name metadata to authorized endpoint owners. Review these settings before enabling collection for an account. The normal structured diagnostic omits paths, and backend errors omit payloads. The shared spool protects payloads at rest.

The watcher excludes the configured agent credential directory and its descendants, including credential, temporary, and spool files. It checks both rename paths before reading size or publishing. The check uses path-segment boundaries, case-insensitive Windows comparison and resolution of existing reparse-point ancestors. Inaccessible or unresolved aliases fail closed. This is a feedback-prevention check. Concurrent alias changes, hard links, and other path representations can still affect what a watcher observes. Keep agent storage private and keep aliases to it outside configured watcher roots.

## Reads and verification

Both existing authenticated ingestion routes accept FILE, PROCESS, and NETWORK. WINDOWS_SECURITY remains disabled. Use `GET /api/events?category=FILE` or `GET /api/endpoints/:id/events` to read file payloads as the endpoint owner. The process log page requests `category=PROCESS` so file activity is excluded before pagination. [Network events dashboard](network-telemetry.md#network-events-dashboard)

Open **File events** at `/events/files` from the sidebar. The view shares the event log route implementation and filters by endpoint, operation, and occurrence time. The local-time controls convert bounds to UTC. The API uses inclusive `from` and exclusive `to`, ordered by occurrence time descending with event ID descending as the tie-breaker. Late arrivals sort by their occurrence time. The table shows local occurrence time with the timezone named in the header. Details include both UTC timestamps, endpoint, source, schema metadata, producer and database IDs, and the file metadata.

**Refresh** performs one authorized REST request and leaves filters in place. The page cancels superseded requests and reuses the session-aware API client. Both count and results use the same owner and filter predicates. The view shows 25 records per page. The API accepts up to 100 per page and caps the page number at 10,000. Offset pagination becomes more expensive at depth and pages can shift as records arrive.

Run `node scripts/verify.cjs all` with the disposable fixture setup in [the R7 runbook](end-to-end-verification.md). The dedicated collector scenario watches a synthetic root containing the agent's internal state subtree. During a transport interruption it writes, appends to, renames, and deletes a benign text file, then restarts the actual agent before restoring delivery. The scenario checks stable queued IDs, lost-ack replay, mixed categories, path metadata, zero final active spool records, and owner isolation. Run it through `node scripts/verify.cjs collectors` with the native verification step handled according to [the collector runbook](telemetry-collectors.md).

FileSystemWatcher may emit multiple callbacks for one logical operation. Deduplication can collapse rapid changes, and overflow lacks guaranteed reconciliation. High file volume shares the same memory and spool quotas with process activity. Loss before durable acceptance remains possible. TD-001 remains separate: R8 native WMI observed 0/3 short-lived starts and 0/3 short-lived stops. Delivery cannot recover observations a collector never emitted.

## Observed verification

The Windows run captured all four file operation types. The outage spool held seven records totaling 4,698 protected bytes, including two process events and five file observations. Each file operation reached durable acceptance within 213–217 ms of the corresponding polling wait. A mixed batch committed and survived a lost response and another agent restart. Duplicate acknowledgment drained the spool in 609 ms from the start of the final wait. The owner read the file rows from both APIs, the other account saw none, and the process page retained four process rows. No internal-storage event reached PostgreSQL, and the active spool stayed empty after the drain. The small workload snapshot measured 68.2 MB working set, 21.2 MB private memory, and 1.375 cumulative CPU seconds for the agent process.

The dedicated Chromium scenario uses those actual collector events for operation labels, rename paths, details, and cross-account reads. Its additional synthetic database rows exercise pagination and markup-like file names.
