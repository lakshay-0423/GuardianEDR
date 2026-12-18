# Deterministic rule evaluator

Prompt 33 implements the pure evaluator for the [Phase 6 rule and data contracts](detection-data-model.md). The module has no database, network, clock, filesystem, notification or alert dependencies. Prompt 34 will supply committed events and policy membership from the scheduling layer.

## Entry points and applicability

`backend/src/services/detectionRuleEvaluator.js` exports `evaluateRule(event, rule, policy?)` for one-shot evaluation and `compileRule(rule)` for repeated evaluation. Compilation validates the bounded definition and builds a closure from fixed operators. On success it returns `{ ok: true, evaluate }`. On validation failure it returns `{ ok: false, error: "INVALID_RULE" }`. Compilation captures the rule scope and copies membership lists. It retains no shared cache. Reuse the compiled evaluator for the same immutable version.

Supply the stored Event row or the production `projectEvent` projection with the original `payload`. The evaluator reads `category`, `eventType`, `schemaVersion`, `source`, and `payload`. A dashboard projection that omits the raw typed payload is insufficient. Given a Prisma rule version, form the input from its `definition` plus the associated rule's `key` and the version row's `version` and `category`. See the [field registry](detection-data-model.md#rule-grammar-and-field-registry).

An optional policy input has `revisionId` (UUID), `ruleKey`, `ruleVersion`, and Boolean `enabled`. The caller resolves this permit from the sealed policy revision. The evaluator rejects a permit bound to another rule identity and skips a disabled rule. Calls without a policy support isolated evaluation. Scheduling must supply the pinned policy and enforce membership and ownership outside the evaluator.

Scope is evaluated before reading payload. Legacy null schema versions return `NOT_APPLICABLE` with `LEGACY_EVENT`. Other scope mismatches have specific explanation codes for category, version, type or source. A disabled policy returns `POLICY_DISABLED`. Applicable rows use the production version-specific payload validator. The wire validator still checks future skew during ingestion. Persisted Security observation syntax is checked without consulting the current time.

## Operators and groups

| Operators | Semantics |
|---|---|
| `equals`, `notEquals`, `in` | Exact primitive comparison using the field's declared type. No string-to-number conversion. |
| `greaterThan`, `greaterThanOrEqual`, `lessThan`, `lessThanOrEqual` | Finite integer comparisons within the field's contract. |
| `contains`, `startsWith`, `endsWith` | Literal, case-sensitive string comparisons on permitted text fields. Empty search operands are rejected. |
| `exists` | True for a present non-null value, including zero and a valid empty string. False for a missing nullable field or explicit null. |

Comparisons other than `exists` return `INDETERMINATE` for absent nullable or null data. This includes `notEquals`. A missing required field, a wrong primitive such as a Boolean where the schema expects a numeric field, or a malformed payload returns `EVALUATION_ERROR`. The evaluator keeps missing and explicit null distinct in its trace. Conditional availability still follows the source contract. For example, a UDP endpoint lacks remote peer metadata.

Groups run left to right. `all` short-circuits on the first false predicate or group, and `any` on the first true one. When there is no decisive result, an unknown child makes the group indeterminate. Otherwise all children must be true for `all` and at least one must be true for `any`. Group nodes have one to sixteen children. The grammar rejects empty groups and has no negation group. Short-circuited conditions have no trace entries.

String comparisons preserve the observed case and representation, including Windows separators. Grammar v1 uses literal comparison for IP text as specified in Prompt 32. An IPv4 address is distinct from an IPv6 address. Equivalent alternate IPv6 spellings compare differently, scopes and wildcard literals are preserved, and port zero remains a real value. CIDR and address equivalence can be considered in Prompt 37 as explicitly versioned operators. Security record IDs remain decimal strings in the Event payload and are outside the rule allowlist. The evaluator does not resolve paths or addresses.

## Outputs and bounds

Every result includes `outcome`, `explanationCode`, rule identity when known, optional policy revision identity represented by a nullable field, and `evidence`. Outcomes are `MATCH`, `NO_MATCH`, `NOT_APPLICABLE`, `INDETERMINATE`, and `EVALUATION_ERROR`. Fixed codes distinguish `INVALID_RULE`, `INVALID_POLICY`, `INVALID_EVENT`, and `INTERNAL_EVALUATION_FAILURE`. Results carry no exception text or stack trace. Matches express an observed condition and leave incident interpretation to the investigation layer.

Evidence contains `conditions` and `truncated`. Each traced leaf includes its positional ID (for example `0.1.0`), field, operator, availability (`PRESENT`, `NULL`, or `MISSING`), and outcome. Only configured evidence fields can add their original observed and expected values. A missing field omits the observed value. Null stays null. Values that exceed a 512-byte JSON budget are omitted and set `truncated`. At most 16 leaves are recorded, also bounded by a cumulative 6,000-byte budget for serialized entries. The trace is deliberately incomplete when either limit is reached. Evaluate the full applicable expression subject to short-circuiting even after the evidence limit.

The existing grammar caps definitions at 16 KiB, 64 nodes, depth five, and 24 list operands. Each validated event has a bounded, flat primitive payload. Evaluation accepts own data fields only and rejects proxies, inherited payload objects, accessors, and prototype keys. Long valid telemetry strings keep their original matching semantics under the telemetry limits. No data is executed as code. Results and explanation codes are deterministic for the same typed event, rule, and policy. Orchestration supplies any persisted evaluation timestamp.

## Synthetic examples and checks

The test-only library in `backend/test/detectionEvaluator.fixture.js` exercises process PID bounds, file path presence, local network port ranges, and Security event ID 4688. The unit suite also checks a literal Windows path prefix, unknown parent metadata, exact membership, and mixed groups. All 14 generated Windows wire envelopes across the eight registered event types also run through the evaluator after production normalization and projection.

- `node --test backend/test/detectionRule.unit.test.js backend/test/detectionEvaluator.unit.test.js`
- `node scripts/verify.cjs telemetry:contracts`
- `node scripts/verify.cjs all` with isolated PostgreSQL fixtures
- `node backend/test/detectionEvaluator.benchmark.cjs` for 1,000 compiled evaluations over four repeated synthetic projections. The measured loop includes validation, matching, assertions and evidence serialization. It excludes compilation, ingestion and persistence.

One Windows development run completed 1,000 evaluations in 32.9 ms, about 30,400 evaluations/s. Maximum serialized evidence was 178 bytes and end-of-run process RSS was about 64.2 MiB. The run measured this synthetic evaluator loop only.
