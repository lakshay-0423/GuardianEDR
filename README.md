# Guardian EDR

Guardian EDR is an endpoint detection and response platform with a Node.js API, a React dashboard, and a Windows endpoint agent.

## Project layout

- `backend/` — Express API, Prisma schema, PostgreSQL migrations, and WebSocket server.
- `frontend/` — Vite and React dashboard.
- `agent/` — Windows .NET endpoint agent, enrollment, heartbeat, process and file collectors, and opt-in network telemetry.

## Local development

1. Configure the API environment by copying `backend/.env.example` to `backend/.env` and supplying the required PostgreSQL and JWT values.
2. Start the backend:

   ```bash
   cd backend
   npm install
   npx prisma migrate deploy
   npm run dev
   ```

3. In another terminal, start the dashboard:

   ```bash
   cd frontend
   npm install
   npm run dev
   ```

The dashboard development server runs on port 5173 and proxies API and WebSocket requests to the backend on port 3000.

4. Build the Windows agent:

   ```bash
   cd agent
   dotnet restore
   dotnet build
   ```

Agent settings are in `agent/appsettings.json`. Environment variables prefixed with
`GUARDIAN_AGENT_` override settings, for example `GUARDIAN_AGENT_Agent__ServiceName`.
See [Secure endpoint enrollment](docs/enrollment.md) for the Windows startup workflow,
development HTTP opt-in, migration, and regression tests.
See [Dashboard REST authorization](docs/authorization.md) for owner-based visibility,
API behavior, and authorization regression tests.
See [WebSocket security](docs/websocket-security.md) for real-time dashboard setup and
the dashboard session migration.
See [Automated testing](docs/testing.md) for complete verification and fixture setup.
See [Agent credentials](docs/agent-credentials.md) for upgrade and recovery procedures.
See [Endpoint heartbeat reliability](docs/heartbeat.md) for the heartbeat API,
state migration, agent retry behavior, and dashboard connectivity and containment.
See [Windows agent end-to-end verification](docs/end-to-end-verification.md) for the isolated connectivity suite.
See [Windows collector verification](docs/telemetry-collectors.md) for the process and file runtime checks.
See [Windows network collector](docs/network-collector.md) for setup, observation semantics, and the standalone loopback verification.
See [Network telemetry ingestion](docs/network-telemetry.md) for shared delivery, owner-scoped APIs, and outage verification.
See [Windows Security telemetry](docs/windows-security-telemetry.md) for opt-in process audit collection, durable ingestion, and verification.
Open **Security events** in the dashboard to investigate authorized Windows process creation audits.
See the [production telemetry contracts](docs/telemetry-contracts.md) for all four families and their verification commands.
See the [reliability runbook](docs/telemetry-reliability.md), [development measurements](docs/telemetry-performance.md), and [Phase 5 acceptance record](docs/phase-5-completion.md).
See [Versioned telemetry schema](docs/telemetry-schema.md) for the ingestion contract and rollout behavior.
See [Durable telemetry delivery](docs/telemetry-delivery.md) for batching, protected spooling, and recovery.
See [File event ingestion](docs/file-telemetry.md) for watcher scope, internal exclusions, and owner-scoped reads.
Open **File events** in the dashboard to inspect collected file activity by endpoint, operation, and occurrence time.
Open **Network events** to inspect TCP and UDP observations by endpoint, transport, observation type, and occurrence time.

## Detection investigation

See the [dashboard API and behavior](docs/detection-dashboard.md) and [analyst workflow](docs/detection-investigation-workflow.md).

## Development roadmap

The [Phase 6 acceptance record](docs/phase-6-completion.md) covers deterministic detection, generated Alerts and investigation verification. The [Phase 7 plan](docs/phase-7-plan.md) covers lifecycle, correlation and case planning. Phase 8 covers response and Phase 9 covers AI investigation.
