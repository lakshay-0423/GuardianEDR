# Agent validation of inert health requests

Response remains opt-in. The only local handler returns the constant INERT_HEALTH. It reads no additional endpoint data and performs no external action. The [transport](response-command-delivery.md) acknowledges custody only.

## Provisioning change

Provision the [signer pin](response-command-trust.md) through an authenticated administrative channel. The JSON file now also requires EndpointId and SessionId (the endpoint and current AgentSession UUIDs) and HealthEnabled set to true. Missing or old configuration fails closed. Keep the pin read-only to the agent. Use a different device key, pin binding and journal for each enrollment. The worker requires Response:HealthEnabled and rereads local settings and the pin before processing and immediately before the inert handler. Enabling an initially disabled worker requires restart.

Response:ReceiptFile is now the protected journal location. Provision a **fresh path** during upgrade, after withdrawing prior grants and allowing outstanding offers to expire. Keep the old Prompt 64 receipt for review. It cannot serve as a journal. See [recovery](response-replay-protection.md).

## Validation order

1. Acquire current credentials through AgentCredentialManager and check local enablement and enrollment binding. Recover the protected journal. Request at most one item over the configured authenticated transport.
2. Under an exclusive journal guard, validate the current endpoint and enrollment, credential deadlines, local capability and pinned key lifetime. Require the exact protected ES256 header including the configured kid. Verify the original signing input using .NET ECDsa and the pinned P-256 public key.
3. Require a nonempty command, request and approval UUID, a 64-digit hexadecimal request fingerprint and the strict time bounds below. Reconstruct the only accepted serialization including guardian.health.v1, endpoint, session, device SPKI digest and DIAGNOSTICS v1 with exactly the HEALTH profile. Extra, repeated or altered properties fail. The protocol has no separate environment claim. Use separate trust roots, enrollment identities and service URLs per environment.
4. Compare the signed intent with durable history. Revalidate before the fixed local dispatch. Invalid envelopes never receive a successful custody acknowledgement. No unverified data can fill the journal with arbitrary command IDs.

## Time and authorization

The server floors UTC issuance and expiration to Unix seconds. The signed expiration is already capped by the authorization, grant, session, agent and key deadlines. There is no independent authorization expiry field. Only the server can check live cancellation or revocation. The agent checks its local UTC clock on each validation. Issuance may lead local time by at most two seconds. Expiration is exclusive with no grace. Reject nonpositive lifetimes, lifetimes over 61 seconds, issuance older than 61 seconds and envelopes extending beyond the pin. The signer targets at most 60 seconds. The separate device proof has a 15-second freshness bound.

This assumes synchronized clocks. Neither the local clock nor a manual pin provides independent time attestation. A rollback cannot authorize disruptive execution because there is no such handler. A cancellation racing an in-flight offer may still leave a local inert record. A future external effect would require independent online start authorization.

## Verification

On Windows run `dotnet build agent.tests --no-restore`, `dotnet run --project agent.tests --no-build -- --filter "response journal"`, `node scripts/verify.cjs response:delivery` and `node scripts/verify.cjs all`. The Node commands require disposable PostgreSQL. The HTTP fixture exercises the production client with renewal and ephemeral keys. It does not qualify production installer permissions or physical key provisioning.
