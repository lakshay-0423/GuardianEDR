# Agent credential lifecycle

Apply the additive `20261210090000_agent_credentials` migration and deploy the backend and Windows agent together. The migration preserves endpoint identities, ownership, events, alerts, enrollment history, and dashboard sessions. Existing owned endpoints require one owner-authorized recovery because the previous access JWT and stored credential format carry no renewable session. Ownerless endpoints require a separate administrative ownership decision.

## Issuance and renewal

Enrollment issues an access JWT and a separate 256-bit renewable credential. The JWT carries endpoint, device, agent and session IDs, issuance and expiry timestamps, and an agent-only audience. Its default lifetime is 900 seconds, configured with `AGENT_ACCESS_SECONDS` from 30 to 1,800 seconds. `AGENT_RENEWAL_DAYS` sets the absolute session lifetime, default 30 days. Refresh rotates the opaque credential without extending that deadline. PostgreSQL stores only domain-separated SHA-256 digests and retains consumed renewal records for replay detection.

`POST /api/agent/credentials/refresh` accepts `endpointId`, `agentId`, and `renewableCredential` in the JSON body. A successful response supplies `endpointId`, `agentId`, `credentialSessionId`, `agentToken`, `accessExpiresAt`, `renewableCredential`, `renewableExpiresAt`, `heartbeatInterval`, and `storageVersion`. Exchange endpoints use HTTPS and no-store responses, with the existing explicit loopback development exception. Rejection uses a generic 401 and keeps credentials out of application logs.

Renewal, recovery, revocation, heartbeat and process-event authorization serialize on the endpoint row. A consumed secret presented again with the correct binding revokes that credential family. A concurrent replay can invalidate the winning response. A lost response can therefore require owner recovery, including when the agent next presents its old renewable credential. Keep one running worker instance per device and Windows account. An unsuccessful database transaction preserves the preceding valid credential state.

## Owner-authorized recovery

Use a dashboard access token over HTTPS. These management endpoints are scoped to the current endpoint owner.

| Action | Endpoint |
|---|---|
| Revoke agent sessions and unused recovery authorizations | `POST /api/endpoints/<endpoint-id>/credentials/revoke` |
| Issue a 15-minute one-time recovery authorization and replace any previous unused authorization | `POST /api/endpoints/<endpoint-id>/credentials/recovery` |
| Cancel the current unused recovery authorization | `POST /api/endpoints/<endpoint-id>/credentials/recovery/revoke` |

Stop the old worker. Issue recovery authorization and copy the returned `recoveryCredential` securely to the endpoint operator. Inject it into the new worker process as `GUARDIAN_AGENT_Recovery__Token` and set `GUARDIAN_AGENT_Recovery__EndpointId` to the intended endpoint UUID. Start the worker under the Windows account that will run it. After successful recovery, remove both settings and restart normally.

The worker sends the endpoint UUID, collected device UUID, and recovery secret to `POST /api/agent/credentials/recover`. The secret supplies the authorization. Device UUID matching is a consistency check and provides no hardware attestation. Existing sessions remain active until the recovery transaction commits, or until independently revoked by the owner. A successful recovery preserves the endpoint and agent IDs, owner, telemetry, and alerts.

## Windows behavior

DPAPI CurrentUser protects the complete versioned credential set. Replacement uses an encrypted temporary file, a disk flush, and a same-directory move. The worker prefers valid stored credentials. An access token nearing expiry triggers proactive renewal, and heartbeat and telemetry use the same synchronized credential manager. A temporary outage allows use of a still-valid, unrejected access token. The manager backs off with jitter and honors a bounded Retry-After. An expired token pauses authorized operations. Permanent rejection or failed persistence stops the host and requires owner recovery.

On startup without credentials the agent requires enrollment authorization. Corrupt or legacy storage requires explicit recovery. Initial enrollment and recovery retry transient failures up to three total attempts using the same authorization. The workers stay gated until credentials are persisted. If a response was lost, verify whether the endpoint or recovery operation committed before asking the owner to authorize another attempt. The existing in-memory telemetry queue can drop events when full, and shutdown can discard buffered events.

Use `node scripts/verify.cjs all` with the dedicated fixture instance. The enrollment integration suite covers refresh and recovery transactions. The Windows harness runs DPAPI and credential-manager cases with synthetic communication. [Testing setup](testing.md)

Heartbeat metric ordering retains its stream when access credentials rotate within the same R5 session. [Heartbeat architecture](heartbeat.md)
