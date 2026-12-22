# Phase 7 development acceptance

Guardian EDR, 22 December 2026. Scope covers owner-scoped investigation, bounded association and analyst history. The release boundary excludes endpoint response. See the [planning handoff](phase-8-plan.md).

## Milestones

Each run below succeeded for the exact commit on main. The final regression suites exercise the implementations together. Run IDs refer to GitHub Actions under lakshay-0423/GuardianEDR.

| Prompt | Commit | Run | Implementation and verification | Status |
|---|---|---|---|---|
|46|404f817|50625724167|Alert status revision, transition graph, races and replay|COMPLETE|
|47|4fe1ced|50627178753|Typed activity sequence, creation replay, mutation guards and rollback|COMPLETE|
|48|8bcfc1f|50629032959|Note and disposition APIs, separate revisions, inert rendering|COMPLETE|
|49|7c9c12e|50768689997|observationIdentity.service.js, PID collision and missing lifetime checks|COMPLETE|
|50|eff5ac2|50771747515|Prisma correlation models, populated upgrade and composite foreign keys|COMPLETE|
|51|d7f6145|50775376670|correlationEvaluator and scoped candidate queries, boundaries and overflow|COMPLETE|
|52|0a58972|50779710531|Transactional enqueue, expiring claims and controlled process crashes|COMPLETE|
|53|dd87caf|50824294198|crossFamilyCorrelationRules, registered templates and native observations|COMPLETE|
|54|a0b55d7|50829451706|Canonical pair uniqueness, overlapping windows and late replay|COMPLETE|
|55|4ae8f07|50833864802|investigationCase.service.js, concurrent links and failed audit rollback|COMPLETE|
|56|5f028f4|50849385885|Endpoint and case cursors, shared Event deduplication and isolation|COMPLETE|
|57|aa2cbb3|50858022947|CasesPage and CorrelationFindingsPage, Chromium navigation and account switch|COMPLETE|
|58|890c961|50994602217|correlationQuality fixture, 45 scenarios plus four checks|COMPLETE|
|59|765c7cf|51000190743|Physical restart, protected spool, worker matrix and fifteen-window soak|COMPLETE|

## Architecture and contracts

The Windows agent sends normalized, UUID-addressed telemetry through the protected spool and authenticated REST ingestion. PostgreSQL commits Event and eligible work together. Detection and correlation run independently. Eligible Detection matches can create Alerts. Correlation compares observations directly. Analyst-created cases can link all three finding kinds on one owned endpoint. A link carries no automatic severity or causal inference.

The Prisma inventory includes User, Endpoint and Event, DetectionRule, DetectionRuleVersion, DetectionPolicyRevision, DetectionPolicyRule, DetectionPolicyActivation, OwnerDetectionActivation, DetectionConfigurationAudit, DetectionJob and Detection. Alert, AlertStatusTransition and AlertNote preserve workflow history. CorrelationRule, CorrelationRuleVersion, CorrelationJob and CorrelationFinding store pinned versions and ordered evidence pairs. InvestigationCase, CaseFinding, CaseActivity and CaseNote preserve case history.

Dashboard routes below are relative to /api and require an active owner session.

| Resource | Operations |
|---|---|
| events, endpoints, detections, alerts, correlation-findings | GET lists and /:id details |
| alerts/:id | PATCH status or disposition, GET activity, GET and POST notes |
| cases | GET list and summary, POST creation, GET /:id |
| cases/:id | PATCH status, GET activity, GET and POST notes and findings, DELETE findings/:associationId |
| endpoints/:id/timeline and cases/:id/timeline | GET bounded cursor pages, default 24 hours and maximum 30 days |

Chromium supports filtering, triage, structured evidence, immutable rule provenance, association and unlinking, case notes, case status, timelines and original source navigation. A refresh hint never authorizes data access. Case and correlation pages cap lists at 50 rows and 100 pages.

OPEN Alerts can be acknowledged, resolved or dismissed. ACKNOWLEDGED can resolve or dismiss. RESOLVED can reopen and DISMISSED is terminal. Notes are append-only. Disposition is an independent assessment. ALERT_CREATED, STATUS_CHANGED, NOTE_ADDED and DISPOSITION_CHANGED share transactional history. Historical creation gaps remain unknown. Revision checks and request UUIDs govern concurrent edits and replay. Database triggers block ordinary history edits. Administrators retain privileged access. Case OPEN, IN_PROGRESS and CLOSED transitions leave Alert status unchanged.

## Association quality

Both shipped v1 templates are opt-in, LOW severity and LOW confidence. They emit POSSIBLY_SAME_PROCESS_INSTANCE on matching endpoint, PID and compatible basename subject to lifetime checks. process-security-start allows a two-second absolute distance from 4688. process-network-sample allows zero to five seconds after start. A UDP binding supplies no remote peer. No direction is inferred. File attribution and multi-Detection corroboration remain deferred.

