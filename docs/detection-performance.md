# Detection performance

Prompt 44 measures the current pipeline with disposable loopback PostgreSQL, fixture-owned Windows resources, and synthetic telemetry. The historical P34 and Phase 5 figures remain local reference measurements. They used different clocks, workload sizes and admission paths. These results apply to the development fixtures.

## Reproduce

- `node scripts/verify.cjs detection:performance` runs the authenticated HTTP comparison and the short protected-spool profiles. The agent targets 5/s for 10 seconds, 25/s for 12 seconds, 100/s for 12 seconds, and then submits a 500-event unpaced burst. Short rates bound development-host load and isolate the sustained acceptance check in the soak.
- `node scripts/verify.cjs detection:soak` runs 15 one-minute windows at 5 offered events/s by default. Disposable fixture setup and drain time are outside the nominal offered interval.
- `node scripts/verify.cjs detection:reliability` runs the protected-spool restart, physical PostgreSQL restart, and the integration suite for Detection scheduling. Set `GUARDIAN_PERF_RESTART_DIR` and `GUARDIAN_PERF_PG_CTL` to the explicitly disposable loopback cluster and its PostgreSQL executable. The runner verifies the generated directory, postmaster directory and fixture port before stopping it.

Use the existing fixture control database and disposable provisioner. No ordinary application database is used. Use `GUARDIAN_CHROMIUM_CHANNEL=chrome` if the installed Chrome channel is needed.

## Method

The HTTP matrix compares disabled owner policy, an enabled rule with no active worker, one enabled rule with one worker, and all 11 patterns with one, two or four worker loops. A separate high-match profile enables Alerts and uses representative matching observations. The comparison warms each profile with 20 Events, then measures 500 Events in 25 batches. The disabled-owner case still exercises effective policy resolution. The general scheduling check separately measures the global scheduling switch off.

The Windows protected-spool workload builds the real worker in Release mode and replays its four controlled telemetry categories. The main owner enables all 11 patterns with Alert opt-in. A second owner has an independent one-rule policy and submits a small authenticated batch during each window. Its test token rotates through the existing renewal endpoint. The main owner's second activation runs while telemetry is offered. Main-owner and secondary-owner rows are reconciled independently with pinned memberships.

In the matrix, claim time is the measured duration of the database claim call. Claim-to-evaluation excludes result persistence. The finalization timer includes the duration of the commit call. Job age at claim uses stored server timestamps. Detection and Alert age uses Event persistence time and the recorded result time. Those timestamp differences approximate persistence latency. Browser visibility and publication are exercised in the real Chromium and WebSocket regression fixtures. Windows occurrence-to-ingestion timings remain a separate measure on this single host.

Each reported distribution includes sample size. The matrix reports p95 at 20 or more samples and p99 at 100 or more. Measurements of connections, resource usage and backlogs are sampled. The matrix records Node CPU and RSS for the fixture process hosting the backend and worker loops together. The scheduling test also records per-worker subprocess resources. No worker lease renewal is configured for this model. Expired work is recovered with a new fenced claim.
## Measured HTTP matrix

Environment was Windows build 10.0.26300 on an Intel Core Ultra 5 125H with 18 logical CPUs and 15.6 GiB RAM, Node 24.13.0, and PostgreSQL 18.4. The 500 measured Events in each profile were separate from the 20 warm-up Events. All 500 were accepted in each profile. Active profiles timed the full ingestion-and-drain interval, while the first two rows timed ingestion only.

| Profile | Worker loops | Pipeline ms | Events/s over measured interval | Batch p50/p95 ms | Sampled peak pending |
|---|---:|---:|---:|---:|---:|
| Owner policy disabled | 0 | 794 | 630 | 30.1 / 35.3 | 0 |
| One rule, scheduling only | 0 | 898 | 557 | 34.3 / 39.7 | 500 |
| One rule | 1 | 2,801 | 179 | 38.3 / 47.6 | 352 |
| All templates | 1 | 3,859 | 130 | 38.5 / 46.2 | 390 |
| All templates | 2 | 2,310 | 216 | 44.1 / 52.0 | 273 |
| All templates | 4 | 1,605 | 311 | 56.3 / 71.9 | 40 |
| All templates, high match and Alert opt-in | 4 | 2,678 | 187 | 44.5 / 53.0 | 404 |

