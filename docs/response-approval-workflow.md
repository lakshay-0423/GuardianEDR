# Health request review

Open an owned endpoint in investigation context. Check response permission and enable health requests if [provisioned](response-authorization.md). Request health review, then verify the hostname, UUID, action, version, parameters, read-only impact and UTC deadline. The page shows the ten most recent requests. Use the API for older pages.

Under `/api/response/:endpointId` use a live dashboard bearer session and strict JSON.

| Method and path | Input and behavior |
|---|---|
| GET capabilities | Grant generation, revision, enabled flag, eligibility deadline and supported intent. Execution is false. |
| PUT configuration | generation UUID, revision integer, enabled boolean. Every accepted write advances the revision. |
| POST requests | Fresh requestId UUID, action DIAGNOSTICS, schemaVersion 1, parameters {"profile":"HEALTH"}. Reuse the same UUID to retrieve the original intent on retry. |
| GET requests | page 1–100, limit 1–25, defaults 1 and 10. Newest first with UUID tie-break. Concurrent inserts may shift pages. |
| GET requests/:id | Review by internal request UUID, including fingerprint, state, revision and deadline. |
| POST requests/:id/confirm | Current revision, exact lowercase fingerprint and current password in the original session. |
| POST requests/:id/reject | Current revision while awaiting confirmation. |
| POST requests/:id/cancel | Current revision while awaiting confirmation or authorized. |

The server caps validity at two minutes from creation and the earlier session or grant/agent deadline. Expiry is enforced on access without a background state rewrite. The fingerprint covers actor, owner, target, client request identity, action, version, parameters and expiry. Password comparison occurs outside the transaction. The locked user hash must still match. No reusable proof is issued. This is same-user confirmation, without separation of duties.

Endpoint locking serializes decisions. PostgreSQL records request transitions and authorization activity atomically. A rejected audit insert rolls back the decision. A stale revision or consumed confirmation returns 409. Reload before another decision. Invalid inputs return 400, expired sessions 401, missing permission 403, foreign or unknown endpoints 404 and exhausted quotas 429. Disablement blocks new requests and confirmation. A still-granted owner can cancel before expiry. Confirmation alone creates no command. A separate [trusted signing step](response-command-delivery.md) enables inert delivery. Cancellation also covers AVAILABLE and ACKNOWLEDGED until command expiry.

Run `node scripts/verify.cjs response:schema`, `node scripts/verify.cjs browser` and `node scripts/verify.cjs all` with disposable PostgreSQL. The browser fixture includes HTTP contention, authorization and forced audit failure checks.
