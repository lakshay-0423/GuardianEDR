# Telemetry development measurements

The harness separates native coverage, synthetic Release agent delivery, authenticated backend-only ingestion, and Chromium. Workloads use disposable PostgreSQL, synthetic users, loopback, and temporary DPAPI storage. The Release harness calls production `TrySubmit`, the spool, the batch client, and the R5 credential manager. The metrics are a development baseline for this host.

## Environment and method

Windows build 26300, Intel Core Ultra 5 125H with 18 logical processors, 16.77 GB RAM, Node 24.13.0, .NET SDK 8.0.423 with runtime 8.0.29, PostgreSQL 18.4, Prisma 6.19.1, and a Vite production build. Storage free space observed during the work was 338.67 GB. Storage media was not verified. Performance and database processes ran unelevated. The Release workload uses default queue, quota, batch, and retry settings. It disables native collectors to keep the synthetic rates reproducible. Actual native collector tests use the existing Debug fixture.

Short profiles target 5/s for 10 seconds, 25/s for 12 seconds, 100/s for 12 seconds, and a 500-event unpaced burst. This is a bounded baseline with clear saturation evidence. The default executable profiles use 60, 120, and 120 seconds, and the optional synthetic soak runs 3–15 one-minute windows at 5/s. Timings use monotonic clocks for duration and wall-clock Windows occurrence versus PostgreSQL creation for delivery latency. Peak queue is sampled after admissions. Filesystem spool counts are sampled once per second and may miss an instantaneous peak. Ten-sample latency summaries deliberately omit tail percentiles.

Run `node scripts/verify.cjs telemetry:performance` with the [disposable fixture setup](testing.md). Set `GUARDIAN_TELEMETRY_PROFILE=soak` and `GUARDIAN_TELEMETRY_SOAK_MINUTES=15` for the extended synthetic run. The native measurements use a separate disposable database and the [native fixture prerequisites](windows-security-collector.md).

The 10.03-second idle reliability sample measured a 36.2 MiB agent working set, 9.9 MiB private memory, 15 threads, 256 handles, and 31 ms of CPU time. Backend RSS was 77.0 MiB with 20.8 MiB heap used and 203 ms of CPU time. Queue and spool had zero work. CPU values here are process CPU duration over the measurement window.

## Recovery

An abrupt exit after durable acceptance retained 24 records totaling 14,736 protected bytes. The reopened worker acknowledged every original UUID, six per family, with no pending record. Drain was observed in 414 ms after restoration in this run. A physical restart of the disposable database retained 16 further observations and produced one failed batch with zero premature successes. All 16 original IDs persisted after the restart and the spool emptied. The stop-to-ready window was 32.1 seconds, including deliberate outage verification. The post-start poll first observed recovery in 8 ms. These are observation boundaries and include retry and polling effects.

The final `telemetry:reliability` rerun also exited 0. It recovered the same counts of 24 and 16, with no premature success and no pending records. The respective recovery polls completed in 206 ms and 5.5 ms. These are measurements from separate runs.

## Short Release profiles

| Target | Generated | Queue rejected | Durably accepted and persisted | Total window | Drain after production | Peak queue / sampled spool | Occurrence-to-ingest median / p95 |
|---|---:|---:|---:|---:|---:|---:|---|
| 5/s | 50 | 0 | 50 | 11.58 s | 1.75 s | 1 / 11 | 1.07 s / unavailable |
| 25/s | 300 | 0 | 300 | 15.05 s | 3.06 s | 2 / 58 | 1.50 s / 2.64 s |
| 100/s | 1,200 | 0 | 1,200 | 51.75 s | 39.73 s | 5 / 950 | 21.58 s / 38.35 s |
| 500 unpaced | 500 | 371 | 129 | 6.54 s | 6.52 s | 128 / 129 | 4.18 s / 6.39 s |

Every admitted event persisted and finalized in these four windows. The burst rejected 371 of 500 submissions (74.2%) before durable acceptance. Producer and rejection counts were PROCESS 125/92, FILE 125/93, NETWORK 125/93, and WINDOWS_SECURITY 125/93. The 100/s profile persisted 300 of each family. That is an offered input rate. The backlog and drain time show that delivery did not keep pace during that window. There were zero storage failures, permanent rejections, or pending records. The worker completed six credential renewals during the benchmark. Its working set after the burst was 59.7 MiB and its private memory was 22.7 MiB.

The worker allows one in-flight batch of up to 50 events and defaults to a two-second flush delay. Those settings provide context for the observed backlog. The fixture did not profile DPAPI, PostgreSQL, or transport as an individual root cause. The backend-only sequential test measured 129, 489, 619 and 660 events/s at batch sizes 1, 10, 50 and 100, with median response times of 7.0, 20.6, 79.2 and 150.8 ms, respectively. Each size had ten samples. These are backend-only measurements. No throughput optimization was applied.