With all eleven patterns and the same mixed Events, additional loops reduced job age and raised batch acknowledgment latency in the measured run. Claim age p95 fell from 2,738 ms to 1,095 ms to 107 ms. Per-job claim/evaluation/finalization p95 was 1.22/5.35/5.10 ms with one loop and 2.11/9.29/8.67 ms with four. In the high-match Alert profile, finalization p50/p95/p99 was 7.52/38.89/49.47 ms, with 500 measured jobs. Stored Detection and Alert ages at p95 were 1,463 and 1,467 ms respectively, each with 697 results including warm-up. The schedule-only backlog drained in 2.93 s after work began.

The high-match profile reconciled 520 Events, 520 completed jobs, 697 Detections and 697 Alerts including warm-up. Replay preserved the acknowledged lifecycle state. It handled 100 duplicate deliveries and one conflicting payload without creating additional work. Sampled connections reached nine, and combined process RSS was approximately 366 MiB at the end of the high-match profile.

The disposable matrix retained 3,640 Events across the seven profiles, including 140 warm-up Events. At its final sample, total relation storage including indexes was 2.27 MiB for Events, 1.99 MiB for jobs, 4.13 MiB for Detections and 0.48 MiB for Alerts. These are cumulative relation sizes for the shared disposable matrix, including internal relation overhead. Some soak activity was running on the host during the short matrix.
## Protected-spool profiles

The short agent profiles used the Release .NET 8 workload and the same production worker and protected spool as the soak. At 100 offered Events/s, all 1,200 Events persisted. The sampled spool reached 950 records and drained in 38.44 s after generation. The 50-record batch and two-second delivery cadence explain the backlog shape. At the sampled delivery point the Detection backlog stayed much smaller than the agent spool.

The unpaced burst offered 500 Events, durably accepted and persisted 129, and rejected 371 before durable acceptance. The memory queue reached 128 and the sampled spool reached 129. There were zero storage failures or permanent server rejections. The agent spool drained in 5.94 s and the final Detection drain took 214 ms. These observations preserve TD-012. Increasing producer-side admission alone would increase pressure on the spool and delivery path. No production tuning follows from these fixture measurements.
A read-only sample during concurrent soak traffic contained 2,916 primary-owner jobs and 40 secondary-owner jobs. Both sets had completed in that sample. Primary Event-to-completion p50/p95 was 58/129 ms and secondary p50/p95 was 38.5/76.5 ms. The secondary owner had a smaller rule set and batch volume. These observational samples cannot isolate the effect of contention or establish fairness. The primary jobs used sealed revisions 1 and 2 (300 and 2,616 jobs), and all 40 secondary jobs retained that owner's sealed revision 1.
The final rerun produced the following protected-agent results. Rates in the last column include both generation and drain time, so they describe end-to-end completion over each window.

| Offered profile | Offered | Durably accepted and persisted | Rejected before durability | Sampled spool peak | Agent drain | Achieved Events/s |
|---|---:|---:|---:|---:|---:|---:|
| 5/s | 50 | 50 | 0 | 10 | 1.70 s | 4.3 |
| 25/s | 300 | 300 | 0 | 53 | 2.99 s | 20.0 |
| 100/s | 1,200 | 1,200 | 0 | 950 | 40.61 s | 22.6 |
| Unpaced burst | 500 | 129 | 371 | 129 | 5.76 s | 21.0 |

The four main-owner windows plus 16 secondary-owner Events reconciled 1,695 completed jobs, 844 Detections and 840 Alerts. Detection age p50/p95/p99 was 231/415/476 ms with 844 samples. Alert age was 237/419/479 ms with 840 samples. The secondary policy produced four Detections with Alert generation disabled. There were no terminal jobs or exhausted leases in these measured windows.

