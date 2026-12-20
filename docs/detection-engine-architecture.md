# Deterministic detection engine architecture

Prompt 31 audits the Phase 5 baseline at `1de256935b6189add46a3953a0bb3230d14e3024` and defines the Phase 6 design. Schema, workers, rules, alert generation, and dashboard changes are subsequent milestones.

Prompt 32 implements the [persistence foundation](detection-data-model.md). Its deployment preflight aborts atomically on a mismatched historical link. It retains Prisma's legacy relation alongside the validated composite PostgreSQL constraint and defers operator-reviewed history remediation to affected deployments. The inventory below describes the Prompt 31 baseline.

Prompt 34 implements [atomic scheduling and automatic-job processing](detection-scheduling.md) with separate disabled-by-default rollout switches. The worker commits detections and job completion together. Alert generation and historical replay remain subsequent milestones.

## Prompt 31 repository audit

The following table records the pre-implementation baseline. See the [Phase 6 acceptance record](phase-6-completion.md) for current implementation, constraints, and verified behavior.

| Surface | Current behavior and evidence |
|---|---|
| Event and endpoint | `backend/prisma/schema.prisma:55,147` defines a server-assigned Event UUID, endpoint FK, JSON payload, occurrence and database creation timestamps, and nullable producer UUID, category, source and version for legacy compatibility. `(endpointId, producerEventId)` deduplicates production delivery. Null producer IDs retain legacy insert behavior. Reads use endpoint/time and type/time indexes. Endpoint ownership is nullable for historical inventory and references User with restricted deletion. Endpoint deletion currently cascades to events and alerts. |
| Ingestion | `backend/src/controllers/agent.controller.js:42` validates batches and rejects repeated IDs within a request. `backend/src/services/telemetry.service.js:30` inserts or retrieves by endpoint and producer UUID, compares normalized content, and rejects identity conflicts without changing the original row. Both paths use the R5 transaction in `backend/src/services/agentCredentials.service.js:100`, which locks the endpoint and checks its current session. Batch processing runs serially within one transaction. Validation and identity conflicts receive per-item results, while unexpected database failures roll back the transaction. The controller awaits commit before acknowledging. Legacy rows lack the full typed envelope. |
| Alert storage | `backend/prisma/schema.prisma:27,126` supplies endpoint, optional source Event, type, title, description, severity, status, detected/resolved times, and created/updated times. Severity is LOW, MEDIUM, HIGH or CRITICAL. Status is OPEN, ACKNOWLEDGED, RESOLVED or DISMISSED. Endpoint/status/time, status/severity/time, and source Event indexes already exist. Rule identity/version, bounded structured evidence, detection provenance and an idempotency key are absent. |
| Alert writers and UI | `backend/src/services/alert.service.js:4` has a direct create and post-commit publish helper. Its checked-in callers are WebSocket tests. Other suites insert synthetic and historical-upgrade fixtures explicitly. No production detection writer, manual alert route, or alert investigation page is wired. `backend/src/app.js:42` mounts the existing API and `backend/src/services/dashboard.service.js:8` counts owner-scoped alerts. `frontend/src/pages/DashboardPage.jsx:106` renders the total. |
| Publications and lifecycle | `backend/src/websocket/publications.js:10` coalesces a bounded in-process queue and rechecks ownership before delivery. Alert messages contain endpoint ID, notification type and time. This is a best-effort refresh hint. `backend/src/websocket/index.js` starts/stops publication and the offline monitor, which already uses bounded PostgreSQL claims with `SKIP LOCKED` in `backend/src/services/endpointStatus.service.js`. `backend/src/server.js` owns HTTP startup and signal shutdown. No detection worker exists. Use that lifecycle for start, drain, and shutdown while retaining testable service entry points. |
| Verification and migrations | `scripts/verify.cjs` and `backend/test/provisionFixtures.js` support restricted disposable databases, real PostgreSQL integration and Windows regression checks. The initial schema migration created Alert and Event. Secure enrollment added ownership, and `backend/prisma/migrations/20261215100000_versioned_telemetry/migration.sql` added nullable contract metadata and the producer uniqueness index. See [telemetry contracts](telemetry-contracts.md) and [Phase 5 acceptance](phase-5-completion.md). |

