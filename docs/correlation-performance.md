# Investigation performance baseline

Windows 10.0.26300 x64, Core Ultra 5 125H, 18 logical CPUs, 16.77 GB RAM, Node 24.13.0, PostgreSQL 18.4, Release .NET 8 workload, local Chrome. Separate disposable loopback clusters shared this development host during testing. CPU, disk, browser and cache contention vary. These samples cannot predict production capacity.

Use the [recovery setup](correlation-reliability.md). Set GUARDIAN_CHROMIUM_CHANNEL to chrome. Run `node scripts/verify.cjs correlation:performance` for plans, worker matrix, authenticated reads and short protected-spool profiles. Run `node scripts/verify.cjs investigation:soak` separately for the default fifteen one-minute windows. Leave GUARDIAN_TELEMETRY_SOAK_MINUTES unset for acceptance. Run Prisma generation outside active Windows database tests to avoid a locked engine DLL.

## Worker matrix

Each profile submits 16 authenticated HTTP batches of six synthetic Events, 48 distinct PROCESS and Security pairs, candidate first, with two Detection loops. The disabled profile uses an unpinned owner. Enabled profiles run one or two single-claim loops polling at 100 ms with zero settle delay. Every profile completed 96 Detection jobs with 48 matching Detections. Both enabled profiles produced exactly 48 findings each with zero retry or failure. Time values are milliseconds, nearest-rank p50/p95 except batch p50/max.

| Correlation loops | Batch | Detection | Candidate read | Event to finding | Event to job finish | Jobs/s | Peak pending | Connections | CPU ms | RSS MB |
|---|---|---|---|---|---|---:|---:|---:|---:|---:|
| 0 | 49.6/67 | 1306/2905 | — | — | — | 0 | 0 | 4 | 2516 | 119 |
| 1 | 62.9/108 | 1761/2895 | 2.28/9.54 | 2934/5128 | 2941/5130 | 7.3 | 41 | 5 | 4171 | 141 |
| 2 | 35.6/62 | 1508/2890 | 2.28/6.49 | 1369/2480 | 1371/2483 | 14.8 | 39 | 6 | 2438 | 170 |

Each enabled row executed 48 candidate and 48 lifetime-context reads through Prisma. Context p50/p95 was 2.42/6.50 and 2.46/10.43 ms. Evaluation latency includes waiting, measured from the anchor database creation time to finding evaluatedAt. Job finish is the persisted finalization timestamp. Neither measures storage flush independently. Throughput covers submission through observed correlation drain. CPU covers the Node process through Detection drain. RSS, connections and queue peaks are sampled. Profile order, different owners and a short shared-host run preclude speedup claims.

## Query samples

On 30,000 generated Events, EXPLAIN ANALYZE selected Event_correlation_candidates_idx for one row in 0.264 ms. The ready query used CorrelationJob_owner_active_idx for 16 rows in 0.092 ms and expiration used CorrelationJob_expired_idx for four in 0.044 ms. The 10,000-row endpoint timeline used Event_endpointId_occurredAt_id_idx, 26 rows in 0.296 ms. A three-finding case returned five timeline rows in 1.042 ms. These are SQL samples, not whole HTTP latencies.

The separate 10,006-Event, 12-case database had one owned correlation finding. The bulk rows belong to a dedicated timeline endpoint. Authenticated read samples use a small linked case and endpoint. Across 25 sequential reads each, p50/p95 ms were cases 5.52/8.13, detail 5.94/16.91, findings 7.44/15.67, activity 9.60/13.45, notes 8.87/10.94, summary 6.16/9.09, case timeline 9.41/22.02 and endpoint timeline 7.24/10.09.

The measured candidate and endpoint paths used indexes. Small-table sequential scans are reasonable. Timeline branches limit projection and deduplicate source UUIDs. Case service reads use bounded pages and relation projections without a per-entry fetch loop. Candidate payloads remain necessary for identity assessment. Aggregate counts can grow with retention. No additional index or production tuning was justified. A large active case population and skewed owner histories remain unmeasured.

## Agent admission

The short Detection-only comparison keeps the [Phase 6](detection-performance.md) durations to isolate spool pressure. Secondary traffic adds 16 Events. The primary offered 2,050, admitted and persisted 1,679, rejected 371 before durable acceptance and drained to zero. All 1,695 jobs completed, producing 844 Detections and 840 Alerts.

| Profile | Offered | Durable and persisted | Peak sampled spool | Drain seconds |
|---|---:|---:|---:|---:|
| 5/s, 10 s | 50 | 50 | 10 | 1.50 |
| 25/s, 12 s | 300 | 300 | 54 | 3.25 |
| 100/s, 12 s | 1200 | 1200 | 950 | 39.53 |
| Unpaced | 500 | 129 | 129 | 6.00 |

TD-012 remains open. Burst admission repeated the earlier 129/500 result. Phase 6 recorded 4,560 completed jobs, Detection and Alert p95 of 121 and 127 ms and 195–311 Detection jobs/s with four loops. Correlation throughput measures a different job and workload.

## Extended synthetic soak

Fifteen 60-second windows at 5/s took 920.84 seconds including drains. The protected agent offered, admitted, durably accepted and persisted 4,500 records, 1,125 per family. No drops, storage failures or pending records remained. A second owner added 60 authenticated HTTP Events outside the spool. Each window read case and endpoint timelines, checked foreign denial and renewed secondary access. The primary case accumulated 14 Alert links after creation. The fixture counted 73 successful renewal responses including probe traffic.

* All 4,560 Detection jobs completed with 2,265 Detections and 2,250 Alerts. Detection age p50/p95/p99 was 57/128/184 ms and Alert age 60/135/191 ms. No retries, expired claims, terminal outcomes or polling errors were reported.
* One owner pinned process-security-start v1 with 250 ms settlement and a two-slot worker. All 1,125 anchors and 649 follow-ups completed without retry. No findings were produced. Repeated synthetic process observations gave indeterminate outcomes in the live sample. This exercises ambiguous coverage and queue drain. Use the distinct positive pairs above to assess finding persistence and duplicate protection.
* Per-window p95 server batch handling ranged from 30.2 to 116.8 ms. Occurrence-to-storage p95 ranged from 1,943 to 2,033 ms. These include different parts of the delivery path. Sampled maxima were one queued agent record, 11 spool records, 11 pending Detection jobs and 11 database connections. Node RSS reached 237 MB and agent working set 63.9 MB at window ends. Summed CPU was 139.38 s for Node and 16.17 s for the agent. The database occupied 26.26 MB before the browser probe.
* A separate four-Event browser probe produced three Alerts with one list request, 799 ms from newest Alert creation to visibility. Probe rows are excluded from the soak totals.

## Chromium

`node scripts/verify.cjs browser` used the real backend and disposable PostgreSQL. Single Playwright click-to-visible samples were 164 ms to a usable 22-case list, 138 ms to case detail, 214 ms to correlation supporting observations and 50 ms to endpoint timeline page two. Live hints produced zero automatic timeline reads while the page was held. Manual reconciliation issued one request. Account switching hid the previous owner's case and endpoint timelines. Browser automation overhead is included. These single samples do not establish tail latency.
