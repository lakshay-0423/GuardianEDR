# Detection data model

Prompt 32 adds a dormant persistence and validation foundation to the existing backend database. Runtime ingestion, heartbeat, dashboard and alert production retain their existing entry points. The [architecture](detection-engine-architecture.md) and [implementation plan](phase-6-plan.md) describe the later evaluator, worker and alert milestones.

## Records and relationships

| Record | Identity and semantics |
|---|---|
| DetectionRule | UUID and globally unique stable key in the reserved `builtin.` namespace. The lowercase ASCII key is independent of the display title. Origin is currently BUILT_IN. PostgreSQL protects identity from updates and deletes. |
| DetectionRuleVersion | Unique positive version within a rule. Stores category and JSON definition, including the grammar version, scope, conditions, title, severity, confidence and evidence selection. Database triggers reject updates and deletes, including before first use. Definition changes use a new version. Validate before preparing writes with `prepareBuiltInRule`. There is no startup seed. |
| DetectionPolicyRevision and DetectionPolicyRule | A draft revision contains at most one version per rule. Membership is append-only and the composite relation verifies rule/version identity. Sealing is one-way. The membership insert locks the policy row and can proceed only for a draft, which serializes it with sealing. A sealed policy is immutable. |
| DetectionPolicyActivation | Optional singleton with key `global`, referencing one sealed policy. Rule membership in that policy is the global enablement state. Owner-specific configuration and public mutation APIs are deferred, so there is no owner-controlled setting to overwrite. |
| DetectionJob | Unique `(eventId, policyRevisionId)` and at most one automatic job per Event across policies. The Event/endpoint pair is checked by PostgreSQL. Mode is AUTOMATIC, REPLAY_RESULTS or REPLAY_ALERTS and is part of the immutable job metadata. Replay authorization, provenance beyond mode, execution and promotion are later milestones. |
| Detection | Matched outcome keyed by `(eventId, ruleVersionId, policyRevisionId)`. A composite FK pins the same endpoint, Event and policy as the job. Another FK requires membership of the matched version in that policy. Severity and confidence stay separate. Evidence is a bounded JSON object, with an explanation code and server evaluation time. Workers will persist negative counts in completed jobs. |
| Alert | Existing statuses, severity, endpoint associations and legacy records are preserved. Nullable unique `detectionId` adds one generated alert per detection. A generated link requires a source Event and a matching Detection/endpoint/Event tuple. Existing reads still derive authorization from Endpoint ownership. |

A job begins PENDING. The worker will claim it as PROCESSING with a fresh fencing token and lease expiry. Successful evaluation changes it to COMPLETED with match and nonmatch counts. Transient failure or expiry changes it to RETRY with an availability timestamp and sanitized failure enum. Exhausted retries or permanent failure change it to FAILED with completion time and failure category. RETRY can be claimed again. Worker transitions and fencing belong to Prompt 34. PostgreSQL already checks row shape, paired lease fields, bounded attempt counts, terminal timestamps and completion counts. A separate authorized replay policy can intentionally evaluate a different revision. Replay authorization and retention must be defined before exposing any replay operation.

The job retains its source Event through a restrictive FK. Detection rows retain the job and policy membership. Generated alerts restrict detection deletion. Their identities and links are immutable and direct deletion is blocked pending an explicit retention design. This keeps the deduplication key while permitting lifecycle changes such as acknowledgment. Deleting an Event linked only to legacy alerts clears their source references and preserves the alerts and their endpoints. Existing endpoint deletion cascades still apply to legacy data. Endpoints with detection jobs need explicit retention-aware removal in a later milestone.

## Rule grammar and field registry

Use grammar version 1 and an explicitly scoped telemetry version, category, event-type list and source list. Every selected type/source combination must exist in the production telemetry registry. Paths through arbitrary objects, prototype keys, arbitrary regex, scripts, SQL and external calls are outside this grammar. The validator checks input as bounded JSON and rejects unknown keys.

Preserve the interpretation of each grammar version as the evaluator evolves. A semantic change to operators or normalization requires a new grammar version and a new rule version before activation. Import tooling must allocate increasing rule versions for new definitions and compare the complete definition before treating an existing version as an idempotent import.

