# Phase 8 planning handoff

Planning only. No response capability is enabled or authorized by this document. Phase 7 findings are investigation context. No rule, confidence value or case state may trigger automatic containment.

## Threat model and authority

Assume an attacker can submit misleading telemetry, replay traffic, steal a dashboard session, disconnect an agent or compromise a local account. Consider operator mistakes, stale ownership, service compromise, privileged database edits and an endpoint falsely claiming success. Treat the backend and agent as separate enforcement boundaries.

1. Review a closed set of typed, versioned actions individually. Start with a non-mutating capability check on a disposable machine. Prohibit arbitrary shell, PowerShell, free-form arguments, security software changes and destructive actions. Require a separate design and safety review for each new effect.
2. Require an authenticated, recently reverified operator with an explicit scoped response permission. Ownership alone is insufficient. Show the exact endpoint identity, expected impact, time limit, current state, rationale and recovery route before confirmation. Require a distinct authorized approver for containment. Bind both approvals to the canonical action, parameters, target, expiry and current enrollment. Invalidate approvals on change, revocation or transfer.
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
