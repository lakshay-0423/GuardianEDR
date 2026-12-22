# Correlation and investigation recovery

Run `node scripts/verify.cjs correlation:reliability` from the repository root on Windows with the [disposable database setup](detection-reliability.md). Supply GUARDIAN_TEST_CONTROL_URL, GUARDIAN_PERF_PG_CTL and GUARDIAN_PERF_RESTART_DIR. Use an exclusive temporary localhost cluster named guardian-p59-pg- followed by a UUID. The test physically stops and starts this cluster. Never share it with another fixture or application. The restart check validates the temporary directory, PID file and port.

## Failure boundaries

1. Event, Detection job and eligible correlation job commit together. Failed enqueue is retryable. A discarded response and identical replay preserve producer identity and the original rule pin.
2. Controlled child termination after claim or evaluation leaves leased work. Expiration permits another token to claim it. Termination after commit leaves a single finding. An expired worker cannot finalize even if it has already attempted an insert. The transaction rolls back partial evidence.
3. The physical restart test commits a separate no-match before stopping PostgreSQL. It forces an unavailable completion on another job, restarts, rejects the stale token and completes the reclaimed job. A delayed candidate then arrives for the pre-restart no-match. Its acknowledgment is discarded and replayed. Exactly one generation-one finding survives and the original job remains unchanged. The existing 120-second reconciliation horizon still applies.
4. Concurrent links and Alert transitions use revisions. Mandatory activity failures leave no successful mutation. See [security review](investigation-security-review.md).

## Development observations

The combined run passed 15 scheduling, 9 case and 12 Detection scheduling tests. The measured restart through correlation recovery took 31.62 seconds including client reconnection and lease recovery. A separate Release agent restart recovered 24 protected records, six per family, draining in 417 ms. Another 16 records survived a 35.56-second database interruption with two failed batches and zero premature successes. All 40 persisted and none remained pending. These intervals include fixture overhead and are not recovery objectives.

The [performance baseline](correlation-performance.md) separates synthetic traffic and native measurements. Neither replay nor correlation can recover a missed collector observation.

## Native smoke

The Windows host ran `node --test backend/test/connectivity.integration.test.js` through provisionFixtures with GUARDIAN_CONNECTIVITY_TEST_DATABASE_URL and the GUARDIAN_ flags COLLECTOR_FIXTURE, NETWORK_FIXTURE, DETECTION_NATIVE_FIXTURE, CORRELATION_NATIVE_FIXTURE, SECURITY_FIXTURE and SECURITY_AGENT_UAC set to 1. Use the [authorized policy procedure](windows-security-collector.md) only with fresh permission. A separate UAC helper checked No Auditing, enabled Process Creation Success, and restored and verified No Auditing in finally. Only that helper and the scoped Security fixture agent were elevated.

The single end-to-end test passed. Chromium displayed actual held process, temporary file, loopback network and Security evidence. Security 4688 v2 and WMI produced a limited LOW association at −1,818 ms. Two Security records retained exact IDs and four Detections without replay duplication. The snapshot association with loopback TCP and a UDP binding measured +58 ms each at LOW confidence. UDP established no remote peer. The earlier outside-window result in [quality verification](correlation-quality.md) remains relevant. Neither timing nor PID proves identity.
