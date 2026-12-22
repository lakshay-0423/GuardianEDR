# Correlation quality verification

Run `node scripts/verify.cjs correlation:quality` to reproduce the labeled corpus. The corpus covers both shipped version 1 templates. Its 45 scenarios use normalized synthetic Events and handwritten expected outcomes. Four additional checks cover rule inventory, direct observation-identity constraints, a fixture-only alternative rule version, and metric reporting. Quality tests also run in the backend unit suite.

| Rule | Scenarios | True associations | True non-associations | False associations | Missed associations | Indeterminate | Inapplicable | Invalid | Incomplete |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| PROCESS + Security 4688 | 22 | 6 | 3 | 0 | 0 | 8 | 2 | 2 | 8 |
| PROCESS + sampled network | 23 | 7 | 2 | 0 | 0 | 9 | 2 | 2 | 9 |
| Total | 45 | 13 | 5 | 0 | 0 | 17 | 4 | 4 | 17 |

The confusion matrix covers the 18 unambiguous, independently labeled rule-conformance scenarios. Precision and recall were each 13/13. The false-positive rate was 0/5. There were zero abstentions within the binary subset. Incomplete evaluations can overlap other outcomes, so their counts should not be added to the total. The remaining two scenarios model independent episodes whose observed metadata collide because lifetime witnesses are missing. Both produced **possible** suggestions and are separately reported in the [false-association analysis](correlation-false-association-analysis.md).

Time coverage includes inclusive boundaries, equal timestamps, occurrence versus ingestion order, snapshot delay, and a pre-start network sample. The corpus includes PID reuse, a truncated WMI name, malformed payloads, endpoint mismatches, missing attribution, and exhausted limits. Replay and reversed input preserve Event identities. The disposable PostgreSQL scheduling suite covers producer replay, immutable version pins, owner separation, worker replay, overlapping pairs, and preservation of Events outside the reconciliation horizon.

The Chromium workflow checks limited evidence, missing lifetime metadata, distinct original source links, and the display of incomplete coverage on a persisted bounded match. Candidate saturation without an admissible finding produces no dashboard row. A quiet dashboard therefore cannot establish complete coverage.

## Native fixtures

The Windows correlation harness uses a held process, temporary file activity, TCP loopback, and UDP binding. The Security path uses an authorized temporary Process Creation Success policy and a fixture-scoped UAC collector, with verification that the original policy is restored. The harness evaluates only the metadata actually collected. It does not synthesize a verified creation timestamp or a boot identity for any native match.

| Fixture | Observed result on the development host |
| --- | --- |
| Held process via WMI | Start and termination persisted. The start exposed PID, basename, image path, and parent PID. The ordered pair was classified as a possible instance association. |
| WMI start + Security 4688 v2 | The independently persisted Security record preceded the WMI occurrence by 2,922 ms. The two-second evaluator returned `INDETERMINATE` with `NO_ELIGIBLE_CANDIDATES`. Creator metadata and the exact record identity were available. The foreign owner could not open the anchor. |
| Process snapshot + native TCP and UDP | Two possible associations at a 418 ms offset, both LIMITED and LOW confidence. The TCP socket reported Established and unknown direction. The UDP binding had no remote peer or port. |
| Temporary file activity | Real watcher observations survived loss of the batch acknowledgment and replay. The rename matched its own detection rule once. File telemetry did not supply process attribution. |

The native suite passed one end-to-end test. The effective Process Creation policy was **No Auditing → Success → No Auditing**, with the final state verified by the elevated helper. The policy helper and Security collector were the only elevated processes. The Runtime check used `node --test backend/test/connectivity.integration.test.js` with disposable PostgreSQL and the collector, network, detection, correlation, and Security fixture flags. This is the same harness used by `node scripts/verify.cjs correlation:native`. For a Security-enabled run, set `GUARDIAN_SECURITY_FIXTURE=1` and `GUARDIAN_SECURITY_AGENT_UAC=1` within the authorized [Windows audit procedure](windows-security-collector.md).
