# Correlation false-association analysis

The shipped rules provide low-confidence context for investigation. A process start and Security 4688 can describe the same creation while remaining distinct source observations. A TCP sample or UDP binding can share a possible process owner without establishing causality, network direction, or a remote UDP peer.

| Situation | Expected interpretation |
| --- | --- |
| Different PIDs with the same executable basename | Reject a shared-instance association. |
| PID reused with a recorded intervening termination or competing start | Identity is indeterminate. |
| PID reuse with both lifetime witnesses missed | Nearby PID and basename can suggest a possible link between independent fixture episodes. Both such stress cases produced a suggestion. Neither had strong evidence. |
| Truncated WMI names, absent attribution, or conflicting paths | Retain the missing or conflicting evidence. PID or basename alone is insufficient. |
| Multiple plausible parents or unattributed file operations | Keep the identity unresolved. File watcher operations provide no responsible process. |
| Scope mismatch | Reject the input. Database access remains bound to the authenticated owner's endpoint. |
| Candidate or lifetime context exceeds a configured cap | Report incomplete evaluation. No exhaustive non-association can be inferred. |

Ordinary process startup, TCP loopback, and UDP binding can satisfy rule predicates. The corpus tests that behavior separately from known unrelated observations. Its 18 binary cases measure conformance to those controlled inputs. The two deliberately hidden lifetime collisions measure a different failure mode and are reported separately so they cannot be mistaken for true associations.

TD-002 remains open because collected contracts lack trusted boot/session and process-instance creation identity. TD-001 remains open for short-lived WMI observations. Snapshot delay, sampling gaps, absent file process attribution, and Security audit/channel dependencies can all limit correlation. Late reconciliation is bounded and cannot reconstruct telemetry the collector never captured. No real-world attack precision, recall, or false-positive rate follows from this corpus.
