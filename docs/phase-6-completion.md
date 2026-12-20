# Phase 6 development acceptance

Phase 6 covers owner-scoped, opt-in, deterministic single-Event evaluation. This record separates production code review, disposable regression evidence, native fixture results and deployment prerequisites.

## Milestones

| Prompt | Commit | Implementation location | Verification and scope | Hosted prerequisite |
|---|---|---|---|---|
| 31 | 9d9676a | `docs/detection-engine-architecture.md`, `docs/phase-6-plan.md` | Architecture review and baseline regressions. Current behavior is summarized below. | [Passed](https://github.com/lakshay-0423/GuardianEDR/actions/runs/50059469580) |
| 32 | 0e663a9 | `backend/prisma/schema.prisma` and detection migrations | Fresh and populated migrations, immutable versions and sealed revisions, and invalid historical relationship rejection. | [Passed](https://github.com/lakshay-0423/GuardianEDR/actions/runs/50308780793) |
| 33 | 6b9946f | `detectionRule.validation.js` and `detectionRuleEvaluator.js` | Typed and nested predicate tests, source and schema scope checks, bounded evidence, and missing-field semantics. | [Passed](https://github.com/lakshay-0423/GuardianEDR/actions/runs/50310769471) |
| 34 | 829b88c | `telemetry.service.js`, `detectionQueue.service.js` and `detectionWorker.service.js` | Durable scheduling, discarded acknowledgment, concurrent claims, restart and stale fenced completion. | [Passed](https://github.com/lakshay-0423/GuardianEDR/actions/runs/50314499059) |
| 35 | 0ebee4e | `processDetectionRules.js` | Labeled 3-pattern corpus. Native basename match. Image-path and parent-child matching have synthetic verification and native enrichment observations. | [Passed](https://github.com/lakshay-0423/GuardianEDR/actions/runs/50317824778) |
| 36 | 2f60899 | `fileDetectionRules.js` | Labeled 3-pattern corpus. All patterns evaluated against persisted native watcher Events in P43. Scheduled rename Detection exercised natively. | [Passed](https://github.com/lakshay-0423/GuardianEDR/actions/runs/50347131438) |
| 37 | 51ed826 | `networkDetectionRules.js` | Labeled 3-pattern corpus. Native IPv4/IPv6 listener and loopback remote matches, plus a native UDP process-binding replay check. | [Passed](https://github.com/lakshay-0423/GuardianEDR/actions/runs/50351359029) |
| 38 | fc09bb5 | `securityDetectionRules.js` | Native v2 basename and creator-child matching. v0/v1 basename behavior verified with synthetic inputs. | [Passed](https://github.com/lakshay-0423/GuardianEDR/actions/runs/50499510990) |
| 39 | 86ff60c | `alert.service.js` and `detectionQueue.service.js` | Unique generated link, atomic finalization and replay, lifecycle state preservation, owner notification. | [Passed](https://github.com/lakshay-0423/GuardianEDR/actions/runs/50501868377) |
| 40 | 187575b | `detectionExplanation.js` and `ruleExplanationPolicy.js` | Bounded evidence and deterministic rationale per pattern, safe rendering and historical provenance tests. | [Passed](https://github.com/lakshay-0423/GuardianEDR/actions/runs/50504028310) |
| 41 | 91b9f16 | `ownerDetection.service.js` and `detection.routes.js` | Isolated configuration, synthetic preview, stale activation rejection, immutable history and policy pinning. | [Passed](https://github.com/lakshay-0423/GuardianEDR/actions/runs/50515683243) |
| 42 | 50cbe63 | `investigation.routes.js` and `InvestigationPage.jsx` | Real Chromium and PostgreSQL verify lists, filters, details and source links, safe rendering, refresh and account isolation. | [Passed](https://github.com/lakshay-0423/GuardianEDR/actions/runs/50588430309) |
| 43 | ee672d2 | `backend/test/detectionQuality.unit.test.js` | 23 checks covering 300 labeled evaluations. Elevated WMI captured 1/1 held start and termination, and 0/3 short-lived starts and terminations. | [Passed](https://github.com/lakshay-0423/GuardianEDR/actions/runs/50595645507) |
| 44 | 1fb389f | `backend/test/detectionPerformance.cjs` and `telemetryPerformance.cjs` | Recovery, browser probe, short matrix and a 15-window spool-backed soak with 4,560 completed jobs. | [Passed](https://github.com/lakshay-0423/GuardianEDR/actions/runs/50599480205) |

The rule inventory documents the exact prefix, current version 2 and historical version 1, supported coordinates, severity, confidence, and benign and missing-data limitations for all 11 patterns. All rules require explicit activation, with Alert eligibility set per pinned membership. [Rule inventory](detection-rules/README.md)

## Verification map

All commands are run from the repository root with `node scripts/verify.cjs`. P31 used `all` for its foundation baseline. P32 uses `detection` for fresh and populated integrity assertions. P33 and the rule libraries use `unit`. P34 and P41 exercise recovery, policy pinning and owner isolation through `detection:scheduling`. P35 through P38 use `detection:quality` and the isolated native fixture where applicable. P39 and P42 use `browser` for automatic Alert generation and real investigation, while P40 uses `unit` and `browser` for bounded evidence and historical presentation. P43 also recorded the elevated `collectors:wmi` measurement. P44 uses `detection:reliability`, `detection:performance` and `detection:soak`. The Phase 6 runner consolidates the ordinary checks, with native and performance approvals and environment gates kept separate.

## Current architecture and authorization

Agent authentication and an endpoint lock bind telemetry to the current owner. The same transaction selects a sealed effective policy and persists the normalized Event and its eligible automatic job. Active owner policy takes precedence, including an explicit disabled policy. The trusted deployment-level global policy can act as fallback. Ownerless Events have no automatic jobs. The worker claims with database time and a fencing token, evaluates pinned versions and atomically persists matched Detections, eligible Alerts, and completion. Post-commit WebSocket hints are bounded and owner-scoped. React reads authorized detail and source APIs for durable reconciliation.

Dashboard sessions, agent credentials and one-use enrollment tokens remain separate. Owner predicates cover rule versions, preview, revisions, audit history, Alert and Detection detail, linked Events and endpoint reads. Rule grammar uses allowed exact fields and operators with a bounded condition tree and output. Definitions are capped at 16 KiB, 64 condition nodes and five levels of nesting. Prototype traversal and disallowed keys fail validation. It executes typed comparisons without evaluating source text. The reviewed database queries use parameterized interpolations. Rule paths are compared as strings and do not open files. Preview uses a synthetic contract and makes no finding writes.

## Database and defaults

The detection foundation, worker-outcome, Alert-membership and owner-policy migrations enforce immutable versions, sealed membership, unique activation, same-endpoint Event and job references, unique Detection identity, and one Alert per linked Detection. Composite references prevent mismatched Detection, Event and endpoint provenance. Job claims use the ready and lease indexes. Read paths use endpoint/time and Alert status/severity indexes. Historical Events, Alerts, Detections, revisions and rule versions survive the populated migration fixtures. The intentionally inconsistent Alert fixture remains a preflight rejection case.

A fresh installation starts with scheduling and worker flags false. There are no shipped active test indicators. Owners must configure valid indicators in Detection Rules, optionally preview a synthetic Event, select enabled memberships and their Alert preferences, and activate explicitly. Operations must enable scheduling and worker settings in a reviewed environment. Ordinary owners cannot modify global policy. Security collection requires effective audit policy and access already established by the operator.

## Capability matrix

| Classification | Scope |
|---|---|
| SUPPORTED AND VERIFIED | Single-Event deterministic rules, PROCESS basename, FILE, NETWORK and Security 4688 indicators within documented source coverage, owner-scoped policies, recoverable scheduling, automatic opt-in Alerts, evidence, explanations, and investigation UI. |
| IMPLEMENTED BUT PARTIALLY VERIFIED | Process image-path and parent-child rules have synthetic matching coverage. Native optional-field enrichment varies. Security v0/v1 basename cases are synthetic. Other per-pattern native coverage is marked in the rule inventory. |
| NOT SUPPORTED | Authentication attack detection, arbitrary rule execution, collection beyond the documented sources, automated response, AI investigation. |
| DEFERRED | Expanded Alert lifecycle, correlation, related-observation grouping, incidents or cases, investigation timelines and assignment policy. |

## Scope and deployment prerequisites

Production rollout requires real database mismatch preflight and authorized backup/restore validation, actual PostgreSQL sizing and retention policy, TLS, trusted proxy and WebSocket topology checks, service identity and effective Windows audit/channel access, and representative resource and burst tests. The disposable preflight deliberately rejects a mismatched historical link. Deployment inspection must use restricted, read-only diagnostics. No rollout capacity or production readiness is inferred from local fixtures.

Quality results are indicator conformance. The binary fixtures had 82 true matches, 64 true nonmatches, zero false matches and zero missed matches. Twenty-two deliberately benign collisions matched as configured. Twenty-four cases were indeterminate, 66 out of scope and 64 invalid. Existing rule comparisons and historical evidence stay pinned. [Detection quality](detection-quality.md)
## Technical debt and verification boundaries

The following items stay open. They do not block acceptance of the bounded development scope after its fixture gates pass. TD-011 remains a native verification gate on hosts where the 4688 fixture runs.

| Item | Evidence and affected capability | Priority and mitigation | Follow-up |
|---|---|---|---|
| TD-001 | Elevated WMI missed 3/3 short-lived starts and terminations in P43-F1. | High for short-lived process coverage. Report source gaps explicitly. | Evaluate alternate providers within collector work. |
| TD-002 | Reusable PID and optional creator fields limit process identity. | High for correlation. Preserve Event, endpoint, and source provenance. | Phase 7 related-observation identity gates. |
| TD-003 | File watcher overflow and incomplete reconciliation can leave gaps. | High for gap recovery. Limit watched roots and disclose coalescing. | Bounded collector reconciliation work. |
| TD-004 | Development verification uses loopback HTTP. | Production gate. Validate actual TLS certificate and trusted proxy. | Deployment engineering. |
| TD-005 | Live WebSocket hints use instance-local state. | Production topology gate. Verify reconnect and REST reconciliation. | Validate deployment topology before scaling. |
| TD-006 | Local spool, job and latency measurements are bounded development samples. | Production gate. Profile representative hardware and owner mixes. | Operational capacity planning. |
| TD-007 | Controlled process and database restarts exercised recovery. | Deployment gate where required. Preserve protected spool and acknowledgments. | Evaluate filesystem power-loss guarantees separately. |
| TD-008 | Existing records and evidence are retained under current references. | Production lifecycle gate. Avoid destructive retention changes without an approved policy. | Model retention, export and deletion before rollout. |
| TD-009 | Windows Security collection covers event 4688. | High for other audit events. Document supported event versions. | Evaluate additional collection families separately. |
| TD-010 | Security watcher lacks durable bookmarks and historical replay. | High for downtime visibility. Document collection gaps. | Collector bookmark and replay milestone. |
| TD-011 | Native 4688 requires effective Success auditing and Security channel access. | High for deployment. Verify policy and access on the target host. | Deployment checks with least privilege. |
| TD-012 | The 500-event unpaced fixture rejected 371 before durable acceptance. | High for capacity. Reconcile admitted and persisted records separately. | Profile burst admission before tuning. |
| Network sampling and collector health | Short-lived tuples can disappear between samples. Heartbeat measures connectivity. | High for coverage interpretation. Surface general source limits. | Collector health and sampling instrumentation. |
| Partial native metadata coverage | Path and parent enrichment vary by source and condition. | Medium. Keep missing fields indeterminate and track synthetic coverage. | Targeted source enrichment verification. |

## Security and privacy review

The native fixture watches uniquely named processes, fixture-owned directories, and isolated loopback sockets. Its Security projection retains 4688 metadata and exact record identifiers. Audit and application logs remain out of the repository. Configuration history carries action and provenance references with bounded summaries. WebSocket hints contain no evidence payload. Test browser contexts are isolated and use ephemeral fixture accounts. The browser client stores dashboard tokens in localStorage and binds requests to the active client session. Same-origin script protection remains a deployment concern. The browser suite verifies logout, stale session isolation and foreign-detail rejection.
## Performance baseline and repeat smoke

Prompt 44 measured 15 one-minute protected-spool windows with 4,560 persisted Events and completed jobs, 2,265 Detections, 2,250 Alerts, and zero final pending, retry or failed work. The soak measured 121 ms Detection p95 and 127 ms Alert p95. The bounded development matrix measured worker concurrency, owner policy effects, relation sizes, and delivery cadence. See the [full baseline](detection-performance.md).

Prompt 45 repeated the seven-profile matrix and four short Windows-agent profiles. At 5/s and 25/s offered, 50/50 and 300/300 persisted. At 100/s offered under concurrent development-host verification, 567/1,200 persisted and the rest were rejected before durable admission. The unpaced burst persisted all 128 admitted records from 500 attempts. The 1,045 primary and 16 secondary Events reconciled to 1,061 completed jobs, 519 Detections, and 515 Alerts. The live Chromium probe produced three Alerts from four separately reconciled Events and exposed them with one list refresh, 914 ms after the newest Alert record timestamp. The earlier soak remains applicable because this milestone changes fixtures, verification entry points, and documentation.
## Final native and browser evidence

Two separately authenticated browser owners used a disposable PostgreSQL fixture and a Windows agent. Owner A enrolled the endpoint and verified heartbeat, created private rules through the dashboard API, previewed a matching Event and activated a sealed revision with Alert opt-in. The foreign owner could neither preview the first owner's rule nor activate that membership. The foreign owner configured a distinct private rule, and global activation stayed empty. The combined regression suite independently verifies pinned jobs during concurrent policy changes, owner-specific configuration, ownerless restrictions, account switching, and safe rendering.

| Family | Persisted native Events | Detections and Alerts | Observations |
|---|---:|---:|---|
| PROCESS | 4 | 2 and 2 | Two held starts and two terminations via native WMI. Both starts had image and parent enrichment. Only starts matched. |
| FILE | 5 | 1 and 1 | Create, modify, rename and delete operations produced five Events because modification was observed twice. The scheduled rename matched. |
| NETWORK | 5 | 4 and 4 | IPv4 and IPv6 listeners, both sides of a held loopback TCP connection, and a bound UDP observation. The remote TCP rule excluded the UDP Event. |
| WINDOWS_SECURITY | 2 | 4 and 4 | Two native v2 4688 records each matched the basename and creator-child rules. The unrelated creator was excluded. |
| **Total** | **16** | **11 and 11** | All 16 Event identities matched 16 completed jobs pinned to the same private sealed revision. |

The owner browser captured nine Alert hints and the foreign browser captured zero. Hints are best-effort refresh signals. Chromium verified persisted Alert details, condition evidence, immutable rule version and policy IDs, and source Event navigation in each family. It verified that the foreign owner received 404 for each sampled Alert, Detection and Event. The harness does not count every raw provider callback before normalization. Seventy-three explicitly identified pagination rows were inserted directly for browser coverage and excluded from native reconciliation.

Nine protected records survived the controlled outage and restarted spool. The deliberately lost acknowledgment was replayed and did not duplicate Events, jobs or Alerts. Effective Process Creation auditing was recorded as No Auditing, temporarily enabled to Success through standard UAC, and verified as No Auditing after each run. PostgreSQL, Express and Chromium ran without UAC elevation.

The first combined run counted direct browser pagination rows in the native total. The fixture now records their IDs separately and compares the exact native Event and completed-job identity sets. The ordinary build reran after the native process released its locked Debug executable.
## Final verification and decision

| Executed command | Result | Exit |
|---|---|---:|
| `node scripts/verify.cjs phase6` | 224 ordinary regression checks, 23 separately rerun quality checks, 14 valid telemetry envelopes and 197 malformed variants rejected. Ordinary checks include five real PostgreSQL Detection integrity cases and one Chromium investigation suite. | 0 |
| `node scripts/verify.cjs detection:reliability` | Protected-spool recovery and physical PostgreSQL restart, plus 12 scheduling and crash-recovery checks. | 0 |
| `node scripts/verify.cjs detection:performance` | Seven bounded matrix profiles, four short agent profiles and live Chromium Alert verification. | 0 |
| `node --test test/connectivity.integration.test.js` from `backend/` | One native four-family acceptance check with provisioned PostgreSQL, installed Chrome and explicit `GUARDIAN_PHASE6_ACCEPTANCE`, `GUARDIAN_DETECTION_NATIVE_FIXTURE`, `GUARDIAN_COLLECTOR_FIXTURE`, `GUARDIAN_NETWORK_FIXTURE`, `GUARDIAN_SECURITY_FIXTURE` and `GUARDIAN_SECURITY_AGENT_UAC` flags set to 1. This is the test invoked by `phase6:native` after its prerequisite build. | 0 |

The physical restart withheld successful acknowledgments for 16 protected Events, resumed them after restart, and reclaimed the interrupted job on attempt two. The stale attempt returned STALE, and the combined restart fixture reconciled 41 Events, 41 completed jobs, 21 Detections and 20 Alerts. The transport restart independently recovered all 24 previously protected Events.

The Prompt 44 soak and Prompt 43-F1 standalone short-lived WMI measurement were carried forward as evidence for unchanged production behavior. The repeat native run and short benchmark verified the affected end-to-end paths. Production database preflight, deployment capacity, and the open collection limitations remain explicit separate gates.

**Development classification — COMPLETE**, with the hosted Verification workflow on the acceptance commit as the final release check. Phase 7 is ready for the planning handoff, beginning with bounded Alert lifecycle transitions, activity history, and authorization tests. See the [Phase 7 sequence](phase-7-plan.md).
