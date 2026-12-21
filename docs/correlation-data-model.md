# Correlation data model

| Record | Purpose |
|---|---|
| CorrelationRule | Immutable UUID and unique trusted `builtin.` key. Prompt 50 provides no registration endpoint and seeds no rules. |
| CorrelationRuleVersion | Immutable version and typed anchor/candidate category and event tuples, relationship predicate, window, candidate/evidence budgets, severity, confidence, rationale, and limitations. Jobs pin the version by foreign key. |
| CorrelationJob | Owner, endpoint, normalized anchor Event, and pinned version. Unique per anchor and version. Supports pending, processing, retry, completed, and failed states, with an attempt count, availability, paired lease token/expiry, terminal time, sanitized failure enum, and a bounded completion summary. |
| CorrelationFinding | Immutable pair of existing Event UUIDs with a relationship, evaluating job, pinned version, endpoint, owner, and evaluation time. Prompt 52 also stores bounded evaluator evidence alongside the typed references for new runtime findings. |

The strict declarative validator rejects unknown fields, invalid categories and event types, and executable grammar. The database restricts windows to 1–30,000 ms, candidate count to 1–64, evidence budget to 256–1,024 bytes, and confidence to LOW. Severity and confidence each require a bounded rationale. File metadata has no process relationship supported by the Prompt 49 assessor, so file rules are unavailable in this grammar. Eligible predicates are `POSSIBLY_SAME_PROCESS_INSTANCE`, `POSSIBLE_PARENT_CHILD`, and `SHARED_EXECUTABLE_NAME`. The database checks typed references, relationship, and time window. A future evaluator must assess the evidence before writing it.

The job's composite foreign key requires its recorded owner to own its endpoint. A second composite key pins the anchor to that endpoint. The finding refers to the exact job/endpoint/owner/version tuple and both Events must belong to that endpoint. An ownerless endpoint cannot receive a job. Direct Detection and Alert evidence references are absent. The original Event, Detection, and Alert records are preserved. Any future association to a Detection or Alert must carry independently verified provenance.

One episode is one unordered pair of distinct stored Event UUIDs evaluated under one rule version on one endpoint. UUIDs are lowercased and sorted for canonicalization. PostgreSQL requires strict ordering and uniquely compares the complete tuple `(endpointId, ruleVersionId, firstEventId, secondEventId)`. This uses no digest or timestamp bucket, and a uniqueness conflict identifies a duplicate episode exactly. The job keeps the directed anchor. Confirm canonical identity before treating a uniqueness conflict as a replay. A different version can represent a new finding for the same pair. No Correlation policy revisions exist in this foundation. If policies are introduced, make their version part of the identity before policy-dependent findings can be written.

The Event index orders endpoint, category, type, occurrence, and UUID. The ready and expired-lease indexes contain only their respective statuses. Job rule-version lookup has a dedicated index. Findings use an owner/time/ID index alongside their unique identity key. No PID JSON index is installed.

On disposable local PostgreSQL with 30,000 added Events, 1,000 added terminal jobs, 16 pending jobs and four expired leases, `EXPLAIN ANALYZE` used all three tested indexes. It returned one candidate in 0.100 ms, 16 claimable jobs in 0.134 ms, and four expired jobs in 0.040 ms. These are individual fixture query execution times.

Source Event, endpoint owner and job references use restrictive foreign keys. Retention planning must account for pinned Events and endpoints and define privileged erasure before production correlation is enabled. The represented evidence does not contain copied raw telemetry. Separate evidence or observation-link tables and a Correlation policy model can be added when a concrete workflow requires them.

Verification uses `node scripts/verify.cjs correlation:schema`, `node scripts/verify.cjs detection`, `node scripts/verify.cjs detection:scheduling`, `node scripts/verify.cjs telemetry:contracts`, and `node scripts/verify.cjs all`, with disposable databases.
