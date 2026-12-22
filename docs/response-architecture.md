# Authorized endpoint response architecture

Prompt 61 proposes a default-off extension to the Express and PostgreSQL application. [Threats](response-threat-model.md) and [action gates](response-safety-requirements.md) govern every subsequent milestone.

## Current boundaries

At 9c1938e, backend/prisma/schema.prisma gives Endpoint a nullable ownerId, separate connectivity and containment fields and heartbeatReceivedAt. An ownerless endpoint is ineligible. DashboardSession and the ticket-based dashboard socket support authenticated investigation. A socket hint prompts an authorized read. It carries no command or evidence. Alerts, Detections, correlation findings and cases supply optional same-owner context only.

backend/src/services/agentCredentials.service.js binds access to endpoint and session, checks renewal ownership and supports revocation. agent/Program.cs wires HTTP clients, AgentCredentialManager, renewal, heartbeat, telemetry delivery and four monitoring services into the .NET worker. HeartbeatHostedService uses a session stream and sequence. WindowsAgentCredentialStore and DurableTelemetrySpool use CurrentUser DPAPI. Service installation, a privileged response identity and durable command execution require separate validation.

## Proposed flow

```mermaid
flowchart LR
  U[Operator browser] -->|Session and fresh proof| A[Express authorization]
  A -->|Atomic intent and audit| P[(PostgreSQL)]
  P -->|Authorized immutable intent| S[Restricted signer]
  S -->|Signed envelope| P
  W[Windows worker] -->|Authenticated TLS pull| A
  A -->|Bound command and start decision| W
  W --> J[Protected journal]
  J --> H[Allowlisted local handler]
  H --> V[Postcondition verifier]
  V -->|Durable result via worker| A
  A -->|Result and audit transaction| P
```

Keep the browser, backend, signer, network, agent and privileged helper as distinct trust boundaries. Use a separate bounded agent polling loop with jitter, deadlines and one in-flight command per endpoint. Reserve independent capacity for heartbeat, renewal, results and emergency recovery. Back off on outages. Bound pending work per owner and endpoint and reject excess before acceptance. SQL row locks, conditional revisions and a unique active endpoint slot serialize conflicting actions. A recovery operation must explicitly supersede the affected command under the same lock. Never hold a database transaction over a network call.

## Authority and persistence

Derive the operator from a live dashboard session. Require a separately administered, expiring user, endpoint and action grant, current ownership, endpoint opt-in in server policy and local configuration, and advertised handler compatibility. A global administrator role is unnecessary. Deny self-grant, ownerless and foreign access. Require recent step-up authentication for disruptive effects and explicit confirmation of target identity, impact, reason, rollback and expiry. Confirmation by the requester counts once. Independent containment approval requires a future distinct authorized principal. Recheck the full decision at authorization, signing, delivery and start. Revoke pending authority on logout, grant withdrawal, ownership change, recovery or agent revocation. Already-started work requires reconciliation.

Store request UUID, actor, endpoint, typed parameters, deadline, policy revision and expected target state. Uniqueness on actor, endpoint and request UUID returns the original operation for identical retries and conflicts on changed intent. Composite ownership references bind context and results. Freeze a globally unique command UUID and exact approved bytes at authorization. Store attempts separately with fresh UUIDs and fencing generations. Each revision-checked transition commits an append-only audit entry with server time, actor or system identity, previous and next state, reason code and references. Abort on audit failure. Redact secrets, paths and raw payloads. Reconcile signing retries against the frozen intent before publishing. Store terminal receipts and audit atomically before acknowledging results.

## State machine

```mermaid
stateDiagram-v2
  [*] --> CREATED
  CREATED --> AWAITING_AUTHORIZATION
  AWAITING_AUTHORIZATION --> AUTHORIZED
  AUTHORIZED --> AVAILABLE
  AVAILABLE --> ACKNOWLEDGED
  ACKNOWLEDGED --> STARTED
  STARTED --> SUCCEEDED
  STARTED --> FAILED
  STARTED --> UNKNOWN
  UNKNOWN --> SUCCEEDED
  UNKNOWN --> FAILED
```

The diagram shows normal progress. The following rules complete the transition set.

* Record delivery attempts while AVAILABLE. ACKNOWLEDGED requires durable agent receipt. Redelivery retains the command ID. A receipt proves custody only.
* From CREATED through ACKNOWLEDGED allow REJECTED for a denied prerequisite, EXPIRED at the deadline or CANCELED by an authorized operator, only before a start permit is issued. A single compare-and-set decides the start versus cancellation race.
* STARTED conservatively reserves execution when the server commits a short-lived, one-use start permit. Record actual local start separately. If delivery of the permit or execution is uncertain, enter UNKNOWN. Expiry after start cannot establish failure. Never reissue a start permit for uncertain work.
* SUCCEEDED requires verified postconditions. FAILED requires evidence of a known unsuccessful outcome including any partial state and recovery obligation. UNKNOWN blocks conflicting work until evidence resolves it or a separately approved recovery takes control. All other final states are terminal. Corrections append evidence.

## Authenticity and replay

Certificate-validated HTTPS protects the live channel and server identity. Development loopback HTTP is ineligible. Require a dedicated response audience, an active R5 session and proof of possession of a separately provisioned device key. The agent initiates outbound requests. Bind delivery, receipts and results to the authenticated endpoint, enrollment generation, command digest and attempt. Refuse redirects. A stolen enrollment token alone cannot enable response or enroll a trusted device key.

Use standard JWS with an explicitly pinned algorithm such as ES256 through maintained JOSE libraries on Node and .NET. Verify the original signed bytes with a fixed profile, strict type and schema, size limits and duplicate-key rejection. Include issuer, audience, key ID, command UUID, endpoint and enrollment generation, action version, exact parameters, policy and approval references, issue time, validity interval and preconditions. Sign a separate short-lived start permit bound to the envelope digest and attempt. Reject untrusted key URLs, stale generations, invalid time or uncertain local clock. Require a fresh online check before effects. A residual race exists between the final check and local execution.

Provision a pinned trust root through a verified installer or separate administrative channel. Protect device private keys with Windows key storage and service ACLs. Keep signing keys outside the web process in a restricted signing service or key vault. Publish root-signed, monotonically versioned key manifests with overlap, expiry and emergency revocation. Persist the highest accepted version under protected storage. Block starts on stale trust data. On compromise suspend grants, invalidate pending commands, rotate keys and independently reprovision compromised roots. A compromised trusted signer can authorize apparently valid envelopes. Local allowlists and safety checks still apply.

Persist verified receipt and a durable pre-effect marker locally before dispatch. Key the journal by enrollment generation and command UUID, rejecting changed digests. Duplicate attempts return recorded status. Persist bounded signed results before sending, retry until the server returns a durable receipt and deduplicate by command and result identity. Reject conflicting results and stale completions into audit review. On restart inspect postconditions for unfinished entries and report UNKNOWN when ambiguous. Never repeat an uncertain effect. Retain replay tombstones beyond all validity and retry windows. If journal integrity is lost, disable execution pending reauthorization. External side effects cannot be guaranteed exactly once.
