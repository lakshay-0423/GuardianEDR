# Windows agent end-to-end verification

Run from the repository root on Windows with .NET 8, Node.js, installed backend and frontend dependencies, Chromium, and the restricted disposable PostgreSQL control database described in [Testing](testing.md). Set `GUARDIAN_TEST_CONTROL_URL` to that control database. Set `GUARDIAN_CHROMIUM_CHANNEL=chrome` if using installed Chrome instead of Playwright Chromium.

```powershell
node scripts/verify.cjs all
node scripts/verify.cjs connectivity
```

The connectivity command validates and generates Prisma, builds the React application and Windows agent, runs the Windows test harness, and provisions a new database. It serves the real Express application and built React files on an ephemeral loopback port with the real WebSocket server and offline monitor. Two browser sessions log in with synthetic accounts. The Windows executable enrolls and contacts the server over the existing development loopback HTTP exception. It uses actual Windows DPAPI and a uniquely allocated temporary credential directory. Keep this fixture local.

The launcher explicitly sets `GUARDIAN_AGENT_ProcessMonitoring__Enabled=false` and `GUARDIAN_AGENT_FileMonitoring__Enabled=false`. Both collectors default to enabled for normal installations. `GUARDIAN_AGENT_Registration__CredentialDirectory` overrides the default credential directory. The opt-in development setting `GUARDIAN_AGENT_Agent__StopOnInputClosed=true` lets the harness request graceful shutdown by closing the child’s standard input.

The suite checks enrollment, protected credential persistence and reuse, heartbeat and owner isolation, rotation, controlled transport failure and WebSocket reconnect, natural offline detection, restart, revocation, and owner-approved recovery. The fixture uses 30-second access tokens and heartbeat intervals with a 61-second offline threshold and one-second scans. Timings are emitted as diagnostics and reflect these fixture settings. This suite exercises Windows process-to-server interoperability. Unit tests use controlled inputs, backend integration tests exercise real database transactions, and the separate browser suite drives the dashboard using synthetic HTTP agent requests.

The harness closes the child’s input, stops the temporary HTTP and WebSocket listeners, closes Chromium, disconnects Prisma, and removes its own temporary credential directory. The provisioning helper drops only databases allocated for its invocation. A missing browser or database prerequisite produces a nonzero exit. For failures, inspect the named assertion and confirm the fixture role, Chromium installation, and Windows agent build. Running the suite on a dedicated Windows test machine keeps enrollment inventory and DPAPI material within the local test environment.

## Observed run

On Windows build 26300 with Node 24.13.0, .NET SDK 8.0.423, and PostgreSQL 18.4, the workflow completed in about 153 seconds. Enrollment through first heartbeat took 1.48 seconds. The owner had both WebSocket notifications by the first observation, so the run did not resolve delivery latency separately. Rotation with a subsequent heartbeat took 29.79 seconds, and a restart reused stored credentials in 0.62 seconds. After a 35-second loopback interruption the heartbeat resumed in 1.04 seconds. The offline wait observed the transition 52.09 seconds after polling started, using the configured threshold of 61 seconds since the last heartbeat. The revoked worker stopped after 14.68 seconds. Owner-authorized recovery restored heartbeat in 0.63 seconds. These are fixture observations, with time measured from each wait’s start.
