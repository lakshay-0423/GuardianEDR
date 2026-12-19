# Detection rule management

The Detection Rules page configures the existing eleven templates, grouped into process, file, network and Windows Security families. New private rules use version 2 with deterministic explanation policy. Operators select validated template parameters. Severity, confidence, event scope and grammar are fixed by the template. See the [rule inventory](detection-rules/README.md).

1. Select a template, enter its indicators, and save the rule.
2. Preview a valid synthetic V1 Event. The default example is a process snapshot. Edit its metadata and payload to exercise other templates.
3. Select enabled rules and whether each may create Alerts. Activate explicitly to seal a new policy revision.
4. Review the effective policy, recent revisions and audit entries. Reload configuration if a stale activation receives a conflict.

Registration creates an immutable private definition and does not activate it. To change an indicator, create a replacement rule and select it in the next revision. Versions already referenced by jobs, Detections or Alerts remain available. The page retains configuration only in memory, aborts requests on unmount, and restarts its state on account changes. Preview never reads real Events or creates jobs, Detections or Alerts. It returns simulation status, bounded condition evidence, severity, confidence and match explanation.

## API

All routes under `/api/detection` require an active dashboard session, use the authenticated user as owner and send no-store responses. JSON requests are limited to 64 KiB. IDs are UUIDs. List endpoints accept `page` (1–1000) and `limit` (1–100), defaulting to 1 and 25. Responses include `hasMore`.

| Method and path | Purpose |
|---|---|
| GET `/templates` | Immutable catalogue with category, indicator fields and recommended version. |
| GET `/rules` | Owned configured rules and their versions. |
| POST `/rules` | Create from `label`, `template` and `indicators`. Unknown and unsuitable inputs fail validation. |
| POST `/preview` | Evaluate `ruleVersionId` against a validated synthetic `event`. |
| GET `/policy` | Effective scope, revision state, owner memberships, enabled rule and Alert counts, scheduling switch and worker configuration. Global revision IDs and definitions are excluded. |
| POST `/policy` | Atomically create, seal and activate a revision with `expectedRevisionId` (null before the first owner activation), UUID `requestId`, Boolean `enabled`, and up to 32 `rules`. Each member specifies `ruleVersionId`, `enabled`, and `createAlert`. |
| GET `/history` | Owned sealed revision history and membership. |
| GET `/audit` | Owned successful configuration events. |

An unknown or foreign version gives the same 404. Stale activation gives 409. Replaying an identical request ID returns the original revision and whether it is still active. Reusing an ID with different content gives 409. The effective policy reports whether the worker is configured. Runtime health remains unknown because this API has no reliable heartbeat signal for workers.

See the [authorization and migration design](detection-policy-authorization.md).
