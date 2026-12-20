# Phase 5 telemetry acceptance

## Milestone evidence

| Milestone | Reference | Coverage |
|---|---|---|
| R1–R3 | `1629a55`, `80970f7`, `f0abf81` | Single-use enrollment, ownership boundaries, and authenticated owner-scoped WebSockets |
| R4–R7 | `49fa978`, `ed33d06`, `c9a261a`, `7fff82c` | Fixture verification, credential lifecycle, heartbeat ordering, and Windows-to-backend connectivity |
| R8–R10 | `86c4a45`, `1738641`, `de801d5` | Native collectors, versioned contracts, and shared protected delivery |
| 21–22 | `94f8b89`, `1e57a16` | File ingestion and investigation |
| 23–25 | `e81fecb`, `af6f972`, `a4bf5ec` | Windows network collection, ingestion, and investigation |
| 26–28 | `6804407`, `4951def`, `a36bb9e` | Native Security 4688, ingestion, and investigation |
| 29 | `5ceadef` | Four-family normalization, owner reads, native Windows delivery, and browser isolation |
| 30 | [Performance](telemetry-performance.md) and [reliability](telemetry-reliability.md) | Fifteen-minute Release soak, abrupt worker exit, disposable PostgreSQL restart, native four-family delivery and replay, owner-scoped Chromium, and audit policy restoration verified. |

The shared agent pipeline normalizes four families before bounded memory admission, DPAPI storage, authenticated batching, and immutable PostgreSQL persistence. PostgreSQL owns endpoint association, ingest time and the deduplication key. Investigation views use owner-scoped pagination. See the [contracts](telemetry-contracts.md), [reliability boundaries](telemetry-reliability.md), and [measured baseline](telemetry-performance.md).

The final `node scripts/verify.cjs all` rerun passed 110 checks with exit 0, including Prisma validation and generation, frontend lint and build, and the Windows agent build. `node scripts/verify.cjs telemetry:contracts` passed 14 generated envelopes and rejected 197 malformed variants with exit 0. `node scripts/verify.cjs telemetry:reliability` verified 24 recovered records after worker termination and 16 after a disposable PostgreSQL restart with exit 0. The final native collector and integration checks also passed with exit 0. The authorized follow-up updated the benchmark's login handling and documentation. Delivery and collector code were unchanged during the follow-up.

## Technical debt and readiness

| Debt | Evidence and operational impact | Priority and next evidence |
|---|---|---|
| TD-001 WMI short-lived activity | The original run and the December 20, 2026 Prompt 43-F1 standalone WMI rerun each captured 1/1 held starts and 1/1 held terminations, and 0/3 short-lived starts and 0/3 short-lived terminations. The rerun verified both native subscriptions with fallback off. | High for short-lived detections. Evaluate alternate provider coverage before claiming it. |
| TD-002 PID reuse | Process IDs and snapshot timing are insufficient as global correlation keys. | High for correlation. Use endpoint and source time and validate stronger identity. |
| TD-003 watcher overflow | File watcher gaps are possible and historical reconciliation is incomplete. | High for gap recovery. Add bounded reconciliation and injected-error checks. |
| TD-004 production TLS and proxy | Development verification uses loopback HTTP. | Production gate. Verify the actual certificate and trusted proxy deployment. |
| TD-005 WebSocket scale | Current session state is instance-local. | Production gate for multi-instance topology. Verify the target deployment. |
| TD-006 sustained production capacity | Development measurements expose batch and admission limits. | Production gate. Measure realistic hardware, tenant distributions, and concurrent endpoints. |
| TD-007 power-loss consistency | Flush, rename, and process-crash tests do not establish electrical power-loss behavior. | Production gate where required. Run appropriate filesystem crash tests. |
| TD-008 retention and lifecycle | Protected agent retention exists. Deployment-side lifecycle policy needs validation. | Production gate. Define database retention, export and deletion requirements. |
| TD-009 Security event scope | The collector supports Windows Security event 4688 only. | High for detections that need other audit event IDs. |
| TD-010 Security replay | No persistent Security log bookmark or historical replay. | High for collection gaps during agent downtime. |
| TD-011 Security prerequisites | The collector requires effective process creation auditing and Security channel read access. | High for deployment. Verify effective policy and worker access on representative hosts. |
| TD-012 Burst rejection and delivery backlog | An unpaced burst rejected 371/500 submissions before durable acceptance (74.2%) with the queue at 128. At 100 events/s offered input the sampled spool reached 950 records and took 39.7 seconds to drain after production. | High for capacity planning. Profile the full pipeline under representative sustained and burst workloads before changing queue, flush, or batch settings. This limits production capacity claims. Prompt 44 repeated the same pre-durable rejection count with detection active, and all admitted records persisted. See the [detection baseline](detection-performance.md). |
| Network polling | Brief connections may be missed, and UDP binding does not provide peer metadata. | High for connection-lifecycle claims. Measure alternate provider coverage when justified. |

Phase 5 development acceptance is complete. Phase 6 can design scoped deterministic rules for observed process activity, file activity, network metadata, and Windows process creation audit records. Detection capabilities that depend on comprehensive process visibility, reliable short-lived process capture, authentication failures, privileged sessions, account management, or wider audit coverage need separate collector validation or new coverage first. Production readiness still requires multi-endpoint capacity, disaster recovery, long-term endurance, tamper resistance, and production authorization and transport validation.

The [Phase 6 acceptance record](phase-6-completion.md#technical-debt-and-verification-boundaries) carries these identifiers forward with their detection and correlation impact.
