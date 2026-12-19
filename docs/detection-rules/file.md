# File activity detection rules

See the [rule inventory](README.md) for version 2 rationale and the [evidence contract](../detection-evidence.md) for snapshot and privacy limits. Version 1 definitions retain their existing meaning.

Prompt 36 adds three opt-in patterns for schema V1 FILE observations from `windows.filesystemwatcher`. Stable keys include the configured lowercase rule name and every registered version is immutable. The examples use version 1.

## Rules and evidence

| Rule key | Applicable operations and required evidence | Severity / confidence |
|---|---|---|
| `builtin.file-created-name.<name>` | FILE_CREATED with the exact configured `fileName`. Evidence retains the observed name. | LOW / LOW. Unrelated files can share a name. |
| `builtin.file-protected-path.<name>` | FILE_MODIFIED or FILE_DELETED with the exact configured `path`. Evidence retains that path. | LOW / MEDIUM. The observation identifies a configured policy target. |
| `builtin.file-rename-pair.<name>` | FILE_RENAMED with the exact configured previous and new paths and the literal destination extension derived from the configured new path. Evidence retains `previousPath`, `path`, and `extension`. | LOW / MEDIUM. Both locations support the observed rename. |

No indicator ships configured or enabled. An authorized operator can call the internal `registerFileRule(db, config)` with a reviewed configuration and then explicitly add its version to a sealed policy. Registration is idempotent for identical content and rejects changed content under the same version. It does not alter policy activation. Current activation is global. The worker preserves endpoint identity and owner isolation, with no owner-specific override API or configuration. Automatic alerts remain a later milestone.

## Windows lexical policy

All comparisons are literal and case-sensitive. Configured path indicators are complete drive-qualified paths, with backslash separators, ordinary nonempty segments, and at most 512 characters. Drive roots, trailing separators, relative and dot-segment paths, UNC/device paths, alternate data stream notation, and wildcards are outside the configured path grammar. Case or separator variants and short-name aliases do not match a differently spelled full path. A full-path comparison excludes sibling and descendant lookalikes without interpreting the reported path on the server. Paths remain unchanged in evidence. The engine never accesses the reported file or follows reparse points.

Filename comparison applies to the filename field, so the same spelling may match in different directories. Rename rules use both paths, with the extension serving as a consistency check on the destination. Standalone extension rules and directory-wide policies are deferred. A future directory rule needs explicit recursion semantics and a validated path-boundary operator.

## Telemetry and limitations

The collector emits creation, modification, deletion and rename, with observed path, filename, extension, nullable size, source and occurrence time. Rename supplies the old path separately. The new path is the event's `path`. Missing required rename metadata fails persisted-event validation. Zero is a valid measured size, null is unavailable, and deletion carries null. These rules do not use size. The contract supplies no hashes, content, signatures, actor identity or complete write history.

Installers, document saves, software updates, developer tools, sync clients and backups can produce all three kinds of match. Review the source Event, watched root, expected maintenance and endpoint context before interpreting a match. A rename is an individual observation and provides no evidence for mass encryption on its own.

Only configured watched roots can produce observations. Duplicate watcher callbacks can describe the same logical operation despite the deduplication window. Buffer overflow, missing reconciliation, and loss before durable acceptance can leave gaps. Detection adds no endpoint file operations. The native fixture continues to assert that internal spool and diagnostic paths do not generate feedback events.

## Verification

- `node --test backend/test/fileDetectionRules.unit.test.js backend/test/processDetectionRules.unit.test.js` checks the strict rule and telemetry contracts and evaluator.
- `node scripts/verify.cjs detection:scheduling` checks immutable registration, owner-bound event identity, replay and distinct observations in disposable PostgreSQL.
- `node scripts/verify.cjs detection:native` runs isolated harmless file creation, modification, rename and deletion. The test-only rename rule must match once after replay, preserve both paths, and leave the other operations without file detections.
- `node scripts/verify.cjs telemetry:contracts`, `node scripts/verify.cjs all`, and `node scripts/verify.cjs telemetry:reliability` cover contracts, file ingestion, prior rules, authorization and durable delivery.

The Windows run passed. The configured rename produced one Detection after deliberately lost acknowledgment and replay, preserving both paths and the destination extension. Create, modify and delete produced no file detections under the rename-only fixture policy. The combined fixture completed 11 jobs, persisted five detections, and created zero alerts.