## Prompt 31 cross-endpoint integrity decision

At the start of Prompt 31, the source FK referenced only `Event.id` and sets the link null when the source is deleted. The separate Alert endpoint FK proves only that the endpoint exists. The create helper forwards its data without checking endpoint equality. The baseline summary and publication resolve ownership through the Alert endpoint, and expose no source payload. The schema gap would make a future evidence join unsafe. The authorization test creates two mismatched links deliberately (`backend/test/authorization.integration.test.js:124`). This establishes reproducible fixture inconsistencies. Production alert provenance and mismatch counts remain unknown because no application database was inspected.

Add a unique Event key on `(endpointId, id)` and enforce `Alert(endpointId, sourceEventId) -> Event(endpointId, id)` with nullable source semantics. PostgreSQL supports `ON DELETE SET NULL ("sourceEventId")` for the legacy composite link, preserving the required endpoint and existing deletion behavior. Implement this as reviewed SQL if Prisma cannot express the column-specific action. Add migration and drift checks that inspect the database constraint and prevent generated migrations from weakening it. Keep endpoint and source IDs immutable in generated records. A generated Alert must reference its Detection through a matching composite key that covers detection ID, endpoint and Event. Add a check requiring non-null source Event for generated links. Retain generated Event evidence while referenced by an active retention policy, and verify the full endpoint deletion path before rollout.

Before validation, run a read-only mismatch join in each authorized deployment and report counts with restricted diagnostics. An additive rollout can enforce new writes with a `NOT VALID` FK, then validate untouched valid history. Any mismatches require explicit approval and provenance review before correction. For an unresolvable link, an approved migration may preserve the original reference in a restricted remediation record and null only that source link. Keep existing titles, statuses, alert IDs, timestamps and endpoint associations. A validated constraint is a prerequisite to exposing generated-alert evidence. Move the intentionally inconsistent fixture to a pre-migration or constraint rejection test. Keep legitimate historical and ownerless rows in upgrade coverage.

For generated records, use evidence-preserving deletion behavior. A source Event referenced by a Detection should resist isolated deletion. A future endpoint removal operation must resolve evidence and retention explicitly and verify the existing endpoint cascade across Event and Alert plus the new dependent tables. Test direct source deletion, direct detection deletion, endpoint deletion and rollback on populated data before enabling retention changes.

## Selected design

```text
Agent -> authenticated ingestion -> PostgreSQL transaction [Event + DetectionJob]
                                          |
                                     commit -> R10 acknowledgment
                                          |
                                        worker
                             lease -> evaluate -> finalize
                                                   |
                                     [Detection + Alert + job outcome]
                                                   |
                                     commit -> owner-scoped WebSocket hint
                                                   |
                                     dashboard -> authorized PostgreSQL read
```

| Alternative | Tradeoff and decision |
|---|---|
| Synchronous evaluation in ingestion | Atomic but extends endpoint locks, exposes heartbeat and acknowledgment latency to rule cost, and couples rule errors to telemetry commits. Rejected. |
| In-memory post-commit callbacks | Low overhead but lose work on crash, restart or process isolation. Useful only as an optional wake-up signal. |
| PostgreSQL recoverable jobs | Gives durable scheduling, bounded claims, indexed backlog and retry inspection. Adds job writes and retention costs. Selected with atomic enqueue. |
| Event scanning and durable checkpoints | Avoids enqueue writes but cursor order can differ from commit order, and late arrivals and worker concurrency complicate safe advancement. Use bounded reconciliation or explicit replay only, with duplicate-safe inserts. |
| Transactional outbox | Solves the commit gap. A separate relay and queue would add duplicate delivery paths and operations. The job row serves as the transactional outbox consumed directly in the monolith. |