PID alone is insufficient. Trusted creation and boot identity are absent. Separate Event UUIDs survive even when observations may be equivalent. Finding uniqueness covers endpoint, immutable rule version, canonical Event pair and relationship. Each shipped rule bounds candidates at 32. One late generation is possible within the 120-second horizon and five-second future allowance. Incomplete coverage cannot prove absence.

The [quality corpus](correlation-quality.md) recorded 13 true associations, five true non-associations and zero false or missed associations on 18 binary examples. Seventeen were indeterminate and incomplete, four invalid and four inapplicable. Two additional modeled collisions produced possible suggestions despite distinct underlying instances. This measures fixture conformance only.

## Reproduction and security evidence

Use the [disposable cluster procedure](correlation-reliability.md) on an authorized Windows development host. Keep the restart cluster exclusive. Use the root command `node scripts/verify.cjs` with the modes below. The ordinary command builds the frontend and Debug agent before native acceptance. Separate expensive checks remain release gates.

* `phase7` passed 327 general checks, 23 Detection quality checks, telemetry contracts and 49 correlation quality checks. Counts overlap the unit suite. Chromium exercised hostile text, session changes, timeline pagination and original source links. REST and WebSocket tests exercised session revocation, foreign mutations, inaccessible ownerless rows and isolation of post-commit hints.
* `correlation:quality` independently passed 49 checks. The [security review](investigation-security-review.md) applies to unchanged production routes. PostgreSQL enforced single-endpoint evidence and owner-scoped case references. Revision races, duplicate links, stale writes and deliberately failed audit inserts left consistent history.
* `correlation:reliability` passed 15 scheduling, nine case and 12 Detection scheduling tests. Child exits after claim, evaluation and commit, lease replacement, duplicate evaluation and lost acknowledgments retained canonical identity. Physical restart through correlation recovery took 32.124 seconds. A late candidate after restart produced one follow-up finding. Agent restart recovered 24 records and a separate database interruption retained 16, with no premature success or pending records.
* The [Prompt 59 soak](correlation-performance.md) remains applicable at 765c7cf because Phase 7 acceptance changes only test orchestration, fixtures and documentation. Fifteen one-minute windows persisted 4,560 Events including 60 secondary-owner observations. All 4,560 Detection jobs and 1,774 correlation jobs drained. There were 2,265 Detections, 2,250 Alerts and zero findings in this ambiguous workload. Detection and Alert p95 were 128 and 135 ms. Positive-pair verification is separate. These development samples do not establish production capacity.

## Final performance repeat

`correlation:performance` passed the six schema, 15 scheduling and nine case tests plus short profiles. With two Detection loops, each configuration ingested 96 synthetic observations. Disabled correlation emitted no finding. One and two correlation workers each persisted exactly 48 positive findings, at 8.0 and 16.1 jobs/s respectively. Event-to-finding p95 was 5,318 and 2,420 ms. Sampled pending peaks were 45 and 42. All workers drained. The 30,000-Event candidate plan used Event_correlation_candidates_idx in 0.158 ms. The 10,000-Event endpoint plan returned 26 rows in 0.737 ms. The small case timeline took 2.594 ms.

The short protected-spool profiles persisted 50/50, 300/300, 1,200/1,200 and 129/500 primary Events. All 371 burst rejections preceded durable acceptance. Including 16 secondary Events, 1,695 jobs completed with 844 Detections and 840 Alerts. A separate live probe used one list request. Chromium measured 241 ms to a usable 22-case list, 233 ms to case detail, 267 ms to correlation detail and 60 ms to timeline page two. Some test clusters ran concurrently on the same Windows host. Do not infer capacity changes from these samples.

`telemetry:contracts` passed 14 envelopes and 14 projections across eight types and rejected 197 malformed variants. All five ordinary and performance commands above exited 0.

## Native acceptance and verdict

**Development COMPLETE. Production BLOCKED.** No unresolved critical authorization defect, duplicate logical finding or definitive process identity assertion was observed in scope. No Phase 8 execution is authorized.

After the ordinary build, run `node scripts/verify.cjs phase7:native` with GUARDIAN_SECURITY_FIXTURE and GUARDIAN_SECURITY_AGENT_UAC set to 1 only under the [authorized Windows procedure](windows-security-collector.md). Use a separate disposable cluster. The first two attempts exited 1 on a hidden related link and a case navigation timeout. The fixture now selects the visible Open Event link and avoids interrupting an intermediate page load. All three attempts verified No Auditing → Process Creation Success only → No Auditing through UAC and finally cleanup. PostgreSQL, Chromium and Express stayed unelevated. The final test passed once, exit 0. Rapid navigation also encountered ticket throttling. No rate limit was relaxed.