At the resulting synthetic dataset size, median HTTP query times were 10.9 ms global, 7.0 ms endpoint, 12.0 ms Security version, and 10.6 ms paginated UDP. The representative parameterized query used an owner index and an event sequential scan and sort, with 314 shared buffer hits and 4.49 ms execution. On the 40-row recovery fixture the planner used two index scans. These samples do not justify another index by themselves. Chromium rendered the first Security row in 327 ms, opened details in 106 ms, and paginated in 122 ms. One manual refresh made one event API request. The browser timings are single samples from persisted synthetic data.

## Native delivery

The independent Debug fixture delivered real process, file, and IPv4/IPv6 network observations through PostgreSQL and Chromium. It recovered eight protected records totaling 5,392 bytes across restart and lost acknowledgment, and observed final duplicate acknowledgment and drain in 205 ms from the second wait. Heartbeat resumed after transport recovery in 5.84 seconds from the fixture wait, and natural offline transition took 60.6 seconds in this scenario. Credential revocation stopped the agent and owner-authorized recovery restored the original endpoint.

The initial elevated Security diagnostic opened the channel and initialized and disposed the subscription. Effective Process Creation was **No Auditing**. The controlled 4688 was absent, so the standalone check ended with one synthetic pass and one native failure. The diagnostic left the policy unchanged. The authorized follow-up temporarily enabled Process Creation Success auditing for the controlled native fixtures.

In the follow-up, the standalone Security fixture passed both checks. It observed a matching live 4688 version 2 in 345 ms. The four-family workflow passed its single integration test using PostgreSQL and Chromium. It recovered nine protected records totaling 6,086 bytes across the transport outage, agent restarts, and deliberately lost acknowledgment. The final duplicate acknowledgment and empty spool were observed 1 ms into the final poll, after the restarted worker became ready. Heartbeat recovery was observed in 7.91 seconds and the natural offline transition in 61.0 seconds. Chromium rendered the first native Security row in 237.0 ms and opened its details in 116.1 ms. The separate mixed-data pagination sample took 74.3 ms. These are single observations. The standalone and integration commands exited 0 and the elevated runner verified restoration to **No Auditing**.

The benchmark did not separately measure native parser CPU, database process CPU, browser memory, or a host-wide idle profile with all collectors enabled. It measured Release synthetic delivery and bounded Debug native playback separately. The synthetic phase has no heartbeat worker. Heartbeat, credential revocation, owner recovery, and actual browser isolation were checked in the independent native fixture. Electrical power loss and production capacity remain outside this development baseline.

## Five-minute delivery soak

Five paced windows produced and persisted **1,500 events**, 375 from each family, at a target of 5/s. The production windows plus drains lasted about 307 seconds. There were zero drops, storage failures, permanent rejections, or final pending records. The maximum sampled queue was one and maximum sampled spool was 11. Across the five post-drain samples, working set was approximately 56.7–60.8 MiB, private memory 20.8–24.3 MiB, with 15 threads and 330–335 handles. Median event latency per window ranged from 1.06 to 1.13 seconds. There were 20 successful credential renewals across the test. One browser refresh again made one event API request.

The initial development run was shortened to five minutes. The independent native fixture overlapped part of this soak on the same host. Backend-only throughput after the soak varied from the short baseline, measuring roughly 64–232 events/s across the same four sizes.

## Extended delivery soak

The first 15-minute attempt reconciled all 4,500 events and drained the spool. Its subsequent dashboard query returned HTTP 401 because the login used for the benchmark had aged beyond the default 15-minute dashboard access-token lifetime. The performance command exited 1. The harness now signs both fixture accounts in immediately before the owner and foreign queries and explicitly checks the HTTP response. This changes neither token lifetime nor delivery behavior.

The corrected command exited 0. Fifteen windows at a target of 5/s produced and persisted 4,500 events, 1,125 per family, over 917.6 seconds including drains. There were 59 successful credential renewals, zero duplicates, drops, storage failures or permanent rejections, and zero final pending records. The maximum sampled queue and spool held 2 and 11 records, respectively. Median occurrence-to-ingest latency per window was 1.05–1.10 seconds and the window p95 ranged from 1.95–2.01 seconds.

Across post-drain windows, the agent working set was 56.6–60.7 MiB and private memory was 20.6–23.5 MiB, with 13–15 threads and 334–349 handles. Backend RSS was 82.5–102.9 MiB. Measured CPU time during profile windows totaled 20.6 seconds for the agent and 13.9 seconds for the Node benchmark and backend process. Once running, the disposable workload had two database connections in every one-minute sample and the final footprint was 12.15 MiB. Dedicated regression checks briefly shared the host using a separate disposable cluster.

The post-soak backend-only samples ranged from about 68 to 492 events/s across the four batch sizes. Median event query samples ranged from 9.7 to 18.7 ms. Chromium first-row render, details, and next-page samples were 342, 108, and 124 ms, respectively, with one event query per manual refresh. This single-endpoint synthetic baseline leaves production capacity and longer endurance open.
