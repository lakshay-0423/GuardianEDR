# Windows Security 4688 detection rules

See the [rule inventory](README.md) for version 2 rationale and the [evidence contract](../detection-evidence.md) for snapshot and privacy limits. Version 1 definitions retain their existing meaning.

Prompt 38 adds two opt-in rules for schema V1 `WINDOWS_SECURITY` records of type `SECURITY_EVENT_OBSERVED` from `windows.eventlog.security`. Both have LOW severity and LOW confidence in the configured observation. Registration returns the same immutable version for identical content and rejects conflicting content under the same key and version. No indicators are configured or activated by default.

| Version 1 key | Required evidence and scope |
|---|---|
| `builtin.security-4688-basename.<name>` | Windows event ID 4688, Windows event version 0, 1 or 2, and one of up to eight explicitly configured executable basenames. |
| `builtin.security-4688-creator-child.<name>` | Windows event ID 4688 version 2 and both exact configured creator and target basenames in the same event. |

Names compare literally and case-sensitively. The creator rule returns a nonmatch for versions 0 and 1 and insufficient evidence when the version-2 creator name is unavailable. A creator PID alone cannot satisfy it. Rule registration uses `registerSecurityRule(db, configuration)`. To enable a version an operator must deliberately select it in a sealed global policy. There are no owner-specific overrides in the current scheduler.

## Evidence and limits

The normalized Security record contains event and version IDs, record ID, child PID and basename, optional creator PID and version-dependent creator name, occurrence and observation timestamps, source, channel and provider. The evaluator permits only its existing allowlist. Persisted Security Detection evidence copies the validated category, event type, source, Windows event ID, Windows event version and record ID. Record IDs remain exact decimal strings or null. The Detection's existing Event, endpoint and version references identify authoritative storage. Windows record IDs are scoped to the source log and do not deduplicate events across endpoints.

WMI, process snapshots and Windows audit remain distinct sources. A PROCESS event and a 4688 event can describe the same execution and still produce separate source results under an explicit policy. Cross-source grouping belongs to Phase 7. Installers, software updates, administrative tools and renamed copies can explain a match. Inspect the owner-scoped source and approved activity before interpreting intent. The rules make no claims about account activity, privilege, content, signatures, full paths, command lines, or other Security event IDs.

The collector requires effective Process Creation Success auditing and Security channel read access. TD-009 limits the feed to 4688. TD-010 records the lack of bookmark, history and replay. TD-011 records the deployment prerequisites. Rules cannot reconstruct missing source observations.

## Verification

- `node --test backend/test/securityDetectionRules.unit.test.js` exercises versions 0â€“2, missing creator metadata, source isolation, large record IDs and rejected fields.
- `node scripts/verify.cjs detection:scheduling` exercises real PostgreSQL persistence, endpoint-local replay, and separate rule identities in a mixed four-family policy.
- `node scripts/verify.cjs telemetry:contracts` and `node scripts/verify.cjs all` exercise the existing telemetry and general regressions.
- `node scripts/verify.cjs detection` checks PostgreSQL detection integrity and migration compatibility.
- Native verification uses `node scripts/verify.cjs security:collector` and `node scripts/verify.cjs detection:native` with `GUARDIAN_SECURITY_FIXTURE=1`, `GUARDIAN_SECURITY_AGENT_UAC=1`, a dedicated disposable PostgreSQL control URL, and an available Chromium channel. The fixture registers temporary basename and creator-child rules for a uniquely named harmless child process and compares its version-2 creator basename to the actual fixture launcher. It also installs an unrelated creator rule to verify the negative case. The unit suite separately checks that missing creator metadata cannot match.
- If effective Process Creation Success auditing is absent, follow the [controlled audit procedure](../windows-security-collector.md) with explicit authorization for the milestone. Record the effective original setting, temporarily enable only the Success bit through standard UAC, and restore it in cleanup even on failure. Verify restoration with an elevated read. Keep PostgreSQL, Express and Chromium unelevated.

## Prompt 38-F1 native results

The elevated runner read **No Auditing**, confirmed **Success** during the fixture, and verified **No Auditing** after cleanup. The standalone collector passed two checks with exit 0 and received a live Windows-generated 4688 version 2 record with a valid UTC timestamp and normalized sink receipt.

The Windows integration passed one check with exit 0. It persisted two live 4688 version 2 Events in disposable PostgreSQL, including one held during an outage and replayed after a lost acknowledgment. The version 1 basename and creator-child rules each produced one Detection per Event. All four Detections retained the exact Windows record ID, source Event and endpoint association, immutable rule version, and LOW severity and confidence. The creator-child evidence matched the reported launcher basename. The unrelated creator rule produced no Detection, replay produced no duplicates, and the fixture produced zero alerts. Chromium showed the persisted native Security rows to the owner and verified foreign-account isolation. Versions 0 and 1 and absent creator metadata were verified with synthetic inputs.