The enrolled agent delivered 16 native Events through the durable path. All 16 completed Detection jobs under the owner-configured policy, with 11 Detections and 11 Alerts. The owner received nine creation hints and the foreign user zero. WMI and Security 4688 v2 matched at −1,327 ms with LIMITED strength and LOW confidence. This assessment was evaluated directly. Two Security records produced four Detections with exact record IDs.

The separate .NET native snapshot and loopback fixture submitted three additional observations by authenticated HTTP on the same endpoint. These bypassed the agent spool. Final totals were 19 Events and completed Detection jobs, 12 Detections and 12 Alerts. Excluded 73 browser-only pagination rows. One explicitly pinned fixture job ran through production claim, evaluation and completion, persisting two LOW network associations at +72 ms for TCP and UDP. Automatic enqueue was verified separately in scheduling tests. This single-endpoint case groups observations by analyst choice and does not assert that the Alert process owned the sockets.

Chromium acknowledged a process Alert, added a note, set BENIGN_EXPECTED_ACTIVITY, checked the four activity entries, created a case, linked a correlation finding, opened both source Events, changed the case to IN_PROGRESS and verified the status after reload. Its timeline exposed all three supporting Events. Foreign and agent reads failed, the foreign association failed and no foreign endpoint hint appeared. Replayed native delivery preserved the Alert, disposition history, Event and Detection evidence. Account switching cleared the prior telemetry.

### Disposable source Event inventory

Database UUIDs only. No raw telemetry, account identifiers or credentials are included.

| Family | Source | Event ID |
|---|---|---|
| NETWORK | windows.network | `0c8d48d0-d257-4aba-ac8b-d8cafdd69632` |
| FILE | windows.filesystemwatcher | `13d8be88-0122-4abf-ade9-7e548aa3718b` |
| NETWORK | windows.network | `1cd79129-510c-4431-935e-7f5afcd3be3f` |
| FILE | windows.filesystemwatcher | `21a97ea3-16c0-47d3-a67b-212c43e71bf4` |
| FILE | windows.filesystemwatcher | `27e07e54-4e76-4e76-826a-c83f0b229f56` |
| PROCESS | windows.wmi | `39eff478-10f9-4b1e-bcc1-f3c61669e29c` |
| PROCESS | windows.wmi | `7f6500b6-22b9-4c31-8cb2-b0c8f3020a40` |
| FILE | windows.filesystemwatcher | `887174a9-7432-4484-b7c6-b96da6776c8b` |
| PROCESS | windows.wmi | `8cb7e6a7-57b6-4070-9231-804ca79339f8` |
| NETWORK | windows.network | `985c4024-c6d4-4d54-957e-b25186c25e9e` |
| WINDOWS_SECURITY | windows.eventlog.security | `a57a0012-8047-44cb-9c1b-61ae562a148c` |
| FILE | windows.filesystemwatcher | `a5fb8dd2-eac3-4e3d-8fc5-83889201ce15` |
| WINDOWS_SECURITY | windows.eventlog.security | `a9603d2a-7c4b-4b87-9137-7ec52056b1d3` |
| PROCESS | windows.process_snapshot | `b07039fc-3ded-4cc1-aa86-95b60badd766` |
| NETWORK | windows.network | `d841e123-f86c-4868-9be4-3c8ec18c26e6` |
| NETWORK | windows.network | `e0ad5d2c-1abe-4a75-b9ec-ae2c8bf7c634` |
| NETWORK | windows.network | `ed2bef69-7716-4af3-ac6b-76f711ecb72f` |
| NETWORK | windows.network | `f9296608-b9b2-4c1b-b312-2d54736d619c` |
| PROCESS | windows.wmi | `fb3615d0-13a3-4058-bf47-64f65b526178` |

## Deployment gates

Production readiness is BLOCKED. Carry forward the [original register](phase-6-completion.md) without closing any item.

* TD-001 missed short-lived WMI starts and stops, TD-002 PID reuse and incomplete identity, TD-003 file overflow and reconciliation.
* TD-004 production TLS and proxy verification, TD-005 multi-instance WebSocket routing, TD-006 representative capacity, TD-007 power-loss durability, TD-008 retention and evidence references.
* TD-009 Security 4688 only, TD-010 no persistent bookmark or replay, TD-011 audit and channel dependency, TD-012 burst rejection before durable admission.
* Additional gates include sampled network blind spots, collector health and loss visibility, candidate overflow and late arrivals beyond the horizon, privileged audit tampering, export and retention controls, application database preflight and tested backup restoration. Disposable migration tests cannot certify an application database.
