# Detection false-positive analysis

## Benign matches and Alert noise

The corpus deliberately contains one clearly benign indicator collision for every pattern and version. All 22 matched as configured. The cases include ordinary software names, legitimate launchers, watched file saves and renames, loopback services, and routine 4688 process creation. These collisions show why indicator conformance and security effectiveness must be measured separately. This workload has no malicious ground truth, so malware precision, recall and a representative real-world false-positive rate are unavailable.

A benign process may produce separate PROCESS and WINDOWS_SECURITY Events. Each observation retains its source identity and rule provenance. A policy that opts both memberships into Alert creation can produce multiple findings for the same activity. Existing policy tests verify opt-in behavior, disabled membership, preview agreement, stale activation and owner isolation. Keep Alert generation selective and investigate each source in context. PID alone is insufficient to correlate activity across sources.

## Case and comparison semantics

Versions 1 and 2 retain literal, case-sensitive name and path comparisons. A differently cased name or path can miss an indicator even when a deployment treats those strings as equivalent. Case-sensitive directories, Unicode normalization, aliases, drive mappings and differing path representations prevent a universal interpretation of Windows path equivalence. Equality has no prefix or directory-membership meaning. No backend filesystem resolution or rule version change was introduced.

Network comparisons preserve `ipEquals` canonicalization. Equivalent spellings of the same IPv6 address match. Scope participates in identity. IPv4-mapped IPv6 remains a distinct representation from IPv4. A wildcard listener is a binding observation with limited exposure context. UDP bindings lack peer evidence.

## Interpreting a missing finding

Check collection, validation, durable acceptance and persistence first. Then check the effective policy, Event applicability, required metadata, the literal comparison, and job completion. An absent Alert can also result from an opted-out membership. This separates a collection gap from a correctly rejected observation or an evaluator defect. Mutable PIDs and timestamps do not establish lineage or incident duration.

| Debt | Effect on quality | Mitigation and follow-up |
|---|---|---|
| TD-001 WMI short-lived activity | The original and Prompt 43-F1 native runs each missed 3/3 short starts and 3/3 short terminations | Use separate source coverage and assess provider improvements in collection work |
| TD-002 PID reuse | PID-only identity can associate the wrong process. Prompt 49 validates limited candidates and rejects ambiguous lifetimes. | Preserve endpoint, source and Event identity. Verified creation and boot/session identity remain unavailable. [Identity matrix](observation-identity.md) |
| TD-003 watcher overflow | File observations can be lost before delivery | Use scoped watched roots. Revisit bounded reconciliation in collector reliability work |
| TD-009 4688 only | Other Security audit activities are outside collection scope | Assess additional providers and schemas in a future collection milestone |
| TD-010 Security replay | Agent downtime can leave a gap | Revisit bookmark and replay support in collector reliability work |
| TD-011 audit prerequisites | A misconfigured or inaccessible channel can yield no observations | Verify effective policy and access during deployment |
| TD-012 burst admission | Records can be rejected before durable acceptance | Size and profile the complete production pipeline before setting capacity expectations |
| Network sampling and collector health | Short-lived activity can escape sampling, and heartbeat cannot establish collector health | Use bounded polling fixtures. Revisit measured coverage and health in operational hardening |

The existing coverage limits remain open. They constrain production claims. This milestone checks the supported rule and fixture contracts. See the [Phase 5 debt register](phase-5-completion.md#technical-debt-and-readiness).

The Prompt 43-F1 WMI fixture initialized both native subscriptions and captured the held process start and termination. The short-lived misses happened before normalization or evaluation. No normalized input existed for those rule evaluations, so the misses are collection gaps outside the binary rule metrics.
