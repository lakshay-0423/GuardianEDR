# Detection scheduling and recovery

Prompt 34 connects normalized telemetry to the [deterministic evaluator](detection-rule-evaluator.md). It runs inside the existing backend and uses one PostgreSQL database. Deployment starts with both scheduling and the worker disabled. No rule definitions are seeded or activated by the application.

## Ingestion boundary and policy

The existing R5 authorization transaction locks the endpoint and verifies the current agent session. With scheduling enabled, ingestion resolves the effective policy once per request or batch. For each newly inserted eligible normalized Event, it records a job referencing the Event's database ID, its trusted endpoint, and the selected sealed policy revision. Event inserts and a single bulk job insert commit together. The API sends accepted and duplicate acknowledgments after commit. A failed required enqueue rolls back the entire request transaction and returns a retryable server failure. R10 keeps unacknowledged records. An evaluator failure occurs later and leaves committed Event acknowledgments intact.

The job has a unique `(eventId, policyRevisionId)` and a partial unique index that permits only one automatic job per Event. Identical delivery replay verifies existing contents and creates no job. Conflicting producer content returns the existing per-item identity rejection or single-ingest conflict. Producer UUIDs remain endpoint-local. Legacy events, ownerless endpoints and old Events replayed after activation remain outside automatic scheduling. There is no startup scan or historical replay. Disable scheduling to pause new work and keep the worker enabled to drain committed work. Disabling only the worker while scheduling with an active policy allows backlog to grow.

Job evaluation uses its captured policy and checks the source endpoint still has an owner. The worker reads at most 33 enabled category members by policy ID to enforce a 32-rule category limit. The existing policy/version keys index that lookup. It filters applicable types, schema versions and sources before compiling selected definitions. A category exceeding the limit fails with `INVALID_POLICY`. With no matching rules, a scheduled job completes with zero counts. Prompt 41 adds [owner policy precedence](detection-policy-authorization.md), including disabled owner revisions and future scheduling suppression when an owner has zero enabled rules. Historical replay remains outside this workflow.

## Lifecycle and concurrency

The server starts an optional polling loop. Each cycle sweeps a bounded set of expired leases and claims up to the smaller of claim batch size and concurrency. Claims use ordered PostgreSQL `FOR UPDATE SKIP LOCKED`, database timestamps, a new per-claim UUID token, and an incremented attempt count. The claim commits before the worker reads and evaluates the Event and policy. Execution yields between rules to keep HTTP responsive. A stalled process cannot block another process from claiming an eligible job once its lease expires.

Evaluation produces a plan for the whole Event. Matches become `Detection` rows. No-match and indeterminate counts remain separate on the completed job. Out-of-scope rules produce no rows or counts. A permanent validation failure skips all writes for the plan. Finalization locks the job, checks the token and lease before writes, then checks the fence again when completing it. If the second check fails, it rolls back every result insert. The unique Event/rule-version/policy key is a second guard against duplicate Detection rows. No alerts are generated in this milestone.

Retryable failures attempt to record `TRANSIENT` with bounded exponential delay and jitter. A database outage may prevent recording the retry. The existing lease then expires and the sweep records `LEASE_EXPIRED`. Expired jobs return to RETRY after the base delay, unless attempts are exhausted. Permanent `INVALID_EVENT` and `INVALID_POLICY` outcomes and exhausted retries remain as FAILED with a completion timestamp, Event and policy references, and the attempt count. There is no public retry API. During shutdown the server stops future claims, drains in-flight work, and closes the database connection. The 5-second shutdown deadline bounds the wait. Unfinished jobs remain recoverable by lease expiry.

## Configuration and metrics

| Variable | Default | Meaning |
|---|---:|---|
| `DETECTION_SCHEDULING_ENABLED` | false | Schedule new normalized events when a global policy is active |
| `DETECTION_WORKER_ENABLED` | false | Process automatic jobs |
| `DETECTION_POLL_MS` | 1000 | Delay between cycles, 50–60,000 ms |
| `DETECTION_CLAIM_BATCH` | 4 | Maximum rows per sweep and upper bound per claim, 1–16 |
| `DETECTION_CONCURRENCY` | 2 | Maximum in-flight jobs per process, 1–8 |
| `DETECTION_LEASE_MS` | 30000 | Claim lifetime, 1,000–300,000 ms |
| `DETECTION_MAX_ATTEMPTS` | 5 | Attempt limit copied into new jobs, 1–20 |
| `DETECTION_BACKOFF_BASE_MS` | 500 | Initial retry cap and expired-lease delay |
| `DETECTION_BACKOFF_MAX_MS` | 30000 | Upper retry cap, at least the base |

The ready and lease indexes cover claim and recovery order. The additive outcome migration adds the indeterminate count and a partial pending-age index. Debug logging records committed job insert counts and duplicate scheduling prevented per ingestion request. Worker logs provide claimed, completed, expired, retry, terminal, stale, match, nonmatch, indeterminate, and bounded failure counts, with maximum evaluation and finalization duration per cycle. A periodic sample reports pending count capped at 1,000 and age of the oldest pending job. Logs omit event payloads, credentials and process paths. Retention and a production backlog SLA require separate decisions.

## Verification

- `node scripts/verify.cjs detection:scheduling` runs actual Express ingestion on loopback with disposable PostgreSQL. Controlled subprocesses are terminated after ingestion, after claim, after evaluation, and after commit. The test checks restart, a discarded acknowledgment, concurrent claims, stale fencing, terminal and retry state, and rollback after a forced result transaction failure.
- `node scripts/verify.cjs all` reruns detection schema and evaluator tests, database and authorization fixtures, Windows agent tests and Chromium.
- `node scripts/verify.cjs telemetry:contracts` verifies generated wire and evaluator contracts. `node scripts/verify.cjs telemetry:reliability` exercises protected-spool recovery, with the documented PostgreSQL fixture options enabling a physical database restart.
- `node scripts/verify.cjs detection:native` activates test-only rules in the Windows connectivity fixture's disposable database. It reconciles real scoped process, file and loopback network events after the fixture intentionally loses an acknowledgment. The [process basename indicator](detection-rules/process.md) matches only fixture starts, the [file rename indicator](detection-rules/file.md) matches the configured pair, and [network indicators](detection-rules/network.md) match scoped listeners and a held TCP connection. This mode leaves the Security audit configuration untouched.

In Prompt 34, before switching the process fixture to the start-only indicator, the native run reconciled 11 distinct Event IDs with 11 completed jobs and 11 Detection rows, with zero alerts. Eight protected records totaling 5,392 bytes survived restart and replay.

The scheduling performance workload uses synthetic normalized events. In the final Windows regression run, the 40-event warmed profiles took 95.7 ms with scheduling off and 119.1 ms with it on, about 418 and 336 events/s respectively. The second profile took 23.4 ms longer in this sample. The peak was 40 deliberately pending jobs. Two subprocesses drained it in 1.22 s including process startup, about 33 jobs/s over that window. The disposable database had 6 connections before worker startup and a sampled peak of 10. The workers used 374–468 ms of process CPU each, including startup, and ended at roughly 77–78 MiB RSS each. This one local comparison includes HTTP and database effects and does not isolate sustained scheduling cost. Native coverage is measured separately and production capacity remains unverified.
