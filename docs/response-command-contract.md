# Response command contract v1

Prompt 62 defines an internal persistence contract. There is no response route, delivery loop, signer or Windows handler. Enrollment confers zero response permissions. All endpoints are disabled by construction. Future enablement requires the [authorization and local safety gates](response-safety-requirements.md).

The only accepted intent shape in backend/src/validations/response.validation.js is

```json
{
  "requestId": "163b21dc-c9f4-4d61-96f3-47f66c8f6554",
  "endpointId": "4d403f28-51a3-4f72-9528-67fed8021ddc",
  "action": "DIAGNOSTICS",
  "schemaVersion": 1,
  "parameters": { "profile": "HEALTH" },
  "expiresAt": "2030-01-01T00:05:00.000Z"
}
```

The example assumes a database clock five minutes earlier. Use UUIDs and a UTC timestamp with millisecond precision. Both objects reject additional fields. The action and profile are fixed literals. There are no paths, scripts, executable names, target PIDs or free-form arguments. The database independently constrains the JSON value, action and version.

The internal recordRequest function takes a separate trusted principal, checks current endpoint ownership and records only CREATED. The caller must later supply that principal from a verified dashboard session. Request UUID reuse by that actor across endpoints conflicts. Identical input returns the existing row including its current state, even after expiration. Changed intent returns a conflict for an owned target. Foreign and ownerless targets are hidden. Database uniqueness arbitrates simultaneous submissions.

## Lifecycle

| Prior state | Next state | Condition |
|---|---|---|
| CREATED | AWAITING_AUTHORIZATION | Explicit revision increment |
| AWAITING_AUTHORIZATION | AUTHORIZED | Insert immutable owner decision |
| AUTHORIZED | AVAILABLE | Insert command referencing that decision |
| AVAILABLE | ACKNOWLEDGED | Insert distinct attempt receipt |
| ACKNOWLEDGED | STARTED | Reserve execution under the current revision |
| STARTED | UNKNOWN | Insert unverified outcome |
| STARTED or UNKNOWN | SUCCEEDED or FAILED | Insert verified outcome |

AVAILABLE represents an issued record. ACKNOWLEDGED represents durable receipt. STARTED is the boundary for potential effects. None of these alone proves success. UNKNOWN retains the endpoint reservation. A verified result is an assertion by a trusted future writer. Verification of actual postconditions and signature handling belong to later milestones.

Through ACKNOWLEDGED, a live request can become CANCELED or REJECTED. The earliest request, authorization or command deadline governs. At or after that deadline the only permitted pre-start transition is EXPIRED. Expiry requires an explicit write by a future scheduler. PostgreSQL blocks progress even before that write. A request lasts at most ten minutes. Each child deadline must be live and cannot exceed its parent. Cancellation after start is denied. Late evidence can reconcile an uncertain outcome after the deadline. Terminal rows cannot reopen.
