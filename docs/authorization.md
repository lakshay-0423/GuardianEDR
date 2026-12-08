# Dashboard REST authorization

Dashboard data uses the user UUID from a verified dashboard access JWT. Dashboard REST requires the expected issuer, audience and access type, an HS256 signature, a valid expiration and a UUID subject. Agent JWTs, refresh tokens and enrollment secrets have separate purposes. The refresh and logout routes operate on refresh credentials. Agent heartbeat and ingestion require an agent JWT tied to an owned endpoint.

## Owner policy

- Use `getDashboardEndpointFilter(userId, filters)` for endpoint reads. Take `userId` from dashboard authentication. The helper validates it and combines authorization with trusted, server-built filters using Prisma `AND`. Avoid passing entire client request objects as Prisma filters.
- For event and alert reads, constrain the related endpoint with that same predicate. Scope the actual row query and any counts. For nested events, retain the ownership predicate on the event query even when the parent query is already scoped.
- The dashboard summary keeps its four existing fields. The total includes owned isolated endpoints, while the online and offline counts match their corresponding states. The alert count follows `Alert.endpointId` and includes all alert statuses. Counts and global event pagination use a consistent PostgreSQL snapshot.
- `Alert.sourceEventId` can refer to an event belonging to a different endpoint under the current schema. Current REST responses return only an aggregate alert count. Future alert, investigation and response APIs must authorize both sides before returning linked source events or accepting an action. Keep credentials and unnecessary related metadata out of response projections.
- Legacy endpoints with a null owner and their events and alerts are preserved and hidden from dashboard users. The operational ownership and credential recovery policy is described in the enrollment guide. [Secure endpoint enrollment](enrollment.md)

## REST behavior

Protected routes return `401` for absent or invalid credentials and `400` for malformed identifiers or invalid supported filters. Endpoint details and nested events return the same `404` for another user's endpoint, a legacy ownerless endpoint, or a missing endpoint. An owned endpoint with zero events returns `200` and an empty list. A well-formed foreign, ownerless or missing endpoint filter in `GET /api/events` produces the same `200`, empty events and zero total.

The event log accepts `endpointId`, `eventType`, `page` and `limit`. The nested event list accepts `limit`. Unknown keys and invalid filter values are rejected on those routes. Inventory, detail, summary and profile reads ignore unused query parameters. Request bodies, query parameters and custom headers do not determine authorization. Enrollment creation and listing retain R1's contracts, and revocation matches token ID and owner together.

Dashboard and enrollment responses carry `Cache-Control: no-store`. Authorization failures and parser errors omit raw request data, Prisma diagnostics and stacks. When signing out, the frontend clears local account data immediately. A delayed response or token refresh cannot change a replacement session. If another tab changes the stored account, the old view is invalidated. Local browser state is separate from server-side credential revocation.

## Verification

Use an empty database on the same kind of isolated loopback PostgreSQL instance described in the [R1 test setup](enrollment.md#regression-tests). The R2 integration suite uses its own URL and reuses the R1 safeguards for naming, role ownership, loopback address, non-default port, empty schema and ordinary-database exclusion. The suite deploys the existing migrations and seeds three synthetic users plus ownerless records. Use a fresh disposable database for each run.

From `backend/`:

```powershell
$env:GUARDIAN_AUTHORIZATION_TEST_DATABASE_URL = 'postgresql://guardian_fixture:<encoded-password>@127.0.0.1:55455/guardian_enrollment_test_authorization'
npm.cmd test
npm.cmd run test:authorization
```

Run `npm.cmd run test:integration` with the separate R1 fixture URLs for the enrollment regression suite. From `frontend/`, run `npm.cmd test` for the mocked-fetch session regressions, `npm.cmd run lint` and `npm.cmd run build`.

Inventory remains unpaginated. Event reads cap page size but use offset pagination, which can become expensive for large histories. Dashboard WebSocket endpoint and alert broadcasts remain paused pending R3 work on delivery, origin policy and connection credential handling.
