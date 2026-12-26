# Response command trust

## Independent provisioning

Use separate migration, trusted provisioning, restricted signing and application identities. Leave delivery disabled until all of these are available. The SQL migration introduces no keys or default grants.

* On the endpoint, provision a unique non-exportable P-256 ECDSA CNG key in the worker account's Microsoft Software Key Storage Provider. Verify the public SPKI PEM independently and register it in response_device against the exact current AgentSession UUID. Never enroll a device key from a bearer-only request. Revoke the session and provision a fresh key on recovery.
* Generate a separate P-256 signing key under restricted administration. Register its public SPKI PEM, unique case-sensitive kid, valid_from and valid_until in response_signer. Provision only public keys to the backend. Feed the private PEM from a protected secret provider to the standalone signer over stdin. It exists in signer memory. Never use command arguments, repository files, application environment values or logs for private keys. This initial signer needs a protected host and DATABASE_URL. A production HSM integration remains outstanding.
* Configure Response:HealthEnabled, Response:DeviceKey (CNG name), Response:PinFile and Response:ReceiptFile. Use protected absolute local paths outside watched roots. The worker needs read-only pin access and exclusive write access to the receipt directory. The pin is a UTF-8 JSON object with Kid, Pem, From, Until and Revoked. From and Until are integer Unix seconds and Revoked is an explicit boolean. Install the pin through an authenticated administrative channel. Never accept a key from a command. Use the existing validated Registration backend URL.
* Restrict the web role to reading trust registrations and envelopes, advancing device counters, inserting offers and receipts, and performing existing permission-checked business operations. Deny key, grant and envelope administration. Give the signer only its required reads, row locks, expiry transition and command/envelope inserts. Provisioning and database administrators are trusted. Role separation and filesystem ACLs require deployment configuration.
* Rotate by provisioning a new unique kid and key, draining old offers, replacing the protected local pin atomically and issuing new work with the new kid. Only one agent pin is active at a time. Revoke compromised keys immediately in PostgreSQL and on devices. Cancel outstanding offers and replace affected trust material. Missing keys, unknown IDs, invalid signatures and expired or revoked trust block acceptance. Manual pins depend on authenticated distribution and rollback protection by administrators. Automated signed key manifests and fleet rotation remain future work.

## Wire profile

The signer uses jsonwebtoken ES256. The agent uses .NET ECDsa SHA-256 with fixed-width IEEE P1363 signatures. Compact JWS uses unpadded base64url and UTF-8 JSON. The agent verifies original bytes and requires exact serialization in this order.

* Header fields alg ES256, typ JWT, kid.
* Payload fields aud guardian.health.v1, sub endpoint UUID, sid enrollment session UUID, device SHA-256 of DER SPKI, jti command UUID, request UUID, approval UUID, fingerprint of the frozen request, action DIAGNOSTICS, schemaVersion 1, parameters containing only profile HEALTH, iat and exp in Unix seconds. Validity is capped by 60 seconds and all earlier authority deadlines. Issuance and expiration are rounded down. The verifier rejects unexpected fields, duplicate keys, different target, session or device and unsupported parameters.
* Device proofs are separate ES256 JWTs with audience guardian.response.v1, sid, token (SHA-256 of bearer text), ack (empty or envelope digest) and ms (UTC epoch milliseconds within 15 seconds). The backend pins the session public key and rejects proof reuse. The R5 access token remains required. Hashes are lowercase hex.

A stolen bearer alone cannot produce a device proof. A compromised signer or privileged local administrator remains a trust risk. Signed bytes establish provenance only. See [delivery semantics](response-command-delivery.md).
