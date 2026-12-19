# Detection severity and confidence

Severity expresses the potential impact of a matching observation under its reviewed rule. Confidence expresses the quality and specificity of the evidence supporting that match. Confidence is ordinal and has no calibrated probability.

| Severity | Meaning |
|---|---|
| LOW | Limited-impact observation or policy match that can merit contextual review. |
| MEDIUM | Security-relevant evidence with enough context to warrant investigation. |
| HIGH | Strong evidence supporting a potentially significant security consequence. |
| CRITICAL | Strong evidence of an urgent severe condition under an explicitly justified policy. |

| Confidence | Meaning |
|---|---|
| LOW | A match with meaningful identity, attribution, or interpretation ambiguity. |
| MEDIUM | Specific reported fields support the observation, with provider and context limitations. |
| HIGH | Strong, specific and sufficiently complete evidence supports the stated conclusion. |

The eleven built-in patterns remain LOW severity. Basenames, process name pairs, and remote address observations are LOW confidence. Exact paths, rename pairs, and bindings are MEDIUM confidence in the observation. Each version 2 definition includes the reviewed severity and confidence rationale, limitations and bounded investigation guidance. Version 1 definitions and configured activation remain intact. A policy selects an immutable version explicitly. See the [rule inventory](detection-rules/README.md).

No dynamic scoring or contextual severity adjustment is used. The deterministic evaluator keeps existing applicability and missing-field behavior. Missing nullable comparison evidence is indeterminate unless another group condition determines the result. Invalid required metadata fails validation. The worker snapshots effective severity and confidence, and generated Alerts copy the Detection's severity. Retries and later versions preserve historical results.