Investigation requests ran against the short-profile dataset after drain, with 25 requests per endpoint. Detection list p50/p95 was 27.6/32.7 ms, Alert list 16.4/22.7 ms, Detection detail 6.8/10.8 ms, Alert detail 7.5/9.9 ms, and overview 7.6/14.6 ms. Chromium rendered its first Detection rows in 921 ms, opened condition evidence in 97 ms, and applied a two-row filter in 610 ms. During live ingestion, the separate four-Event browser probe yielded three Alerts, visible 787 ms after the latest Alert record timestamp. The authorized list made one refresh request. That timing includes notification, REST refresh, and browser rendering and uses the same development host clock.

The workload used .NET SDK 8.0.423 with Release net8.0-windows binaries. Platform-default delivery settings were retained. The tested bottleneck was pre-durable admission under burst and spool drain under sustained offered rates above the sender cadence. Detection workers drained the work they received.
A repeat with the same matrix configuration accepted every offered Event. Across the two local runs, the all-template rows measured 83–130 completed jobs/s with one loop, 128–216 with two, and 195–311 with four. Pending peaks were 387–390, 264–273, and 39–40 respectively. The directional effect was consistent. Timing varied across runs on the shared development host.
## Extended soak

Fifteen one-minute windows produced 4,500 primary-agent Events at a target of 5/s, with 60 additional secondary-owner Events. The measured windows took 921.28 s including individual drains. All 4,560 Events persisted. The primary agent achieved 4.88 persisted Events/s over generation and drains, and there were zero pre-durable rejections, storage failures, duplicate acknowledgments or permanent rejections in this run.

| Reconciliation | Total |
|---|---:|
| Persisted Events | 4,560 |
| Completed jobs | 4,560 |
| Detections | 2,265 |
| Alerts | 2,250 |
| Pending, processing, retry, failed | 0 each |
| Successful credential renewals | 74 |

The credential renewal counter includes one explicit secondary refresh per window. The sampled agent queue reached one and the spool reached 11 records. The largest sampled pending detection backlog was 10 jobs and the peak sampled database connection count was 10. Primary policy activation during the second window took 27.4 ms. No job retried, expired or failed. The separate outage fixture exercises recovery.

Detection age had p50/p95/p99 of 55/121/160 ms across 2,265 results. Alert age had 60/127/169 ms across 2,250 results. Across windows, HTTP batch acknowledgment p95 ranged from 25.6 to 101.6 ms and occurrence-to-ingestion p95 ranged from 1.94 to 2.03 s. Window-end samples reached approximately 218 MiB combined backend and in-process worker RSS and 62 MiB agent working set. Summed CPU time across windows was 120.61 seconds for the backend and in-process workers and 19.75 seconds for the agent. These figures are process CPU times, not host-wide utilization.

At reconciliation, the database occupied 21,395,135 bytes. Total relation sizes were 3,260,416 bytes for Events, 2,105,344 for jobs, 4,947,968 for Detections and 1,253,376 for Alerts. Of those, index sizes were 1,449,984, 1,228,800, 770,048 and 458,752 bytes, respectively. The fixture used the existing indexes. Neither retention scaling nor larger production datasets were certified.
The separate warmed 40-Event integration check measured 71.97 ms with the global scheduling flag off and 85.89 ms with it on. Two actual worker subprocesses drained the 40-job backlog in 1.35 s including startup. Their individual CPU totals were approximately 484 ms and 469 ms, and both ended around 81 MiB RSS. The disposable database had six connections before worker startup and a sampled peak of ten. This small warmed comparison measures a different boundary from the sustained agent workload.
The full regression captured representative PostgreSQL plans in the smaller Chromium fixture. The Detection list used the owner lookup and the Detection endpoint/evaluation-time index, the status-filtered Alert list used its status/severity/time index, and the category aggregate used Event endpoint/ID and Detection event/version/revision indexes. No additional indexes were justified by these samples.