### Enqueue and acknowledgment

At first insertion of an eligible normalized event, insert its job in the same authorized transaction using the database Event ID, trusted endpoint ID and immutable policy revision. Select the committed effective revision once at the scheduling snapshot for the request and keep it for the whole batch. Validate and activate policies separately so ingestion selects compact IDs, with no rule compilation or matching under the endpoint lock. Schedule supported normalized Events while the effective policy permits scheduling. A private revision with zero enabled members suppresses new jobs. Enabled policies can still schedule Events with zero applicable rules. Each original delivery has at most one automatic job. Replayed or conflicting producer identities never select a new policy or create jobs. Legacy and ownerless events stay outside automatic evaluation. Enable scheduling and establish the cutover in a controlled rollout. Existing rows require an explicit replay request.

A failure to insert required job metadata aborts the same transaction. Return the existing retryable server failure and emit no accepted acknowledgment for rolled-back rows. R10 retains unresolved durable records. Keep scheduling SQL small and measure this availability tradeoff. A worker failure after commit leaves acknowledged telemetry intact. Alerting can lag independently. Operational reconciliation should compare eligible post-cutover rows against the scheduling ledger in bounded windows. Use the original pinned revision if recoverable and surface missing provenance for review. Completed jobs must leave a lightweight identity receipt for the reconciliation window.

### Queue and execution

Use database time and short claim transactions with `FOR UPDATE SKIP LOCKED` on available pending work. Claim a bounded batch in availability, creation and ID order, and write a lease deadline plus fresh fencing token and attempt number. PostgreSQL row locks coordinate multiple workers. A separate indexed, bounded expiry sweep requeues abandoned leases or marks exhausted work terminal. Index ready jobs on availability and ID and leased jobs on expiry and ID, with predicates matching their states. Eligibility and evaluation rely on immutable event and policy data. Fetch bounded rule candidates using revision and event coordinates. Evaluate outside both ingestion and claim transactions under fixed work limits.

Finalize in one transaction using a token-matched, unexpired lease with a row lock acquired before any derived writes. Atomically write generated matches, create alerts idempotently, and mark completion with counts. A stale worker cannot finalize after another claim. Bound per-job runtime below the lease, and bound or renew long work explicitly with fencing. Transient DB/timeouts requeue with capped exponential backoff and jitter. Permanent contract/policy failures and exhausted attempts record a terminal reason with restricted diagnostic access. A stopped worker stops claiming, drains to a deadline and leaves unfinished leases reclaimable. A process crash after a claim or before finalization is safe to retry. A crash after finalization may lose the refresh hint. Owner-scoped REST still shows committed records. Scheduling order is best effort and neither ingestion order nor source timestamps imply cross-endpoint causality.

## Rules and results

| Record | Proposed responsibilities |
|---|---|
| Rule and RuleVersion | Stable namespaced key, monotonically increasing immutable version, title, description, category, allowed types/versions/sources, bounded predicate tree, severity/confidence policy, evidence allowlist, provenance, content hash, creator, and creation time. Built-ins start as reviewed repository definitions imported by a controlled tool. Identical versions may be re-imported only with identical content. Semantic edits require a new version. |
| Effective policy revision | Immutable manifest of version references and enabled settings, with activation separate from definition. Begin with an operator-controlled global policy. Add owner-specific configuration later with a separately validated owner FK, scope checks, audit history and a new policy revision for semantic changes. No dashboard rule write privilege exists today. |
| DetectionJob | Event/endpoint pair, pinned policy revision, automatic or explicit replay provenance, state, schedules, attempts, lease, error reason and counts. Unique job identity `(eventId, policyRevisionId)`. Preserve one automatic job per event using a separate partial unique constraint. A retry of the same identity reuses the existing job. |
| Detection | Immutable matched evaluation keyed by `(eventId, ruleVersionId, policyRevisionId)`. Use a composite Event FK; constrain the rule version to belong to the evaluated revision. Preserve server evaluation time, bounded typed evidence and explanation, severity, confidence rationale and policy provenance. Persist successful negative counts with the completed job instead of writing one row per negative result. An error is a distinct outcome. |
| Alert | Reuse the legacy fields and link generated alerts through nullable, unique `detectionId`. One matched detection can create one Alert. Preserve historical rows without invented rule metadata. Eligibility retries and independent observations follow their own identities. Phase 7 may group related alerts with explicit, auditable semantics. |

