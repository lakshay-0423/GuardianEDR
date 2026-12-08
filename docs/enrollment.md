# Secure endpoint enrollment

Dashboard users authorize new agents by issuing a single-use enrollment token. An enrollment token authorizes creation of a new endpoint under its issuing user's account. Windows MachineGuid is inventory and a uniqueness key. It can be read or duplicated by a cloned image. It provides no hardware attestation, platform integrity guarantee, or protection against a compromised host.

## Migration and rollout

Use the existing Prisma 6 client and the intended database configuration. Back up the database through your normal operational procedure, then run the checked-in migration from `backend/`.

```powershell
npm.cmd run prisma:generate
.\node_modules\.bin\prisma.cmd migrate deploy
.\node_modules\.bin\prisma.cmd migrate status
```

`20261208090000_secure_endpoint_enrollment` adds only the enrollment table, foreign keys, checks and indexes. Endpoint ownership stays nullable for historical data. No existing endpoint, telemetry, alert, user or refresh record is rewritten. The owner FK restricts user deletion while enrollment history exists. The endpoint FK clears the association if an endpoint is later deleted and keeps the token record. Existing telemetry deletion rules still apply to administrative endpoint deletion.

Configure `AGENT_JWT_SECRET` before issuing enrollment tokens. Keep the current agent signing secret for compatibility with existing owned agents. New agent JWTs use the existing audience and issuer, default to 30 days and require a configured lifetime from one second to 365 days. The bootstrap token cannot authenticate heartbeat, event ingestion, dashboard APIs or dashboard sockets.

Coordinate the backend migration and Windows agent upgrade. Existing agents with valid credentials on owned endpoints can continue authenticating. Ownerless devices and their stored data are preserved. Ordinary enrollment cannot claim them or issue credentials for them. Their existing credentials cannot send heartbeat or telemetry, and dashboard REST views exclude their records. Review provenance and ownership through an authorized administrator and plan secure credential recovery before any administrative ownership migration. There is no public claiming API.

Endpoint, heartbeat and alert WebSocket messages are temporarily paused for all dashboard users. The server still handles socket connections and marks stale endpoints offline. Reload the dashboard for fresh data. R2 covers broader REST authorization and R3 covers recipient-scoped socket delivery and authentication lifecycle.

## Transport

Use HTTPS for remote enrollment and enrollment management, including dashboard login, secret handoff and subsequent agent traffic. The current backend HTTP listener expects a reverse proxy to terminate TLS. Set `ENROLLMENT_TRUSTED_PROXY_IP` to the immediate proxy's dedicated source IP and restrict access to the backend listener to that proxy. Configure the proxy to overwrite incoming `X-Forwarded-Proto` and set it to `https` only for requests received over TLS. Keep the upstream link private or encrypt it. The app checks that one peer address and one exact protocol value for enrollment routes. Global Express proxy trust stays disabled. The application also accepts a directly encrypted socket when hosted on an HTTPS server. Keep proxy logs free of request and response bodies, authorization headers, enrollment headers and sensitive query strings.

Local development can explicitly enable direct loopback HTTP on both ends. Use `NODE_ENV=development` and `ENROLLMENT_ALLOW_LOOPBACK_HTTP=true` on the backend, and a loopback URL, `DOTNET_ENVIRONMENT=Development` and `GUARDIAN_AGENT_Registration__AllowLoopbackHttp=true` on the agent. Call the backend directly at `http://127.0.0.1:3000` or `http://localhost:3000` for this exception. Forwarded requests are excluded. Disable the flags for deployment. The agent uses normal certificate validation and disables automatic redirects.

## API and initial Windows startup

Use the authenticated dashboard token for management and `X-Enrollment-Token` for initial agent registration. Send neither in URLs. All enrollment responses carry `Cache-Control: no-store`.

| Request | Success | Error behavior |
|---|---|---|
| `POST /api/enrollment-tokens` with dashboard bearer and JSON `{}` or `{"expiresInMinutes":15,"label":"Provisioning ticket"}` | `201` with `data` containing ID, timestamps, status, label, endpoint reference and the one-time `token`. | `400` for invalid fields, `401` for missing/invalid dashboard auth, `429` for ten active tokens. |
| `GET /api/enrollment-tokens` with dashboard bearer | `200` with `data.tokens`, up to the latest 100 owner-scoped records. Each entry has safe metadata and status. | `401` for missing/invalid dashboard auth. Query parameters are rejected. |
| `POST /api/enrollment-tokens/<record-id>/revoke` with dashboard bearer | `200` with updated metadata. Repeated revocation returns the existing revoked state. Expired records remain expired. | `400` for invalid UUID, `404` for missing or foreign records, `409` for consumed tokens. Revoking enrollment authorization does not revoke an issued agent JWT. |
| `POST /api/agent/register` with `X-Enrollment-Token: <enrollment-token>` and inventory JSON | `201` with `data.agentId`, `data.agentToken`, and `data.heartbeatInterval`. | `400` for malformed inventory, generic `401` for invalid authorization or identity collisions, `503` for transaction contention/timeouts. |

The agent inventory JSON contains `hostname`, `operatingSystem`, `architecture`, `username`, `agentVersion`, and UUID `deviceUuid`. Owner and agent IDs are assigned server-side. All four operations reject insecure transport with `403`.

