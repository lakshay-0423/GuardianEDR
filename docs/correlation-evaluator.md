# Deterministic correlation evaluator

The internal evaluator compares an anchor Event to a bounded set of observations under one immutable CorrelationRuleVersion. It runs on demand through `evaluateOwnedCorrelation(db, input)` or as a pure assessment through `evaluateCorrelation`. Neither path schedules jobs, writes findings, activates rules, or exposes a public endpoint.

## Grammar

Prompt 50's typed grammar is the full rule language. Each rule has one anchor category/type, one candidate category/type, and one relationship predicate. The evaluator revalidates persisted rows and rejects unknown keys, unsupported values and over-limit windows or budgets. Scope supports normalized V1 PROCESS, NETWORK and Security 4688. There are no user expressions or arbitrary field selectors.

| Predicate | Required evidence |
|---|---|
| POSSIBLY_SAME_PROCESS_INSTANCE | Prompt 49's limited source-aware assessment. PID must be corroborated by an executable basename and an eligible source/time pair. Observed conflicts or ambiguous lifetimes can veto the pair. |
| POSSIBLE_PARENT_CHILD | Prompt 49's limited creator assessment. Requires a strictly earlier parent start, creator PID and creator basename, and compatible lifetime context. |
| SHARED_EXECUTABLE_NAME | Exact equality after Prompt 49's Windows basename normalization, within the two-second name comparison window. This is name-only evidence even when other metadata happens to agree. |

There is no strong identity predicate. The versioned rule carries severity, LOW confidence, and bounded rationale and limitations. Missing fields never satisfy a relationship or serve as negative evidence. The evaluator emits no technique mappings.

## Time and candidate coverage

The rule uses the inclusive UTC occurrence interval `[anchor − windowMs, anchor + windowMs]`, with a hard maximum radius of 30,000 ms. Pair ordering is by occurrence and then database Event UUID. Prompt 49 applies additional source tolerances: ±2 seconds for cross-source starts, up to five seconds after a start for sampled network observations, and up to 30 seconds from WMI start to WMI stop. Parent observations must strictly precede the child within two seconds. Equal timestamps can support cross-source starts. Ordering alone establishes no causality or clock accuracy.

The database reader requires owner, endpoint, anchor and rule-version UUIDs. It checks ownership in the anchor, candidate, and context predicates. It retrieves the candidate category/type with the endpoint/category/type/occurrence index and takes at most `maxCandidates + 1`, capped at 65. The separate context query reads only process starts, process stops and Security starts, within the same interval extended by two seconds, and takes at most 65. The extra row detects overflow. More than 64 lifetime observations or candidates beyond the rule cap yield `INDETERMINATE` before pair evaluation. Name-only comparisons need no lifetime query. Filtering and bounded results constrain application work. A dense time slice can still require PostgreSQL to inspect additional index entries.

Reads share a read-only-in-use PostgreSQL repeatable-read snapshot. A late Event becomes eligible on a later evaluation if its occurrence is still in the selected window. Two evaluations with identical input produce equivalent results. A subsequent snapshot can include a different observation set. No watermark or finalized episode exists in this milestone.

## Outcomes and evidence

| Outcome | Interpretation |
|---|---|
| MATCH | At least one eligible pair satisfied the typed predicate and has bounded evidence. |
| NO_MATCH | The evaluated applicable pairs have concrete disagreement and no indeterminate pair. This applies only to the inspected observations. |
| INDETERMINATE | Missing or ambiguous identity, no eligible observations, saturated coverage, or inability to retain evidence for a possible match. |
| NOT_APPLICABLE | The anchor is unavailable to this owner, falls outside the rule, or every inspected pair is outside the predicate's semantics. |
| EVALUATION_ERROR | Invalid request, persisted rule or normalized observation, inconsistent scope, or failed candidate read. The output carries a sanitized code. |

Output includes the rule UUID/key/version, endpoint, severity/confidence, limitations, outcome, incomplete flag where applicable, and counts. Each evidence entry has both Event IDs and sources, signed occurrence delta, identity classification, evidence strength, explanation code, and supporting, conflicting, and missing field names. Raw paths and command lines are excluded. The per-entry UTF-8 budget is 256–1,024 bytes. Optional field lists can be omitted with a marker. An entry whose core exceeds the budget is omitted and counted. A match without a retained entry cannot increment the match count.

At most 64 pairs can match. Observations are normalized once per input collection, and each pair checks at most 64 lifetime observations. Application work is bounded by sorting 64 candidates and comparing at most 4,096 candidate/context combinations. Evidence is limited to at most 64 KiB of entries plus bounded result framing and rule metadata.

## Reproduction

- `node scripts/verify.cjs correlation:evaluator` runs the focused unit tests and disposable PostgreSQL checks.
- `node backend/test/correlationEvaluator.benchmark.cjs 200` uses 20 warm-up evaluations, then measures the full 64-candidate and 64-context path with 32,767-character synthetic context image paths. It checks 64 matches, deterministic reordering, truncation behavior, and the evidence budget.

A local Windows x64 Node 24.13.0 run measured 13.433 ms median, 23.451 ms p95, and 36.312 ms maximum over 200 evaluations. The result serialized 28,343 bytes of evidence. This benchmark isolates evaluator work and excludes database I/O and concurrent execution.
