# Telemetry reliability

Guardian EDR supports at-least-once delivery attempts for valid durably accepted telemetry within documented storage, retention, and availability limits. Native observation, parsing, memory admission, durable acceptance, database commit, validated acknowledgment, and local removal are separate stages. A callback or successful memory admission alone does not imply durable storage.

| Stage | Boundary and evidence |
|---|---|
| Native collection | Each provider has its own visibility and duplicate rules. A short-lived process or socket can disappear before observation. File watcher overflow and Security permission or audit configuration can cause gaps. |
| Submission | One bounded shared queue accepts up to 128 pending items by default. At capacity admission fails immediately and increments a sanitized counter. The queue provides shared FIFO admission, without per-family reservations. |
| Durable acceptance | DPAPI CurrentUser protection, write-through flush, and final same-directory rename. Pending temporary writes are cleaned on restart. The spool is scoped to endpoint, agent, and backend, with one lease. Default quotas are 2,048 active or quarantined records and 32 MiB protected bytes. |
| Transmission | One in-flight batch of up to 50 events and 512 KiB by default. Retryable transport or server errors and malformed or incomplete acknowledgments preserve unresolved records. Delay is bounded and respects bounded Retry-After. |
| Commit and replay | PostgreSQL binds identity to the authenticated endpoint. A repeated identical producer ID acknowledges the existing immutable event. Conflicting content is rejected. A lost response can replay a committed event. |
| Terminal cases | Recognized permanent per-event rejections are removed and counted. Corrupt records are quarantined and count toward quota. Active retention defaults to 72 hours. Revocation fails closed, preserves pending durable state, and requires authorized recovery under the original binding. |

## Standalone verification

Use the [isolated PostgreSQL fixture setup](testing.md). Run `node scripts/verify.cjs telemetry:reliability` for deterministic queue pressure and an abrupt exit of a test-only process running the production worker. Explicit `GUARDIAN_PERF_RESTART_DIR` and `GUARDIAN_PERF_PG_CTL` enable the physical PostgreSQL restart case. Use only a dedicated disposable cluster under the temporary directory, pointed at by `GUARDIAN_TEST_CONTROL_URL`. The harness checks the cluster directory and port against its postmaster file. Keep unrelated test clients off this cluster. The fixture treats omission of restart settings as a skipped check.

Use `node scripts/verify.cjs telemetry:performance` for a Release worker with synthetic normalized observations and `node scripts/verify.cjs security:ingestion` for the independent native collector and browser workflow. The native workflow may need a separately authorized [temporary audit policy operation](windows-security-collector.md). Verification scripts never silently change Windows audit policy. Elevated collector access is separate from PostgreSQL, Express, and Chromium.

For a stalled agent, check the sanitized queue, spool, retry, and acknowledgment counters before inspecting protected files. Verify credential binding and expiry, transport availability, and channel access. Treat parser and callback drops as pre-durable loss. Retain the original storage and endpoint identity during recovery. Storage quarantine requires a stopped agent and deliberate operator action. Neither process termination testing nor file flushing establishes power-loss recovery.

Native coverage is separate from recovery accounting. On this host WMI observed one start and one termination for the held fixture, and zero starts and zero terminations for three short-lived fixtures. Snapshot fallback captured the held fixture. The standalone file watcher emitted six callbacks, and the network fixture verified IPv4 and IPv6 listener and connection metadata and local UDP bindings. All three short-lived TCP fixtures per address family were absent from post-close snapshots. See [TD-001 and the remaining coverage limits](phase-5-completion.md#technical-debt-and-readiness).

## Final native Security accounting

`node scripts/verify.cjs security:collector` passed 2 checks with exit 0. One controlled process produced one matching native 4688 version 2 record and one parsed sink event with a stable producer UUID and UTC occurrence time. The fixture reported zero parser rejections and busy callback drops and verified subscription disposal.

`node --test backend/test/connectivity.integration.test.js` with the process/file, network, and Security native fixture flags and Chrome passed 1 integration test with exit 0. Two controlled fixture processes, one during ordinary delivery and one during the transport outage, each yielded a matching normalized Security event. Both were accepted through the shared worker, persisted as distinct rows for the enrolled endpoint, retrieved by its owner, and acknowledged with no pending spool records. The outage spool contained nine records across all four families. The Security outage producer ID matched its protected spool filename, its committed row, and its duplicate acknowledgment after a lost response and agent restart. The restarted worker finalized the original record without creating a duplicate row. Chromium verified the native PID, executable basename, 4688, UTC labels, details, filters, foreign-account isolation, and account switching. Separate synthetic rows exercised pagination and large record-ID rendering.

The integration reconciles the two controlled Security records from normalized delivery onward. It does not publish whole-agent raw callback, parser rejection, busy-drop, or rejected-admission counts. The standalone zero counts cover only the standalone scope. The test generated the outage fixture while the collector was running. Collection while stopped and historical replay require coverage the current collector does not provide.

The authorized elevated runner recorded **No Auditing** before the test, verified **Success** during the native fixtures, and verified **No Auditing** after cleanup. Its change and restoration targeted only Process Creation Success auditing. The application, disposable database, and browser ran unelevated.
