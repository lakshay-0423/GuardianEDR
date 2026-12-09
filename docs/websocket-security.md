# Dashboard WebSocket security

## Deployment

Apply the additive `20261209090000_dashboard_sessions` migration using `prisma migrate deploy` and generate the Prisma client. Coordinate backend and frontend updates. Existing dashboard sessions must sign in again. Legacy refresh rows are retained with a null session association. Endpoint records, agent JWTs, telemetry, alerts and enrollment data are preserved.

For remote service, expose HTTPS and WSS behind a TLS-terminating reverse proxy. Configure its dedicated immediate source IP as `ENROLLMENT_TRUSTED_PROXY_IP`, restrict upstream access to the trusted proxy, and overwrite incoming `X-Forwarded-Proto` with the actual client protocol. Forward normal HTTP/1.1 Upgrade and Connection headers and preserve the browser Origin. The backend also accepts a directly encrypted socket. Production origins must be explicitly configured as exact HTTPS origins in the comma-separated `WS_ALLOWED_ORIGINS` list. Missing origins are rejected, including for non-browser clients. Origin checks complement ticket authentication.

For direct loopback development, use `NODE_ENV=development`, `ENROLLMENT_ALLOW_LOOPBACK_HTTP=true`, and an allowed Vite origin such as `http://localhost:5173`. Vite proxies `/api` and `/ws` to the loopback backend. The frontend defaults to the page origin and supports a credential-free `VITE_WS_BASE_URL` override. Production proxy configuration and WSS deployment require verification in the deployment environment.

## Ticket and socket protocol

1. Send `POST /api/websocket/ticket` over HTTPS with `Authorization: Bearer <dashboard-access-token>` and an optional empty JSON object. The verified JWT must identify an active dashboard session. The `201` no-store response contains `data.ticket` and `data.expiresAt`. Invalid credentials return `401`, unsupported fields or queries return `400`, insecure transport returns `403`, and issuance limits return `429`.
2. Connect to `/ws` with an allowed Origin. The URL has no query string or credentials. The pending socket receives no application data.
3. Send a text message `{"type":"authenticate","ticket":"<single-use-ticket>"}` before the deadline. The server consumes the ticket synchronously before checking the session in PostgreSQL and acknowledges with `{"type":"authenticated"}`. Additional client application messages close the connection.
4. Notifications contain only `type`, `endpointId`, and a UTC server `occurredAt` timestamp. Browse the authoritative detail through owner-scoped REST.

Tickets use 256 random bits and digest-only process-local storage. Expiration defaults to 30 seconds and is capped by both the authorizing access JWT and session. Restarting the server invalidates outstanding tickets. Each login creates a stable dashboard session with an absolute refresh lifetime. Refresh rotation retains its session ID. Logout using an unexpired refresh credential tied to that session also works if the credential was rotated in a concurrent request. Rotation and logout serialize on the session row. While logout is pending the process fences off ticket admission and delivery for that session. After commit it invalidates outstanding tickets and closes associated sockets. Other logins stay active. Database-backed status checks occur before delivery and during the ping interval.

| Close code | Meaning |
|---|---|
| `1008` | Invalid or missing authentication, timeout, binary or unsupported application message |
| `1009` | Payload exceeds the configured limit |
| `1011` | Authentication or send failure |
| `1013` | User connection cap or outgoing backpressure |
| `4001` | Socket authorization expired |
| `4003` | Session ended |

Unresponsive connections and server shutdown terminate sockets. The frontend opens a new socket with a new ticket after jittered exponential backoff capped at 30 seconds. It uses the existing REST refresh coordination, stops on session loss, and reconciles via REST on authentication and reconnect. Dashboard refreshes coalesce within 250 ms and allow a trailing refresh without overlapping requests.

## Publication and limits

`endpoint.registered` follows the enrollment transaction. `heartbeat.update` follows the endpoint update and also signals recovery to online. `endpoint.offline` follows the monitor's conditional write. `alert.created` is published by the standalone alert service after its committed Prisma write. Code creating alerts in a larger transaction must publish only after its outer commit. The pre-commit Prisma extension has been removed. Alert ownership follows the alert's endpoint, and notifications omit source events and alert content.

Recipients are resolved from database ownership using the same predicate as REST. Ownerless endpoints are suppressed. The server checks sessions and rechecks ownership before forwarding a minimal message. Pending sockets and subscriptions supplied by clients cannot expand access.

Defaults are 256 sockets, 32 pending sockets, 5 sockets per user, 512 tickets and issuance counters, 8 active tickets and 24 issuances per user per minute, a 5-second authentication deadline, 4 KiB incoming messages, 256 KiB buffered outgoing data, 30-second pings and 30-minute maximum authorization. Compression is disabled. A bounded 256-entry publication queue merges pending changes for the same event type and resource. Overload or disconnection can drop notifications. Use REST reconciliation for missed state. The limits do not replace upstream connection and request controls.

R3 assumes one backend instance. Horizontal scaling requires coordinated tickets, revocation fences and event distribution. Avoid logging request headers, payloads and URLs at proxies. The application omits tickets and credential-bearing request details from its logs.

## Regression verification

Use two new disposable loopback PostgreSQL databases, one fresh and one for the populated upgrade. Follow the fixture safeguards in the [enrollment test guide](enrollment.md#regression-tests). Names must start with `guardian_enrollment_test_`, use the dedicated `guardian_fixture` role, and use a non-default port. For example, from `backend/`:

```powershell
$env:GUARDIAN_SOCKET_TEST_DATABASE_URL = 'postgresql://guardian_fixture:<password>@127.0.0.1:55455/guardian_enrollment_test_socket'
$env:GUARDIAN_SOCKET_UPGRADE_DATABASE_URL = 'postgresql://guardian_fixture:<password>@127.0.0.1:55455/guardian_enrollment_test_socket_upgrade'
npm.cmd run prisma:generate
npm.cmd test
npm.cmd run test:websocket
```

Run the existing enrollment and authorization integration suites with their own fixture databases. Run `npm.cmd test` from `frontend/` for browser-session and socket lifecycle tests with test doubles.
