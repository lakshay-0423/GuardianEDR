# Phase 7 plan

Phase 7 expands Alert management, correlation, and analyst investigation. It starts from Phase 6's immutable Detections, generated Alerts, pinned rule and policy provenance, and owner-scoped read APIs. Deployment gates and collector limitations remain tracked in the Phase 6 record.

| Sequence | Scope and data model | Acceptance gate |
|---|---|---|
| 1. Lifecycle transitions (Prompt 46) | Define allowed transitions across OPEN, ACKNOWLEDGED, RESOLVED, and DISMISSED. Preserve existing Alert identity and resolved timestamps. Record actor, prior state, new state, server time, and reason in append-only activity. Use a version check or equivalent compare-and-set. | Verify concurrent transitions, retry semantics, forbidden transitions, legacy Alerts, and equivalent missing/foreign errors against real PostgreSQL. |
| 2. Analyst workflow | Add authorized acknowledgment, resolution and dismissal, plus reviewable notes. Scope notes and activity reads through the Alert owner. Define edit or correction provenance. Consider assignment only after an explicit collaboration model exists. | Verify two-owner isolation, auditable writes, safe rendering, browser session switching, and conflict or stale-state handling. |
| 3. Observation links | Model explicit links between owned findings and source Events. Explain link type, source evidence, provenance, time window, and uncertainty. Preserve original observations independently. | Verify duplicate producer replay versus independent observations, late arrivals, endpoint boundaries, and owner isolation. |
| 4. Bounded correlation | Run configurable, deterministic time-window grouping for supported evidence. Define an event-time watermark or equivalent late-arrival policy. Bound input scope, rate and fan-out. Preserve membership changes and reasons. | Test repeated and concurrent execution, out-of-order arrivals, expiry, absent metadata, source-specific identity, and explainable outputs with reproducible fixtures. |
| 5. Cases and timeline | Evaluate versioned case membership and investigation timelines once link semantics and authorization are stable. Distinguish Event occurrence, ingestion, detection, lifecycle activity, and case membership time. | Verify pagination, owner isolation, continuity of historical evidence, and readable browser workflows. |
| 6. Phase acceptance | Measure noise reduction and handling of ambiguous or partial evidence on controlled corpora. Review query resource use and deployment implications. | Reconcile case membership, authorization, recovery, source provenance and audit history in disposable PostgreSQL and real Chromium. |

## Correlation preconditions

PID reuse and sparse enrichment require multiple scoped attributes before proposing a process link. Separate PROCESS and 4688 Events can describe one activity. An endpoint-scoped producer identity deduplicates delivery, while the Windows source record ID is scoped to its endpoint and channel context. Event occurrence and ingestion timestamps describe different boundaries. Late delivery and clock differences require bounded tolerances with independently stored provenance.

Sampled network observations and coalesced file callbacks limit timing and completeness. Missing observations carry uncertainty. Start with explicit related-observation links and explainable, time-window candidates. Treat shared attributes and timing as association evidence. Keep analyst correction and rollback available. Validate TD-002 before interpreting cross-source process identity, and factor TD-001, TD-003, TD-009 through TD-012, network sampling, and collector health into evidence strength. TD-005, TD-006 and TD-008 remain relevant to operational scaling and lifecycle retention.

Phase 8 owns endpoint response and Phase 9 owns AI investigation.

[Prompt 46 Alert lifecycle](alert-lifecycle.md) records the transition matrix. [Prompt 47 Alert activity](alert-activity-history.md) adds atomic creation records and authorized history access. [Prompt 48 Alert triage](alert-triage-workflow.md) adds append-only notes and independent disposition to the same activity stream. [Prompt 49 observation linking](observation-linking.md) defines bounded, source-aware identity assessments while TD-002 remains open.