1. Sign in as the dashboard user who should own the device. Set `$dashboardToken` to the resulting dashboard access token in a private session.
2. Issue a token and hold the response in memory. Use a non-sensitive label if useful.

   ```powershell
   $backend = 'https://<backend-host>'
   $headers = @{ Authorization = "Bearer $dashboardToken" }
   $body = @{ expiresInMinutes = 15; label = 'Provisioning ticket' } | ConvertTo-Json
   $enrollment = Invoke-RestMethod -Uri "$backend/api/enrollment-tokens" -Method Post `
     -Headers $headers -ContentType 'application/json' -Body $body
   $recordId = $enrollment.data.id
   ```

3. Hand the one-time secret to the operator over an approved secret channel. On the target Windows machine, enter it in a private launch session. Avoid terminal transcripts, command-line arguments, committed JSON and shared or machine-wide environment variables.

   ```powershell
   $secret = Read-Host 'Enrollment token' -AsSecureString
   $env:GUARDIAN_AGENT_Enrollment__Token = [System.Net.NetworkCredential]::new('', $secret).Password
   Remove-Variable secret
   $env:GUARDIAN_AGENT_Registration__BackendBaseUrl = 'https://<backend-host>'
   dotnet run --project agent/Guardian.Agent.csproj
   ```

4. Verify registration completed and the endpoint appears only in the intended owner's inventory. List enrollments and check that `$recordId` shows `consumed` with the new endpoint reference.

   ```powershell
   (Invoke-RestMethod -Uri "$backend/api/enrollment-tokens" -Headers $headers).data.tokens |
     Where-Object id -eq $recordId
   ```

5. Confirm replay is rejected in the disposable integration suite. It asserts a second submission returns `401` and receives no credentials. To revoke an unused record, submit `POST /api/enrollment-tokens/<record-id>/revoke` using the owner's dashboard bearer.
6. Remove the bootstrap secret from the launch environment and any provisioner. Once the initial run has saved credentials, restart without the secret so the new process does not inherit it.

   ```powershell
   Remove-Item Env:GUARDIAN_AGENT_Enrollment__Token
   Remove-Variable enrollment
   ```

The process environment is readable under some local privileges and can persist in process memory until exit. DPAPI CurrentUser protects only the returned agent credential in the agent credential file. Use the same Windows account for later startups.

## Lifetimes, concurrency and recovery

The service generates 32 random bytes using Node.js crypto and returns their base64url encoding once. PostgreSQL stores the SHA-256 digest. Tokens default to 15 minutes and may be configured from one minute to 24 hours. A per-user database row lock serializes issuance against the ten-active-token cap. Listing is bounded, but historical enrollment records are retained and there is no time-based cleanup job.

Enrollment and revocation lock the same token row. Registration creates an endpoint under the token owner, signs its agent JWT and marks the token consumed in the same transaction. The final conditional update checks the PostgreSQL clock after lock waits. A duplicate device/hostname constraint, expiry, signing failure, or failed commit aborts enrollment. The server returns the credential after commit. No automatic transaction retry is performed.

Startup prefers readable DPAPI credentials. A missing credential requires a configured bootstrap token before inventory is collected. Missing or invalid bootstrap configuration, enrollment rejection, connection failure, malformed response and credential persistence failure stop startup before heartbeat, event transmission and monitoring workers start. Corrupt or inaccessible credentials require administrator review. Structurally valid stored credentials can still be expired, revoked in a future release, or associated with a legacy device, and their acceptance is determined by the backend. Rotation and existing-device recovery belong to R5.

If the server commits but the response is lost or the agent cannot save its credential, the token stays consumed and the device stays enrolled. A new generic token cannot replace an existing device identity, even for the original owner. Preserve the endpoint and history for authorized recovery. A collision can also indicate duplicate MachineGuid values from a cloned image. Investigate identity provenance instead of using registration as a recovery path.

Application logs record safe event categories and identifiers. Enrollment request errors omit URL, request values and stacks. The agent redacts HTTP headers and only logs a summary of registration. These logs do not provide tamper-resistant audit history.

## Regression tests

From `backend/`, run `npm.cmd test` for the unit checks. Prepare **two empty disposable PostgreSQL databases** on an isolated loopback-only instance on a non-default port. Use the dedicated role `guardian_fixture` with a password and rights limited to the fixture instance. For example, initialize a dedicated temporary cluster with `initdb -U guardian_fixture -A scram-sha-256 -W`, then start it with `pg_ctl` listening only on `127.0.0.1` at your selected port. Create `guardian_enrollment_test_fresh` and `guardian_enrollment_test_upgrade` using that role. Never point the harness at the configured application database.

```powershell
$env:GUARDIAN_ENROLLMENT_TEST_DATABASE_URL = 'postgresql://guardian_fixture:<encoded-password>@127.0.0.1:55455/guardian_enrollment_test_fresh'
$env:GUARDIAN_ENROLLMENT_UPGRADE_DATABASE_URL = 'postgresql://guardian_fixture:<encoded-password>@127.0.0.1:55455/guardian_enrollment_test_upgrade'
npm.cmd run prisma:generate
npm.cmd run test:integration
```

The harness requires both explicit fixture URLs, distinct disposable names, the dedicated role, empty public schemas and a loopback address. It rejects configured application database matches and URL query overrides. It deploys all migrations into the first fixture. In the second it deploys the pre-R1 history, inserts synthetic owned and ownerless records and their related data, then deploys R1 and checks preservation. The test harness does not delete databases or truncate tables. For another run, create new empty fixture databases. Stop and discard only your dedicated fixture instance when finished.

On Windows, run `dotnet run --project agent.tests/Guardian.Agent.EnrollmentTests.csproj` from the repository root. The focused checks replace HTTP and inventory collection with fixtures, exercise the real startup service and DPAPI store in temporary directories, and never launch the process or file collectors. Real deployment TLS and a full Windows agent-to-backend session remain separate verification.
