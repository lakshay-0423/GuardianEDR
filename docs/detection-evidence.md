# Detection evidence and explanations

New matches persist evidence version 1 inside the existing bounded Detection JSON object. The `observation` section records the authoritative database Event and endpoint IDs, producer Event ID, category, type, and source. The `evaluation` section records the MATCH outcome, immutable rule key, numeric version, version ID and sealed policy revision. Windows Security retains its existing source block with event ID, version and exact string or null record ID. No new source fields are collected.

Condition entries identify the approved field, operator, positional condition ID, availability and outcome. Within the existing rule allowlist they may include observed and expected values. Evidence is limited to 16 entries, 512 serialized bytes of observed and expected data per entry, and 24 operands per membership list. The final compact snapshot budget is 7,200 UTF-8 bytes, leaving room under the existing 8 KiB PostgreSQL JSONB text constraint. Tail condition entries are omitted when needed and `truncated` is set. The source reference and policy remain intact. The four explanation policy text fields are each limited to 256 characters.

Template version 1 selects a fixed observation summary by category. The immutable definition supplies rule-specific rationale, limitations and guidance. For an older definition lacking detailed policy, new results retain the summary and an explicit limitation. Existing stored evidence is read as persisted, and legacy alert descriptions remain available. No latest-version lookup rewrites historical meaning.

The owner-scoped Alert detail route returns the linked Detection and minimal source metadata. The dashboard renders strings as text. WebSockets retain their minimal refresh hint. Evidence values remain sensitive and can include configured file paths or addresses. Collection, snapshots, notifications and rendering add no credentials, raw Security XML, command lines, packet data or file content. The rule inventory records limits and benign explanations. No ATT&CK mappings were assigned because these configurable observations lack technique-specific evidence.

## Verification

- `node --test backend/test/detectionExplanation.unit.test.js` verifies all eleven version 2 patterns and the evidence bound.
- `node scripts/verify.cjs browser` verifies four-family authenticated Alert persistence, owner isolation, inert guidance text and unchanged historical evidence after version 2 registration.
- `node scripts/verify.cjs all`, `node scripts/verify.cjs telemetry:contracts` and `node scripts/verify.cjs detection:native` cover regressions.
- `node backend/test/detectionEvaluator.benchmark.cjs` compares a warmed evaluator loop with and without evidence snapshots.

In one local paired sample, 1,000 evaluations took 49.4 ms with condition traces alone and 54.5 ms with the snapshot. Maximum compact snapshot and explanation sizes were 1,107 and 346 bytes. The four-family PostgreSQL fixture sampled maximum stored evidence at 1,384 bytes and maximum explanation JSON text at 362 bytes. Its four jobs and alerts finalized in 130 ms, including competing finalization calls. These fixture results do not establish production capacity.