Each group has an `operator` of `all` or `any` and a nonempty `conditions` list. Predicates have `operator`, a literal `field` identifier and, except for `exists`, a typed `value`. `in` requires a nonempty unique list. The evaluator will read own payload properties only. `exists` means present and non-null. Comparison predicates, including `notEquals`, fail for absent or null values. Strings use exact case-sensitive comparison and literal text operations, with no case folding, path normalization, IP equivalence or Unicode normalization. Rule authors must express comparisons using the observed representation.

| Kind | Operators |
|---|---|
| Text | `equals`, `notEquals`, `in`, `exists`, `contains`, `startsWith`, `endsWith` |
| Exact value | `equals`, `notEquals`, `in`, `exists` |
| Number | `equals`, `notEquals`, `in`, `exists`, `greaterThan`, `greaterThanOrEqual`, `lessThan`, `lessThanOrEqual` |

All listed fields are required keys in the production V1 payload. Nullable fields have no usable value when the source reports null. The same registry limits evidence fields. Fields apply to every registered type within their category except the FILE exceptions below. Numeric operands are finite integers and follow the production ranges.

| Category | Scope and supported fields |
|---|---|
| PROCESS | PROCESS_STARTED and PROCESS_TERMINATED. Number `processId`, nullable number `parentProcessId`. Nullable text `processName`, `parentProcessName`, `executablePath`. |
| FILE | FILE_CREATED, FILE_MODIFIED, FILE_DELETED and FILE_RENAMED. Text `path`, `fileName`, `extension`. Nullable number `fileSizeBytes` for create, modify and rename only. Text `previousPath` for rename only. |
| NETWORK | NETWORK_CONNECTION_OBSERVED. Exact `addressFamily`, `protocol`, `observationKind`, `localAddress`, nullable `remoteAddress` and `state`. Number `localPort`, nullable number `remotePort` and `processId`. Nullable text `processName`. Peer/state availability depends on observation kind. |
| WINDOWS_SECURITY | SECURITY_EVENT_OBSERVED. Exact `eventId` (4688) and `eventVersion` (0–2). Number `processId`, nullable number `parentProcessId`, text `processName`, nullable text `parentProcessName`. Creator name is unavailable on versions 0 and 1. |

Initial caps are 16 KiB of definition JSON, 64 total predicate/group nodes, nesting depth 5 with root at depth 1, 16 children per group, 24 distinct membership values, eight evidence fields, eight event types and four sources. Path operands are capped at 512 characters, names at 255, addresses at 64 and descriptions at 1,024. Text predicates require a nonempty search value. Detection evidence is capped separately at 8 KiB of PostgreSQL JSON text. These limits provide a small fixed validation and evaluation budget. Prompt 33 owns matching and evidence extraction and must apply output limits to projected source values.

## Migration procedure and indexes

1. Before deployment, run an authorized read-only count of mismatches using `Alert.sourceEventId = Event.id` and `Alert.endpointId <> Event.endpointId`. Resolve any mismatches under an approved historical remediation plan and keep provenance. Prompt 32 tested a deliberately inconsistent disposable fixture. Application database counts were outside verification.
2. `20261218100000_detection_foundation` locks Alert writes for its transactional preflight. It aborts on any mismatch without rewriting history. For a failed deployment, inspect the migration journal and follow the deployment's approved recovery procedure before retrying. Validate a fresh and representative populated disposable database first.
3. The SQL adds an endpoint-pair foreign key alongside Prisma's original Event ID relation to preserve nullable legacy reads and PostgreSQL's column-specific `ON DELETE SET NULL ("sourceEventId")`. Preserve the supplemental FK, triggers, check constraints and partial indexes in future migrations. The PostgreSQL fixture asserts that the validated composite FK and delete action are present.
4. The Event pair index and detection pair keys support composite FK checks. Job identity keys protect replay and concurrent scheduling. Partial indexes cover ready/retry availability, expired leases, and automatic uniqueness. Detection timeline and policy/version indexes support bounded reads and FK lookups. The extra indexes increase write and storage cost once scheduling is enabled. Prompt 34 should measure query plans and ingestion contention before an active rollout.

Run `node scripts/verify.cjs detection` using the [restricted fixture configuration](testing.md) to exercise fresh, populated and inconsistent migrations. Run `node scripts/verify.cjs all` for the full existing baseline and detection checks, and `node scripts/verify.cjs telemetry:contracts` for cross-family contract validation.
