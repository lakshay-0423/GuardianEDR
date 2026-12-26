# Inert health delivery

Prompt 64 covers custody only. No listener, command handler, native action, start permit or result is enabled. The response worker is off by default. Follow [trust provisioning](response-command-trust.md) and the [operator workflow](response-approval-workflow.md).

## From approval to custody

1. The analyst confirms the exact DIAGNOSTICS v1 HEALTH intent. A trusted separate process invokes `node backend/scripts/signHealth.cjs <internal-request-uuid> <kid>` with the signing key supplied via a protected stdin pipe. This is an explicit one-shot issuance step. The dashboard cannot invoke it.
2. Under the endpoint lock the signer checks authorization, enrollment, grant generation, current enabled configuration revision, device registration, original dashboard session and key lifetime. The command and its exact compact JWS commit together. The database moves AUTHORIZED to AVAILABLE. One active endpoint slot prevents overlapping delivery. An expired AVAILABLE or ACKNOWLEDGED slot is retired at the next successful issuance. Check deadlines even when stored state has yet to change.
3. The agent sends POST /api/agent/response with a current R5 bearer header and strict JSON containing proof and ack. Empty ack polls for at most one envelope. The server derives target and enrollment from the authenticated token and checks device possession. It returns a command string or null. A response_offer records a committed offer before writing the HTTP response. A dropped connection can leave an offer without receipt.
4. The agent verifies the exact supported envelope, protects it using CurrentUser DPAPI, flushes a staging file and replaces the previous local receipt. It sends another signed POST with ack equal to the lowercase SHA-256 digest of the compact ASCII bytes. The server requires a prior offer and rechecks eligibility under the same endpoint lock. The unique ResponseExecutionAttempt records custody and transitions the request to ACKNOWLEDGED. No STARTED transition occurs. The last local receipt is a bounded fixture record, unsuitable as an execution journal.
5. Lost offers or acknowledgements before server commit allow redelivery of the identical bytes until expiration. A lost acknowledgement response after commit results in empty subsequent polls. Terminal and acknowledged work is never issued as fresh work. Operators may cancel AVAILABLE or ACKNOWLEDGED requests before expiry. Cancellation cannot recall already returned bytes. Future execution would require a separate online decision.

## Bounds and recovery

The worker uses a separate redirect-disabled HTTP client with a five-second timeout, 4 KiB response cap, one poll at a time, cancellation, ten-second normal delay and 0–4 seconds of jitter. Errors double the delay up to 120 seconds before jitter. Existing credential management handles renewal and 401 rejection. Poll and acknowledgement proofs share an increasing millisecond watermark. PostgreSQL limits accepted polling to one per five seconds and acknowledgement to one per second per device session. Clock rollback or skew can delay recovery. Invalid authentication still needs upstream rate controls. No endpoint secrets appear in URLs.

The backend accepts only the existing secure agent transport, including the expressly enabled development loopback exception. Production requires HTTPS with certificate verification, direct or behind the configured trusted proxy that replaces forwarding headers. No production keys or grants ship enabled.

## Verification

Run `node scripts/verify.cjs response:delivery` on Windows with disposable PostgreSQL, then `node scripts/verify.cjs all`. The focused test uses independent owners, ephemeral keys, a real Express child process and the .NET client via explicit loopback HTTP. It drops a response, replaces the server process, verifies byte-identical replay, forces renewal and checks one acknowledgement across three offers. It also exercises wrong device, incorrect signer, altered bytes, expiry, revocation, cancellation and disabled policy. It does not certify production TLS, service installation, physical key storage or an execution path.
