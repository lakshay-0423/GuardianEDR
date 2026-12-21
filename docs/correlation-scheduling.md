# Recoverable correlation scheduling

Scheduling and worker execution default to disabled. The scheduler is opt-in for explicitly named owners and registered immutable correlation rule versions. The worker can independently drain jobs that are already committed.

| Environment variable | Default | Meaning |
|---|---:|---|
| `CORRELATION_SCHEDULING_ENABLED` | false | Enqueue eligible newly accepted normalized observations. |
| `CORRELATION_WORKER_ENABLED` | false | Claim and execute committed jobs. |
| `CORRELATION_OWNER_VERSIONS` | empty | Comma-separated `ownerUUID:ruleVersionUUID` assignments, up to eight distinct pairs. IDs are trusted deployment configuration. |
| `CORRELATION_POLL_MS` | 1000 | Worker poll interval, 100–60,000 ms. |
| `CORRELATION_CONCURRENCY` | 1 | One or two concurrent jobs per backend. |
| `CORRELATION_LEASE_MS` | 30000 | Claim duration, 1,000–300,000 ms. |
| `CORRELATION_SETTLE_MS` | 2000 | Grace period of 0–30,000 ms after the later of receipt or the anchor's occurrence-window end. |
| `CORRELATION_OWNER_PENDING_LIMIT` | 1024 | Outstanding jobs per owner, including pending, retry, and processing. Configured range 100–2,048. It must accommodate one maximum-size telemetry batch at the configured rule fan-out. |

## Ingestion, history and pinning

After current agent authorization, ingestion resolves the owner's configured immutable versions. Only new normalized Events matching an anchor category and type generate jobs. Events, eligible Detection jobs, and eligible Correlation jobs commit together before acknowledgment. Matching Detection and Correlation jobs can execute independently. A correlation finding keeps Event references, through which the original single-Event Detection results remain associated. The evaluator has no Detection-status dependency or Detection predicate.

The scheduler serializes admission for one owner across endpoints. It rejects a full owner backlog with HTTP 503, rolling back the entire transaction so the agent can retry. A failed enqueue also rolls back Event and Detection job persistence. Duplicate or conflicting telemetry keeps the original outcome and does not enqueue again. Legacy and previously committed Events receive no new jobs through activation or delivery replay.

Updating the deployment assignments changes only future enqueue. Earlier jobs keep their original rule version. The settle period increases the opportunity for candidate delivery before the first claim. Evaluation views the committed database at each attempt. There is no retroactive requeue of completed jobs for later-arriving candidates, and this milestone does not establish a late-arrival watermark. Candidate rows with earlier occurrence timestamps can still be used when they are visible in the evaluator's snapshot.

## Worker and failure handling

The worker sweeps at most eight expired leases per cycle, claims only immediately runnable work with PostgreSQL `FOR UPDATE SKIP LOCKED`, and issues a new UUID fence per claim. Correlation reads use a short repeatable-read transaction. Deterministic evaluation happens after the read transaction closes. Each backend yields before running jobs and closes its polling loop on shutdown. In-flight jobs drain under the existing five-second backend shutdown deadline. Work left behind can be reclaimed on lease expiry.

| Outcome | Handling |
|---|---|
| Transient infrastructure or write failure | Retry with exponential backoff and jitter. An unavailable failure write leaves the lease for recovery. |
| Temporarily empty eligible candidate slice | Retry with `CANDIDATE_UNAVAILABLE`; this is not stored as a negative result. |
| Expired lease | Recover to retry with jitter unless the attempt budget is exhausted. |
| Invalid rule or persisted input | Fail with `INVALID_RULE` or `INVALID_ANCHOR`. |
| Candidate or context cap reached | Fail with `CANDIDATE_LIMIT` without partial findings. |
| Exhausted retries | Fail with `RETRIES_EXHAUSTED`. |
| Bounded evaluation result | Persist the sanitized outcome and counts, with immutable evidence for eligible matches. An indeterminate evaluation can complete when the issue is missing or ambiguous identity rather than temporary availability. |

The fixed attempt budget is five. Retry jitter samples between half and all of a 500 ms exponentially growing cap, with a 30-second ceiling. Worker logs report bounded pending and failed samples and sanitized per-cycle counters. There is no public retry or requeue endpoint.

## Atomic writing and resource bounds

The finalization transaction locks the job using the per-claim fence, inserts canonical findings and their bounded evidence, and writes completion. It checks continued lease validity after the writes and rolls back if the lease is stale. A replay can only preserve the existing pair identity. Original Events, Detections, and Alerts retain their own state. Findings have no separate publication callback.

Concurrency and bounded database windows limit claim and evaluation pressure. Heartbeat, credentials, Detection, and dashboard requests continue through the existing server and pool. The owner admission cap bounds live job accumulation, while terminal history still requires a retention policy. The added partial indexes support active owner admission and capped failed-state sampling.

## Verification

Run `node scripts/verify.cjs correlation:scheduling`, `node scripts/verify.cjs detection:reliability`, `node scripts/verify.cjs detection:scheduling`, `node scripts/verify.cjs telemetry:contracts`, and `node scripts/verify.cjs all` against disposable fixture databases. Physical restart requires the existing explicit `GUARDIAN_PERF_RESTART_DIR` and `GUARDIAN_PERF_PG_CTL` setup. The restart fixture checks the temporary cluster path and postmaster port before operating. Hosted CI runs the rest of the correlation suite without stopping its PostgreSQL service.

The controlled performance profiles use either zero, one, or two Correlation workers and two active Detection execution slots. They submit 24 synthetic observations in four batches of six. The zero-worker profile uses an owner without a correlation assignment. HTTP, both worker loops, and measurements run in a shared Node fixture process, so CPU and RSS are process totals. Database connection counts and live backlog are sampled. These profiles measure local behavior without establishing production capacity or fairness.

The standalone Windows x64 fixture ran on Node 24.13.0 and PostgreSQL 18.4. Each profile cleared earlier Detection work before measurement and verified 24 completed Detection jobs for its own observations.

| Correlation workers | Batch latency range | Correlation jobs/s | Peak pending | Peak DB connections | Node CPU | Peak RSS |
|---:|---:|---:|---:|---:|---:|---:|
| 0 | 20–91 ms | 0 | 0 | 4 | 219 ms | 106.3 MiB |
| 1 | 22–36 ms | 7.9 | 11 | 4 | 391 ms | 114.9 MiB |
| 2 | 20–30 ms | 16.1 | 12 | 5 | 515 ms | 115.8 MiB |

Both enabled profiles completed all 12 correlation jobs. After the last ingestion batch, the measured drains took 1,409 ms with one worker and 640 ms with two. The standalone physical PostgreSQL restart and Correlation recovery took 32,007 ms, including the controlled restart and lease recovery. The separate Detection reliability command retained and replayed all 16 outage observations with zero premature acknowledgments.
