# Phase 6 implementation plan

Prompt 31 establishes the [architecture and repository audit](detection-engine-architecture.md). Existing Phase 5 collection, authentication, and durable delivery behavior forms the regression baseline.

| Prompt | Deliverable | Dependencies and acceptance gate |
|---|---|---|
| 32 | Detection rule schema and database models | Prompt 31. Add strict rule definitions, immutable versions, policy revision, job and detection models. Establish endpoint-pair constraints and a reviewed alert mismatch rollout. Verify fresh and populated disposable migrations, legacy compatibility, and uniqueness with real PostgreSQL. Keep scheduling off. |
| 33 | Deterministic evaluator | 32. Implement pure typed predicates, contract dispatch, null handling, evidence extraction and complexity limits. Prove repeatability, fail-closed semantics, and rejection of unsupported input using synthetic cases. |
| 34 | Reliable scheduling and event integration | 32–33. Add transactional jobs and the leased worker behind an explicit gate. Verify R10 acknowledgment semantics, concurrent claims, stale fencing, restarts, graceful drain, and bounded retries. |
| 35 | Process detection rules | 33–34. Use source-aware observed process fields and fixtures with absent optional data. Verify benign lookalikes and document short-lived and PID limits. |
| 36 | File detection rules | 33–34. Use operation and path context, including rename and missing size. Verify path semantics and false positives. |
| 37 | Network detection rules | 33–34. Cover address family, protocol and observed kind constraints. Verify null peer/direction, port and state semantics, and legitimate local traffic. |
| 38 | Windows Security 4688 detection rules | 33–34. Use typed 4688 fields and version-aware optional creator data. Verify synthetic version coverage and a separately authorized native fixture where practical. |
| 39 | Alert generation and deduplication | 32, 34–38. Validate the endpoint integrity migration before exposing evidence. Use one generated Alert per Detection, with atomic job completion and owner-scoped post-commit publication. Verify concurrent and lost-response replay. |
| 40 | Severity, evidence and explainability | 35–39. Review severity and confidence independently. Verify deterministic explanations, safe evidence projection, and understandable outcomes for ambiguous fixtures. |
| 41 | Rule management | 32, 40. Owner-scoped template configuration, synthetic preview, atomic activation, version history and audit. See [rule management](detection-rule-management.md). |
| 42 | Dashboard integration | 39–41. Add owner-scoped reads and investigation UI with bounded pagination, loading/error states, account switching, and REST recovery after missed refresh hints. |
| 43 | Accuracy testing | 35–42. Document benign, ambiguous, and expected matches across supported sources. Measure false positives against labeled fixtures and record coverage gaps. |
| 44 | Reliability and performance testing | 34, 39–43. Test crashes, lease expiry, retry exhaustion, multi-worker contention, storage pressure, and measured effects on ingestion and heartbeats. Exercise bounded replay and operational recovery. |
| 45 | Final acceptance | 32–44. Run general, contract, database, browser, and applicable native regressions. Reconcile detections and alerts, document supported capacity and known limits, and close or explicitly defer open risks. |

The [Phase 6 acceptance record](phase-6-completion.md) tracks the delivered milestones and [Phase 7 plan](phase-7-plan.md) contains the planning handoff. Keep existing alert rows and source history intact until reviewed migration checks establish the treatment of any mismatches. Keep correlation and alert lifecycle expansion for Phase 7, endpoint response for Phase 8, and AI-assisted investigation for Phase 9.

## Prompt 31 baseline verification

On the Windows development host, `node scripts/verify.cjs all` passed 110 checks with exit 0 using restricted disposable PostgreSQL fixtures. Prisma validation and generation passed. The backend contributed 15 unit, 29 enrollment/upgrade, 10 REST authorization, 10 WebSocket and one Chromium integration check. Frontend and Windows agent checks contributed 19 and 26, respectively. `node scripts/verify.cjs telemetry:contracts` passed 14 generated envelopes and rejected 197 malformed variants with exit 0. These results verify the existing baseline. The proposed schema and worker behavior have implementation gates above.
