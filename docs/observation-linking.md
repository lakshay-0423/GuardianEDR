# Observation linking

`assessObservationPair(left, right, context)` in `backend/src/services/observationIdentity.service.js` compares two normalized stored Event rows and up to 64 explicitly supplied context observations. It returns the relationship, evidence strength, supporting, conflicting and missing field names, an explanation code, and the separate Event references. It is deterministic and performs no reads or writes. Callers are responsible for an authorized scope and a bounded context. No automatic correlation, database links or investigation routes are enabled.

| Relationship | Meaning |
|---|---|
| POSSIBLY_SAME_PROCESS_INSTANCE | Same endpoint and PID, matching executable basename, and a supported source/time pair with no supplied contradictory lifetime evidence. Always limited evidence. |
| POSSIBLE_PARENT_CHILD | Distinct PIDs, same endpoint, matching creator PID and creator basename, and a prior parent start observation in the window. Always limited evidence. |
| SHARED_EXECUTABLE_NAME | Matching basename within the start window. PID is absent or differs. Insufficient evidence for an instance link. |
| UNRESOLVED_IDENTITY | Missing, conflicting, unsupported or ambiguous evidence. |

Cross-source PROCESS and 4688 starts can differ by up to 2 seconds. Candidate parent starts must strictly precede the child and be within 2 seconds. Network observations must be between 0 and 5 seconds after a start. WMI start/stop pairs must be ordered and at most 30 seconds apart. Snapshot starts can support limited cross-source comparisons when the observation is in the same window. Snapshot stop observations are insufficient for an ordered WMI lifetime comparison. These are conservative fixture-tested bounds and do not measure production clock skew or collection delay.

PID reuse, a supplied intervening termination, multiple plausible starts, conflicting image paths, and conflicting or apparently truncated names can prevent a candidate. Matching is case-insensitive with an optional executable suffix. It uses no prefix, fuzzy expansion, filesystem lookup or PID-only link. Absence of a competing supplied Event does not establish its absence on the endpoint. File events provide no process attribution. Identical stored or producer references are delivery identities and produce no cross-observation link. A possible relationship keeps both original Events, Detections, and source-specific provenance intact.

Focused tests use the checked-in V1 telemetry fixtures and labeled timing and PID reuse cases. The existing native detection runner measures held process and Windows network observations against disposable PostgreSQL. Security 4688 fixture evidence is synthetic unless the native Security fixture is separately enabled under authorized audit policy. See [Observation identity](observation-identity.md) for field availability and sources.

The Prompt 49 Windows run observed a held start and stop through `windows.process_snapshot`. The start carried PID, basename, image path and parent PID, and the stop carried its basename. The pair returned `NO_SUPPORTED_TEMPORAL_PAIR` because snapshot timestamps do not establish an ordered WMI lifetime. A Windows IP Helper TCP listener carried a sampled PID and basename, `Listen` state and no remote pair. Comparing it to the separate held process returned `DIFFERENT_PROCESS_IDS`. This run left audit policy unchanged and used the checked-in Security 4688 fixtures. Earlier WMI and native Security results remain documented separately.
