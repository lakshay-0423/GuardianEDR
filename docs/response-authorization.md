# Response authorization

Only a dashboard owner with an explicit response.diagnose grant can review a health intent. No grants ship with Guardian. A login, enrollment, endpoint ownership or an agent's declaration alone grants no response permission. Require HTTPS directly or through the configured trusted enrollment proxy that overwrites forwarding headers. Only isolated tests use the existing opt-in loopback exception.

## Deployment boundary

A trusted deployment administrator independently verifies the owner, live AgentSession UUID, local health opt-in and declared DIAGNOSTICS v1 HEALTH capability. Record these facts in the SQL-only response_grant table. The following is a parameterized provisioning template for trusted tooling. Never populate it from dashboard input.

```sql
INSERT INTO response_grant
  (endpoint, owner_id, agent, permission, advertised_action, advertised_version,
   local_health_enabled, valid_until)
SELECT a."endpointId", a."ownerId", a.id, 'response.diagnose', 'DIAGNOSTICS',
       1, true, clock_timestamp() + interval '15 minutes'
FROM "AgentSession" a WHERE a.id = $1 AND a."endpointId" = $2 AND a."ownerId" = $3
  AND a."revokedAt" IS NULL AND a."expiresAt" > clock_timestamp();
```

Require one inserted row. Delete the endpoint grant to withdraw permission. Always let PostgreSQL generate a fresh generation on reissue. Updates are blocked. Give the application role SELECT and the row-lock privileges required by PostgreSQL, with no INSERT or DELETE on grants. Use separate migration and provisioning roles. No HTTP grant administration exists. Database administrators remain trusted. There is no live device attestation protocol or operational handler here. Leave production grants empty in the absence of verified declarations. Fixtures simulate these declarations.

The owner separately enables the endpoint via an append-only response_opt_in revision. Every decision locks the endpoint, checks live session and grant rows, and uses the current enrollment. Each request pins generation, revision and initiating dashboard session in response_binding. Reconfiguration invalidates pending confirmations. Revocation or logout prevents use of the former authority. Historical AUTHORIZED rows describe a past decision only. Any future delivery requires full revalidation and separate device trust.

## Action classes and limits

* Read-only diagnostics permit only the fixed HEALTH review. Even this requires per-request password verification.
* Bounded disruption such as process termination is denied. It would require target-specific safety checks and recent authentication.
* Reversible containment is denied. It would require independent approval and verified recovery.

PostgreSQL limits each actor to 90 reads, 20 ordinary writes and 5 confirmation attempts in independent 60-second windows starting at first use. Validated attempts consume quota even on failure. Three unexpired pre-delivery requests may be outstanding per endpoint. Invalid authentication and malformed traffic need upstream abuse protection. Password re-entry inherits existing bcrypt limitations and provides no second factor. Compromised passwords, administrative access and stale manual declarations remain risks.

See [approval workflow](response-approval-workflow.md).
