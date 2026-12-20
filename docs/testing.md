# Automated testing

## Test layers

Use Node.js 24.13.0 and its bundled npm. Install with `npm ci --prefix backend` and `npm ci --prefix frontend`. The agent uses .NET SDK 8 on Windows. CI selects 8.0.423. PostgreSQL fixture coverage targets major version 18. The browser suite uses the locked Playwright version, with Chromium as the default browser.

| Layer | Location | What runs |
|---|---|---|
| Backend unit | `backend/test/*.unit.test.js` | Node test runner, policy, token lifetime, backpressure and fixture safety. |
| HTTP, migrations and sockets | `backend/test/*.integration.test.js` | Real Express, Prisma, PostgreSQL and ws with synthetic data. R1 covers the pre-enrollment upgrade and R3 covers the populated session upgrade. |
| Frontend logic and components | `frontend/test/` | Node tests exercise session and socket races. Vite loads real JSX for React rendering assertions. React effects and user interaction are covered separately in the browser. |
| Browser | `backend/test/dashboard.browser.test.js` | Playwright drives the built application and actual Express/WS endpoints in two independent contexts. |
| Agent | `agent.tests/` | Windows console harness using synthetic HTTP and real CurrentUser DPAPI in temporary directories. List cases with `dotnet run --project agent.tests -- --list` or select with `--filter <name>`. |

## PostgreSQL provisioning and safety

Initialize a dedicated local cluster or container on loopback and a non-default port, such as 55455. Use the normal PostgreSQL administrator for initial setup only. Execute the following as separate SQL statements using `psql`, substituting a fixture-only password.

```sql
CREATE ROLE guardian_fixture LOGIN CREATEDB NOSUPERUSER NOCREATEROLE PASSWORD '<fixture-password>';
CREATE DATABASE guardian_fixture_control OWNER guardian_fixture;
```

For a fresh native installation, create the cluster in a dedicated temporary directory with `initdb -D "<fixture-directory>" -U postgres -A scram-sha-256 -W`. Start it with `pg_ctl -D "<fixture-directory>" -l "<fixture-log>" -o "-h 127.0.0.1 -p 55455" -w start`, then connect with `psql -h 127.0.0.1 -p 55455 -U postgres -d postgres -v ON_ERROR_STOP=1`. Stop that same instance with `pg_ctl -D "<fixture-directory>" -m fast -w stop` when done.

Set `GUARDIAN_TEST_CONTROL_URL` to `postgresql://guardian_fixture:<encoded-password>@127.0.0.1:55455/guardian_fixture_control` in the current shell. The application database URL remains separate. Use an isolated instance because PostgreSQL `CREATEDB` applies to the whole cluster. In CI, a fresh PostgreSQL 18.4 service and synthetic credentials serve that purpose.

The test harness checks the host, port, role, database naming and configured application URLs before writing. It checks actual control database ownership and role privileges, including membership, and verifies each child database is empty and correctly owned before applying migrations. It creates random database names from an approved prefix and cleans up only names recorded as successfully created in that invocation, after checking their ownership again. PostgreSQL grants enforce role boundaries. The separate cluster supplies isolation from ordinary application data. The harness relies on the operator provisioning a genuinely isolated loopback instance.

Migration and test failures trigger cleanup. If the process is terminated abruptly, inspect the dedicated cluster for the exact generated database name, verify it belongs to `guardian_fixture`, and clean up within that cluster using the administrator. Keeping the dedicated cluster ephemeral makes wholesale disposal straightforward. Direct R1–R3 integration commands still accept their documented named fixture URLs. Those manually provided databases are operator-managed.

## Commands

Run from the repository root with `node scripts/verify.cjs <mode>`.

| Mode | Requirements and purpose |
|---|---|
| `fast` | Backend and frontend unit and component tests. |
| `unit` | Backend unit and safety tests. |
| `frontend` | Frontend tests, lint and production bundle. |
| `build` | Backend syntax and Prisma, followed by frontend lint and build. |
| `agent` | Windows and .NET 8. Restores, builds and runs the DPAPI harness. |
| `integration` | Control database. Builds Prisma and runs enrollment, REST and WebSocket suites. |
| `migrations` | Control database. Runs enrollment, WebSocket and Detection suites, including historical upgrades. |
| `browser` | Control database and Chromium. Builds and runs both real applications for browser verification. |
| `server` | Control database. Backend build, unit and integration suites. |
| `all` | Windows, .NET 8, control database and Chromium. Runs the ordinary Windows regression, disposable PostgreSQL and Chromium suites. |

Install Chromium from `frontend/` with `npx --no-install playwright install chromium` or set `GUARDIAN_CHROMIUM_CHANNEL=chrome` for an installed Chrome. Use `--with-deps` on Linux when installing Chromium into a fresh runner. The browser suite opens ephemeral loopback listeners and isolated contexts. Browser authentication state, video, traces and screenshots are outside default test output.

For a backend unit coverage baseline from `backend/`, run:

```text
node --experimental-test-coverage --test-coverage-include=src/** --test test/enrollment.unit.test.js test/authorization.unit.test.js test/websocket.unit.test.js test/fixtureSafety.unit.test.js
```

This baseline covers imported modules during isolated tests. Integration execution covers more security behavior. Unified frontend and .NET coverage thresholds are deferred. CI uses read-only permissions, pinned action commits, fresh fixtures and bounded job runtimes. Compare CI failures with the same root commands locally. For fixture failures, check the instance, URL, role flags and whether a prior manual database is already populated.

Add tests in the closest applicable layer, run `fast`, then run the affected integration or browser mode. Run `all` before submitting cross-component changes on Windows. Review the diff for test-only configuration and credentials, then inspect CI after pushing.
## Phase 6 gate

| Command | Coverage |
|---|---|
| `node scripts/verify.cjs phase6` | Ordinary Windows build, Prisma and disposable PostgreSQL suites, all checked-in regressions and real Chromium, labeled Detection quality and telemetry contracts. |
| `node scripts/verify.cjs detection:reliability` | Protected spool recovery, isolated physical PostgreSQL restart, and scheduling and Alert rollback checks. Requires the explicit disposable restart variables from the [performance guide](detection-performance.md). |
| `node scripts/verify.cjs phase6:native` | Native four-family policy-to-Alert acceptance with real PostgreSQL, Windows agent and Chromium. Set `GUARDIAN_SECURITY_FIXTURE=1` only after confirming effective auditing and channel access. Set `GUARDIAN_SECURITY_AGENT_UAC=1` when the fixture agent needs standard UAC for channel access. |
| `node scripts/verify.cjs detection:performance` | Bounded HTTP, Windows agent and live Chromium smoke profiles. |
| `node scripts/verify.cjs detection:soak` | Separate 15-window workload. Repeat when code changes make the latest measured soak inapplicable. |

The native runner never changes Windows audit policy. Any temporary change requires explicit authorization, standard UAC, and immediate verification of restoration. Run Debug agent builds and native processes sequentially on Windows so the executable is available to the build.
