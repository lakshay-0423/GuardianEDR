# Endpoint response threat model

Protect endpoint availability, process and file integrity, management connectivity, operator intent, signing and device keys, journal state, result provenance, privacy and audit history. A malicious tenant can control its own inputs. An attacker may steal credentials, inject telemetry, delay or repeat messages, interrupt either service or control a local administrator account. Consider operator error and loss of backend integrity independently.

## Trust boundaries

| Crossing | Required decision |
|---|---|
| Browser to API | Resolve active session, owner, explicit grant, recent proof and target confirmation server-side |
| Telemetry to investigation | Treat every finding and displayed value as untrusted data with zero execution authority |
| API to database and signer | Freeze approved intent, enforce ownership constraints and independently validate signing policy |
| Backend to device | Authenticate both parties, verify signed target and freshness, obtain an online start decision |
| Worker to privileged helper | Authenticate local caller and revalidate typed intent, target and safety policy |
| Device to audit | Authenticate provenance, verify postconditions and preserve conflicting reports |

## Threats, controls and remaining exposure

| Threat or failure | Required control | Residual exposure |
|---|---|---|
| Compromised dashboard account | Scoped short-lived grants, local opt-in, explicit target and independent containment review | An attacker controlling all factors can misuse granted capabilities |
| Stolen browser session or forged browser request | Session revocation, origin and CSRF controls appropriate to transport, fresh disruptive-action proof | Active malware may act during the freshness window |
| Cross-owner creation or context injection | Resolve ownership in database predicates on every read and mutation, composite keys, indistinguishable hidden IDs | Misassigned ownership requires administrative review |
| Stolen enrollment credential | Single use, expiry, independent device-key verification and disabled response by default | Fraudulent enrollment can consume a token |
| Stolen agent credential or wrong-device routing | Device proof, dedicated audience, endpoint and enrollment binding, independently scoped result checks | Device-key theft can enable impersonation |
| Forged or altered command | Verified TLS, signed immutable envelope, strict algorithm and schema, signed start permit | Compromised trusted software can ignore validation |
| Compromised backend or signing infrastructure | Constrained signing authority, external key custody, local limits, independent audit, emergency trust rotation | A malicious authority can issue valid-looking operations within local limits |
| Replay, duplicate delivery or delayed expired work | Durable command identity, digest, tombstones, trusted time, one-use start and attempt fencing | Journal rollback or clock uncertainty requires suspension |
| Revoked endpoint or session | Recheck authorization immediately before start, fence old generations and reject stale credentials | Revocation cannot undo an effect already in progress |
| Backend restart or lost execution receipt | Transactional state, durable polling, cached results and idempotent receipts | A partition can prolong UNKNOWN |
| Agent restart or interrupted execution | Flush intent before effect, inspect postconditions and reconcile partial state | Some past effects cannot be reconstructed |
| Concurrent conflicting requests | Conditional revisions, exclusive endpoint reservation and explicit recovery precedence | A stuck reservation needs accountable recovery |
| Local privilege escalation | Restricted service identity, authenticated IPC, fixed handlers and independent helper checks | A privileged local attacker may change binaries, journal or results |
| Malicious path or file substitution | Approved roots, handle-based identity and reparse checks, reject aliases and races | Unsupported filesystems remain ineligible |
| PID reuse or ambiguous process identity | Live process handle and verified creation, boot and image evidence | Historical observations can remain ambiguous indefinitely |
| Endpoint network lockout | Independent management path, local deadline, watchdog and out-of-band operator | Simultaneous host and recovery failure requires console intervention |
| Disk exhaustion or audit outage | Quotas, reserved recovery space, preflight and fail closed before start | A failure after mutation may delay durable reporting |
| False success or audit tampering | Device-bound reports, independent observations, append-only database guards and restricted off-host export | A hostile kernel or privileged database administrator can falsify local evidence |

## Escalation and review

On signature, generation or authorization mismatch reject before dispatch and record a sanitized reason. On conflicting terminal reports retain both references, suspend further operations on the endpoint and escalate to a named reviewer. On suspected signer compromise freeze issuance and use the independent recovery channel. Local safety release must remain available during central suspension. Test each control against the [safety gates](response-safety-requirements.md) before enabling its capability.