The intentional evaluation identity uses the database Event ID rather than the agent UUID. A new rule or policy revision does not trigger historical work. An authorized replay specifies owner scope, event/time bounds, supported contracts, target revision, job caps, provenance and audit reason. Default to dry-run or a results-only exercise. Enabling alert creation for historical replay requires explicit authorization and a recorded job mode. A results-only replay stays results-only on retry. A separate authorized promotion operation can create alerts for recorded matches using the same detection uniqueness. Reusing the same rule version under a different policy revision allows intentional evaluation under that policy, with alert consequences visible before enabling replay. Concurrent or repeated evaluations may repeat computation after lease loss, but unique constraints and atomic finalization prevent duplicate persisted effects.

Validate rules with a strict, versioned Zod schema against the production contract registry. Support bounded boolean groups and typed operators such as equality, finite ranges, literal sets and approved path/IP predicates. Put limits on rules per policy, nodes, depth, list sizes, evaluated strings, and emitted evidence. Treat missing and null as explicit states. Define normalization per field and operator, including case and path segment boundaries. No arbitrary regex, code execution, dynamic imports, file or network access. Treat evidence text as untrusted at rendering time. Persist selected bounded excerpts and matched condition IDs, with payload access controlled by the original owner-scoped Event API. Audit activation and replay and exclude credentials, raw payloads and untrusted paths from logs.

Severity reflects potential impact under the rule's documented prerequisites. Confidence reflects evidence quality, source and fit with the rule. A weak contextual match merits qualified wording and conservative severity. Reserve HIGH for well-supported material impact and CRITICAL for separately reviewed, strong evidence with exceptional impact. Use review fixtures to demonstrate the impact rationale and discriminate benign and ambiguous lookalikes. An observation is telemetry, evaluation applies a rule, a Detection records a match, an Alert is a workflow item, and a future incident links multiple findings. Publish `alert.created` only for rows actually inserted and only after commit. Leverage existing owner rechecks, also enforce the same endpoint owner join on each REST list, count, detail and evidence request. Endpoint identity flows from the authenticated ingestion transaction. Keep ownerless rows inaccessible and gate any future endpoint ownership transfer behind an explicit security design so prior telemetry cannot move silently.

## Coverage, capacity, and operations

| Family | Feasible scope and limits |
|---|---|
| PROCESS | Start/termination type and observed basename, with parent or path conditions only when the selected source provides those fields. Snapshot occurrence is observation time. Missing metadata stays unknown. TD-001 observed 0/3 short-lived starts and 0/3 terminations. TD-002 rules out treating a reusable PID as global identity. |
| FILE | Match observed operation and configured path context, with previous path for rename and optional size where present. Extension alone carries limited meaning. No content evidence. TD-003 watcher overflow can leave gaps. |
| NETWORK | Match address family, ports, IP ranges, protocol, observation kind, applicable TCP state, and nullable process metadata. UDP has no peer, direction is unavailable, and disappearance does not mean closure. Polling can miss brief connections. |
| WINDOWS_SECURITY | Match Security 4688, executable basename and available creator PID/name. Creator name can be null even on v2 and is unavailable on v0/v1. No command line, raw XML or account attributes in this contract. TD-009 is 4688 only, TD-010 covers the missing bookmark/history, and TD-011 covers policy and channel access. No claims about authentication failures, privileged sessions or account management. |

