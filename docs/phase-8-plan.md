# Phase 8 implementation plan

Prompt 61 defines the [architecture](response-architecture.md), [threat model](response-threat-model.md) and [safety gates](response-safety-requirements.md). The following sequence is proposed. Each milestone requires its own review and acceptance. An unmet gate leaves that capability disabled.

| Prompt | Deliverable | Acceptance evidence |
|---|---|---|
|62|Typed request, command, attempt, result and audit models|Disposable fresh and populated migrations, invalid ownership links rejected|
|63|Explicit grants, endpoint opt-in and recent authentication|Two owners, stolen session, revocation and default denial|
|64|Request, confirmation and cancellation workflow|Revision races, idempotency conflicts and audit rollback|
|65|Signed envelopes and trust bootstrap|Cross-runtime vectors, rotation, expiry and revoked keys|
|66|Authenticated pull, start authorization and result receipts|Wrong endpoint, stale generation and lost acknowledgment tests|
|67|Protected Windows journal and dispatcher|Crash, full disk, replay and conflicting claims with simulated effects|
|68|Read-only diagnostics pilot|Bounded redacted response and least-privilege checks|
|69|Operator console and audit review|Chromium permission checks, confirmation, uncertainty and account switching|
|70|Live process identity and restricted termination review|Disposable target, PID reuse and protected target rejection|
|71|Quarantine and restoration design validation|Simulate both directions and interrupt every storage step|
|72|Paired quarantine and restore pilot|Disposable files, integrity, collision and recovery checks|
|73|Independent approval model and containment simulation|Distinct authorized identities, lockout and emergency release drills|
|74|Separately authorized containment and release pilot|Dedicated VM, independent console, verified automatic rollback|
|75|Phase acceptance and deployment review|Recovery, security, capacity and residual risk sign-off per action|

Planning only. No response capability is enabled or authorized by this document. Phase 7 findings are investigation context. No rule, confidence value or case state may trigger automatic containment.

## Threat model and authority

Assume an attacker can submit misleading telemetry, replay traffic, steal a dashboard session, disconnect an agent or compromise a local account. Consider operator mistakes, stale ownership, service compromise, privileged database edits and an endpoint falsely claiming success. Treat the backend and agent as separate enforcement boundaries.

1. Review a closed set of typed, versioned actions individually. Start with a non-mutating capability check on a disposable machine. Prohibit arbitrary shell, PowerShell, free-form arguments, security software changes and destructive actions. Require a separate design and safety review for each new effect.
2. Require an authenticated, recently reverified operator with an explicit scoped response permission. Show the exact endpoint identity, expected impact, time limit, current state, rationale and recovery route before confirmation. The current single-owner model supports confirmation only. Remote containment stays blocked pending an independently authorized second principal and reviewed delegation model. Bind each decision to the canonical action, parameters, target, expiry and current enrollment. Invalidate approvals on change, revocation or transfer.
3. In a transaction, recheck endpoint ownership, capability, policy, approval freshness and expected state revision. Allocate a command UUID and operator request UUID. Scope idempotency to operator and endpoint. Return the existing operation for identical retries and reject changed content. Commit immutable intent and initial audit together. Fail closed if either write fails.

## Delivery and results

* Use certificate-validated TLS and authenticated endpoint-bound delivery with separate command audience, short-lived credentials and revocation checks. Treat WebSocket messages only as hints. Authenticate each envelope and bind version, identity, endpoint, enrollment epoch, issue/expiry times and exact typed payload. Define key protection and rotation before implementation.
* The agent validates the envelope, local allowlist, audience, epoch, time and policy before accepting and immediately before acting. Reject stale, malformed or ambiguous requests. Persist a protected bounded execution journal before side effects. Return a recorded result on duplicate delivery. A crash during execution requires state inspection before any retry.
* Track requested, approved, delivered, acknowledged, executing and verified outcomes separately. Include rejected, expired, cancelled, failed and unknown states. Expiry prohibits starting an action. Missing acknowledgment leaves uncertainty. A delivery receipt proves neither execution nor enforcement. Bind results to command, endpoint and attempt. Check observed postconditions independently where possible. Record disagreement for operator review.
* Append actor, approval, target, reason, request identity, policy revision, server time, transition, sanitized outcome and recovery references atomically. Exclude credentials and raw requests. Restrict reads, plan retention and external integrity monitoring, and document administrator tampering limits.

## Safety and recovery gates

Keep the network client unprivileged. Any future privileged helper must authenticate local callers, expose only reviewed operations, validate all inputs again and hold minimal permissions. Never execute analyst text. Keep connectivity, desired containment and verified enforcement distinct. An offline heartbeat cannot prove isolation or release.

Before containment trials, demonstrate reversible changes with a protected prior-state snapshot, short local expiry, independently available recovery channel, scoped release authorization and a tested offline emergency procedure. Verify restoration after reboot, backend loss, rule conflict and partial execution. Stop rollout on uncertain state, loss of management access or failed rollback. Require a named recovery operator and out-of-band console access.

Use disposable, explicitly enrolled lab VMs with snapshots and deny production targets. Exercise two-owner authorization, revoked credentials, stale approvals, replay, clock skew, concurrent requests, restart at each transition, blocked audit writes and false success reports. Require signed builds, protected keys, migration preflight and restore tests, monitored delivery limits, audit export, incident runbooks and independent security review before any production pilot. Each implementation milestone requires separate authorization.
