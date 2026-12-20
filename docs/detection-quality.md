# Detection quality

Run the deterministic rule corpus with `node scripts/verify.cjs detection:quality`. The same tests are part of the backend unit suite. The fixture uses the production Event shape, real template builders, the evaluator, and persisted evidence construction. The template inventory test compares the corpus to the owner rule catalogue to catch missing patterns.

Each synthetic case has a pattern and version, a stable case name, a normalized or deliberately malformed Event, a configured indicator, an expected outcome, and a reason. Positive cases also verify the authoritative source, configured rule identity and version, observed value, severity, confidence, and exact Windows record ID when applicable. The same inputs are evaluated twice for determinism. Optional-field omission includes examples from the persisted contract. The wire contract remains strict.

- **Match** means the configured indicator matches the applicable observation.
- **No match** means a valid applicable observation fails its conditions.
- **Indeterminate** means evidence needed for a decision is unavailable.
- **Not applicable** means the source, operation, category, schema or policy is outside scope.
- **Evaluation error** covers input that the persisted evaluator rejects.

## Rule conformance

The table gives counts **per version**. Versions 1 and 2 had identical outcomes. The production rule inventory supplies the full stable prefixes, required metadata, severity and confidence, and activation semantics. Each pattern has a configured slug suffix. Fixtures do not activate rules in production.

| Pattern | Match | No match | Indeterminate | Out of scope | Invalid |
|---|---:|---:|---:|---:|---:|
| Process basename | 4 | 3 | 2 | 3 | 1 |
| Process image path | 4 | 3 | 2 | 3 | 1 |
| Process parent-child | 4 | 3 | 2 | 3 | 1 |
| File created name | 4 | 2 | 0 | 3 | 4 |
| File protected path | 5 | 2 | 0 | 3 | 4 |
| File rename pair | 4 | 3 | 0 | 3 | 4 |
| Network remote IP | 3 | 4 | 2 | 3 | 2 |
| Network listener | 3 | 2 | 0 | 3 | 4 |
| Network process binding | 2 | 4 | 2 | 3 | 1 |
| Security 4688 basename | 5 | 2 | 0 | 3 | 6 |
| Security 4688 creator-child | 3 | 4 | 2 | 3 | 4 |
| **Per version** | **41** | **32** | **12** | **33** | **32** |

Across 300 evaluations, the binary indicator set had 82 true matches, 64 true nonmatches, 0 false matches and 0 missed matches. Fixture precision was 82/82, recall 82/82, and false positive rate 0/64. The other 154 evaluations comprised 24 indeterminate, 66 not applicable and 64 invalid cases. The corpus is a deterministic conformance suite. Its metrics apply to configured indicators on these cases.

## Reproduction

- `node scripts/verify.cjs detection:quality` runs the labeled corpus.
- `node scripts/verify.cjs all` covers conditional truth tables, rule libraries, policy activation and isolation, historical versions, scheduling, Alert generation, and real Chromium investigation.
- `node scripts/verify.cjs telemetry:contracts` checks the cross-family wire contract.
- `node scripts/verify.cjs detection:native` uses a Windows agent, controlled process and file fixtures, loopback network activity, disposable PostgreSQL and Chromium.
- For native 4688, use the existing isolated Security fixture with effective Process Creation Success auditing and standard UAC for the fixture agent if needed. Audit changes require explicit approval and effective-policy verification after restoration.

See [all pattern contracts](detection-rules/README.md) and the [false-positive analysis](detection-false-positive-analysis.md).
## Native Security and overlap evidence

The authorized Windows run produced two real Security 4688 v2 Events and four persisted Detections under the existing v2 basename and creator-child definitions. It verified exact record strings, source provenance, immutable rule identity, LOW severity and confidence, and deterministic explanation guidance. The unrelated creator did not match. Replay of the committed batch did not duplicate Events or findings. Chromium displayed the native evidence and opened the original Event for all four families.

The two matching process starts also produced two separate PROCESS Detections in the fixture. The PROCESS and WINDOWS_SECURITY results retained separate source Events and rule identities. The fixture used detection-only memberships and produced zero Alerts. The separate Chromium and scheduling suites exercise automatic Alert opt-in.

Audit policy was recorded as No Auditing, temporarily enabled as Success through standard UAC, and verified as No Auditing immediately afterward. Only disposable fixture data was used.
## Native file, network and snapshot observations

In the unelevated replay run, both held process starts and both terminations persisted through snapshot fallback. Both persisted starts supplied an image path and parent name. The separate snapshot fixture captured one of one starts and one of one terminations.

One planned create, modify, rename and delete sequence produced five persisted file Events: one create, two modifications, one rename and one delete. The standalone watcher measured six callbacks in its separate fixture. All five persisted Events were replayed through the v2 file patterns for controlled positive and negative coverage, including exact modification, deletion and rename applicability. One scheduled rename Detection persisted. The extra evaluations were read-only.

The integrated run persisted the IPv4 and IPv6 listener observations, a held TCP connection, and a bound UDP observation. The UDP process-binding v2 check matched the recorded port, address and process name and rejected an unrelated name. Standalone sampling saw three of three short-lived connections per address family absent after close. This measures post-close visibility.

Eight records were present in the protected outage spool and replay drained the spool without duplicating record identities. Before the final TCP and UDP checks, 11 Events had persisted, 11 jobs completed, five Detections persisted and zero Alerts were created under the detection-only policy. A complete count of raw provider observations prior to normalization was unavailable for this integrated run.
## Standalone native WMI rerun

On December 20, 2026, Prompt 43-F1 ran `node scripts/verify.cjs collectors:wmi` through standard Windows UAC. Both native subscriptions initialized and snapshot fallback stayed off. The held process produced 1/1 start and 1/1 termination. WMI truncated the stop name, and the collector correlated it with the cached fixture start, published the termination, and removed the cache entry. After stop, the fixture observed no further callbacks. No collector errors were reported. The single test passed with exit 0.

For three short-lived process launches and exits, native WMI captured 0/3 starts and 0/3 terminations, with zero duplicate observations. Three starts and three terminations were missed, matching the prior TD-001 measurement. The previous unelevated attempt activated snapshot fallback and exited 1 because native subscriptions were unavailable under that token. The elevated rerun left Windows audit policy untouched. The separate Security run had already verified restoration to No Auditing.