Phase 5 saw 371 of 500 burst submissions rejected before durable acceptance (TD-012), and 950 sampled pending spool records plus 39.7 s of drain at 100/s offered load. Database-only rates and the 5/s synthetic soak do not establish detection capacity. Bound worker concurrency and database connections, use small claim/finalization transactions, select rule candidates by category, type, schema version and source, and cap input, output and retries. Measure ingestion p95, heartbeat latency, database locks, query plans, and backlog age with worker on/off and staged concurrency before setting budgets. Retain compact dedupe receipts through the eligible replay window, prune completed operational detail in batches, preserve referenced evidence, and measure index costs. Expiration needs an explicit retention decision and a documented effect on replay guarantees.

Yield between bounded evaluation chunks to keep the Node event loop responsive. Apply a per-poll time budget and track event-loop delay alongside database contention. If measurements warrant isolated CPU execution later, a bounded Node worker-thread pool can retain the same storage and lease protocol.

Track eligible events, scheduled jobs, pending and claimed counts, attempts, completed and nonmatching evaluations, matched detections, retryable and terminal errors, expired leases, duplicate evaluations prevented, alerts created, duplicate alerts prevented, oldest pending age and evaluation latency. Distinguish claim-to-finish from commit-to-finish. Use bounded labels and aggregate counters. Operational measurements cannot establish collection coverage.

## Migration and test gates

1. Add Rule, immutable RuleVersion and policy revision records, job and detection data models, uniqueness, indexes, and endpoint-pair constraints. Verify fresh and populated upgrades using disposable PostgreSQL. Preserve historical rows and report mismatches separately.
2. Add validation and a pure evaluator. Verify strict shape, work limits, null and case handling, contract dispatch, reproducibility, false positives, and evidence redaction with synthetic and existing contract fixtures.
3. Enable recoverable scheduling behind an explicit rollout gate. Exercise single and batch ingestion, conflict and lost-ACK replay, enqueue rollback, actual parallel claims, lease expiry and fencing, worker death, bounded retries, and graceful shutdown against real PostgreSQL.
4. Before alert generation, validate historical link integrity. Verify immutable rule provenance, idempotent inserts, rollback publication suppression, endpoint matching, owner/foreign/ownerless access, Chromium account switching, and overload effects. Only approved fixtures and focused defensive simulations are needed.

## Decision record

| Decision | Tradeoff accepted |
|---|---|
| Evaluate in the existing backend worker | Isolates rule failures from ingestion and needs bounded shared CPU and database capacity. |
| Schedule by transactional PostgreSQL job | Closes the commit gap at the cost of an extra write and a retryable ingestion outage if required enqueue fails. |
| Use a strict declarative rule tree | Supports repeatable bounded evaluation while limiting expressiveness. |
| Pin immutable rule versions and policy revisions | Reproducible retries require retained version history. |
| Use Event, rule version and policy revision identity | Ensures persisted idempotency while allowing explicit evaluation of a different revision. |
| Create at most one alert per Detection | Independent events keep distinct findings. Grouping is deferred to Phase 7. |
| Enforce endpoint identity in PostgreSQL and authorize reads through Endpoint | Historical mismatches require reviewed remediation before constraint validation and evidence exposure. |
| Schedule new normalized observations and authorize bounded replay explicitly | Historical coverage depends on retained eligible events and deliberate replay. |
| Start with single-event deterministic rules | Phase 7 handles windows and multi-event correlation with separate state and evidence links. |

Phase 7 can add alert lifecycle history and incident membership. Phase 8 should link separately authorized, auditable response requests to persisted evidence without running actions within evaluation. Phase 9 can explain authorized findings and cite existing evidence while remaining outside deterministic evaluation.
