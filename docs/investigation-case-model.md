# Investigation case model

An investigation case is an analyst-created container for findings on one owned endpoint. Alerts, Detections, and Correlation Findings keep their identities and evidence. Grouping records analyst intent. It does not establish an incident, causality, or a severity score. There is no automatic grouping or cross-endpoint case support.

| Model | Purpose |
| --- | --- |
| InvestigationCase | Stores the case UUID, owning account, endpoint, authenticated creator, title, optional description, lifecycle, revision, and UTC timestamps. |
| CaseFinding | Links one typed source finding to the case. It records link and unlink revisions and times. The corresponding case activity identifies the actor. |
| CaseActivity | Records creation, status changes, links, and unlinks with an actor, operation UUID, case revision, UTC timestamp, and typed action fields. |

Cases begin OPEN at revision zero. OPEN can move to IN_PROGRESS or CLOSED. IN_PROGRESS can move to CLOSED. CLOSED can reopen to OPEN. Finding membership is frozen while a case is CLOSED. Case status is independent of Alert lifecycle status and analyst disposition.

Composite foreign keys bind each case to its owned endpoint and bind findings to both the case and that same endpoint. A finding association points to exactly one source. Partial unique indexes prevent duplicate active memberships. Unlinking retains the association for audit and leaves the underlying finding intact. Linking again creates a new association UUID.

Creation and each successful state change write activity in the same PostgreSQL transaction. Creation records one activity at revision zero. Its initial associations can be identified by their link revision of zero. PostgreSQL protects activity against update, delete, and truncate and protects case and association provenance against unauthorized field changes. Privileged administrators who can change database schema or disable triggers retain that authority.

The migration adds tables, constraints, triggers, and supporting indexes while preserving historical finding rows. Foreign keys restrict deletion of referenced source records, including sources from soft-unlinked associations. Future retention work must account for these dependencies. Case notes and severity rollups are deferred.

See [the API contract](investigation-case-api.md).
