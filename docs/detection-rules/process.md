# Process activity detection rules

See the [rule inventory](README.md) for version 2 rationale and the [evidence contract](../detection-evidence.md) for snapshot and privacy limits. Version 1 definitions retain their existing meaning.

Prompt 35 supplies three configurable built-in rule patterns. A configuration supplies a stable lowercase slug and a positive immutable version. Examples below use version **1** and the synthetic slug `example`. Production installs contain no preconfigured indicators and activate none of these rules at startup.

## Supported observations

The V1 PROCESS contract carries an observed PID, nullable executable name, nullable executable path, nullable parent PID and name, nullable command line and username, event type, source, and UTC occurrence time. Both WMI trace and snapshot fallback try the same process enrichment query. It can fail due to permissions, short lifetimes or races and leave only basic metadata. Parent lookup is best effort and can be affected by PID reuse. Snapshot occurrence time identifies observation, and start observations may follow execution. Termination observations can include metadata cached at start.

All three patterns accept `PROCESS_STARTED` from `windows.wmi` and `windows.process_snapshot`, with schema version 1. They require the listed fields to be present and non-null and project only their matched values. No optional field is required for a match. The investigator can retrieve the original owner-scoped Event for PID, parent PID, source, and occurrence context. Command line and username remain outside these rules and their evidence.

| Pattern and example identity | Required evidence and matching | Severity and confidence |
|---|---|---|
| Configured basename, `builtin.process-basename.example` v1 | Literal, case-sensitive membership in one to eight explicitly configured basenames, for example `["fixture.exe", "fixture"]`. Each spelling is explicit. Evidence contains the observed `processName`. | LOW severity and LOW confidence. A shared or renamed basename carries weak identity evidence. |
| Configured executable path, `builtin.process-image-path.example` v1 | Exact, case-sensitive comparison of the observed `executablePath` to one drive-qualified Windows path such as `C:\Fixture\Scoped\fixture.exe`. The pattern accepts a whole path with backslashes and ordinary segments. Evidence retains the original observed path. | LOW severity and MEDIUM confidence in the observed path match. The path carries more context than a basename and does not establish executable integrity. |
| Configured parent-child pair, `builtin.process-parent-child.example` v1 | Exact, case-sensitive comparison of both `parentProcessName` and `processName` in the same start observation, for example `fixture-parent.exe` and `fixture.exe`. Evidence retains both observed names. | LOW severity and LOW confidence because basename ambiguity and parent lookup races remain. A parent PID alone cannot satisfy the rule. |

## Interpretation and investigation

- **Basename.** The same name in an unrelated directory will still match and remains LOW confidence. Legitimate applications and administrators can reuse or rename executables. Verify the owning endpoint, available image path, and whether the activity aligns with expected software or maintenance.
- **Executable path.** Scoped directories can host signed, approved, or newly deployed programs. Inspect the original Event and compare the observed path with the authorized software inventory. Exact comparison excludes neighboring directories, descendants, suffixes and traversal lookalikes. Letter case, separator differences, short names, alternate paths, and reparse points can leave equivalent OS paths unmatched. The backend does not resolve filesystem paths. Broad temporary-directory matching is outside this library.
- **Parent-child pair.** Installers, administrative automation, software updaters and shells legitimately launch helper processes. Compare the observed names and timing with the expected task or deployment. Treat the relationship as one observation and use additional authorized evidence before inferring lineage or intent.

Normal applications, Windows services, scripting tools and maintenance binaries carry no default indicators. The library makes no MITRE ATT&CK technique coverage claim. Missing or null evidence cannot produce a match. Unrelated sources, legacy rows and termination observations are inapplicable.

TD-001 remains open. Controlled WMI tests captured **0/3** short-lived starts and **0/3** short-lived terminations. Snapshot polling can also miss processes that run between scans. TD-002 limits interpretation of PIDs and cached or enriched parent metadata. These rules operate only after an observation reaches normalized ingestion. Collector coverage, evidence strength and detection persistence are separate measures.

## Registration and activation

`backend/src/services/processDetectionRules.js` exposes `buildProcessRule(config)` and `registerProcessRule(db, config)`. For example, an internal tool can register a reviewed configuration:

```js
await registerProcessRule(prisma, {
  pattern: 'basename',
  name: 'example',
  version: 1,
  basenames: ['fixture.exe', 'fixture'],
});
```

The registration path uses the existing strict rule schema, stable Rule key, immutable RuleVersion and PostgreSQL uniqueness. Re-registering identical content returns the existing version, including under concurrency. Changed content under the same key and version is rejected. A semantic edit needs a new version and explicit review. Registration does not create a policy membership, change global activation, or requeue history. An authorized operator must deliberately select the version in a sealed policy. The current scheduler supports a global policy only. Same producer IDs on different owners' endpoints remain independent with endpoint-bound results. Owner-specific activation and management are later work.

## Verification

- `node --test backend/test/processDetectionRules.unit.test.js` exercises all three patterns through production telemetry validation and the evaluator, covering positive evidence, benign cases, nulls, missing fields, scope mismatches and rejected configuration.
- `node scripts/verify.cjs detection:scheduling` checks idempotent registration, same-version conflict rejection, separate version creation, inactive registration, and distinct endpoint-local detections with real PostgreSQL.
- `node scripts/verify.cjs detection:native` uses the existing uniquely named harmless Windows fixture. A temporary registration in a disposable database matches the explicitly configured basename spellings and asserts exactly one Detection per native start, including the start replayed after the deliberately lost acknowledgment. Termination Events complete with zero matches.
- `node scripts/verify.cjs telemetry:contracts` and `node scripts/verify.cjs all` run the cross-family and general regressions.

The Prompt 35 Windows fixture passed with exit 0 using `windows.process_snapshot`. Two distinct process starts produced two basename detections, including the start replayed after the discarded acknowledgment. The termination observations produced no process detections. Across the combined process, file and network fixture, 11 jobs completed with nine detections and zero alerts. The separate native WMI subscription was outside this run.
