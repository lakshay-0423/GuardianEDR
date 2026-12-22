# Response safety requirements

All capabilities start disabled. Each requires current ownership, separately issued action permission, server and local enablement, compatible handler version, attributable confirmation and durable audit under the [command protocol](response-architecture.md). Every modifying action requires fresh authentication. A Windows API's availability supplies no authorization.

## Capability decisions

| Capability and proposed grant | Execution boundary | Success evidence | Recovery and release gate |
|---|---|---|---|
| Diagnostics, response.diagnose | Ordinary worker, fixed health counters and version fields, bounded time and bytes | Typed redacted result with measurement time and availability per field | Retry with a fresh measurement after timeout. First eligible lab pilot |
| Termination, response.terminate | Only an approved disposable instance verified live. Require target-specific rights | Original process handle signals exit and identity is recorded. Distinguish prior exit | Irreversible. Never relaunch automatically. Require owner recovery plan and TD-002 gate |
| Quarantine, response.quarantine | Explicit approved file and protected same-volume vault, scoped file permissions | Verified vault identity, digest and original location state | Reconcile manifest and both locations. Require proven restore before enabling |
| Restore, response.restore | Independent approval bound to a vault record and validated original destination | Restored identity, digest, access controls and vault disposition | On collision retain the vault copy and request review. Never overwrite or execute |
| Containment, response.contain | Distinct approver and operator, dedicated restricted networking helper, bounded lease | Effective scoped state, surviving management channel and controlled external probe | Automatic local expiry, emergency release and console recovery required |
| Release, response.release | Separate grant bound to exact containment generation. Local emergency authority provisioned in advance | Guardian changes removed, baseline policy preserved and connectivity retested | Retry only verified outstanding cleanup. Escalate uncertainty to console owner |

## Windows execution gates

Keep Express, React and the HTTP worker outside privileged execution. Validate a dedicated Windows service identity, profile loading, service ACLs, signed installation and upgrade behavior in a VM. CurrentUser DPAPI depends on identity and profile. Test identity migration and journal recovery before account changes. Restrict binaries, trust anchors, journal and vault against ordinary users. The privileged helper accepts only authenticated local typed requests with a validated permit and enforces its own scope. Deny targets requiring broader rights than approved. Reserve journal and emergency cleanup space before mutation. Flush operation metadata and recovery instructions before effects.

### Process

Obtain a short-lived live target reference on the enrolled endpoint. Bind the approved reference to boot identity, PID, trusted creation time and executable identity. Verify against the same open Windows process handle immediately before action. Reject inaccessible, stale, restarted, protected, critical, security, management and recovery targets. A PID, basename, historical start time or correlation suggestion cannot serve as the reference. If identity cannot be verified, reject. Never retry against a newly resolved PID.

### Quarantine and restoration

Allow only approved local roots and regular files on supported volumes. Reject device and network paths, alternate streams, traversal, symbolic links, reparse ancestors, ambiguous hard links and system or service targets. Validate the resolved handle, volume and file ID, stable content hash and access metadata. Recheck under exclusive access. Fail closed on concurrent replacement. Use a unique opaque vault identity and restricted execution-denying storage. Record a protected manifest with command, original location, identity, digest, ACL and operation stage. Prefer a reversible same-volume move. Forbid silent deletion and cross-volume fallback. Verify after the move before finalizing.

On restart, compare both locations with the manifest. If both or neither can be verified, preserve evidence and escalate. Restoration repeats parent and identity checks, verifies the vault hash, requires an unused destination and records the restored security descriptor. A changed destination requires new approval. Protect sensitive manifest fields from dashboard hints and operational logs.

### Containment

Keep desired state, verified effective state and connectivity independent. Existing Endpoint.containment is recorded metadata. Heartbeat receipt proves recent communication only. Verify current backend reachability, credential rotation, DNS and certificate dependencies, recovery path and independent console access before applying any change. Require a separately enforced maximum duration and persist a rollback snapshot and deadline before start. Test the local watchdog before applying scoped, uniquely attributable Guardian policy. Preserve unrelated firewall policy. Verify a fresh authenticated management exchange and controlled blocked and permitted probes. On partial application or management loss unwind only owned changes immediately.

After restart reconcile the recorded generation before accepting new work. Release locally on expiry, lost trusted timing or failed management verification even during a backend outage. Reboot must never extend a lease. Support a preauthorized local recovery operator through an independent console. Record emergency action locally, reconcile centrally after reconnect and keep partial cleanup visible. Never infer release from heartbeat or containment from silence.

## Prohibited capabilities

Exclude arbitrary remote shell and PowerShell, supplied scripts, arbitrary executable download or execution, Defender or security-service disablement, credential extraction, covert or unauthorized persistence, destructive disk operations, unrestricted registry editing, automatic rule-driven response and fleet-wide disruptive actions. Reject unknown actions and fields. Never interpolate operator text into an executable command.

## Verification gates

1. Synthetic handlers and deterministic clocks exercise every transition, invalid signatures, expired trust, rollback of time, duplicate attempts and cancellation races. Assert zero dispatch on every denial.
2. Real disposable PostgreSQL with two owners exercises forged references, grant withdrawal, simultaneous claims, audit failure, database restart and lost receipts. Chromium verifies exact confirmation, revoked sessions, account switching and inert evidence.
3. A disposable Windows VM exercises protected journal restart at every durable boundary, denied ACLs, full disk, corrupt storage and redacted read-only diagnostics. No automatic repeat of uncertain effects.
4. Only separately reviewed lab fixtures may use a harmless spawned target or generated files in a temporary approved root. Exercise PID reuse, identity mismatch, links, replacement, collision, interruption and byte-for-byte restoration.
5. Simulate containment first. Native testing requires separate explicit authorization, an isolated VM or dedicated test endpoint, independent console, named recovery operator and verified snapshot. Exclude the primary workstation. Demonstrate management survival, offline expiry, reboot, partial failure, emergency release and baseline restoration. Stop on any unexplained policy difference.

## Open dependencies

| Existing debt | Consequence |
|---|---|
| TD-001, TD-002 | Short-lived WMI gaps and PID reuse prevent historical targeting. Live identity is a termination prerequisite |
| TD-003 | Watcher overflow prevents proof of file state. Quarantine requires independent live inspection |
| TD-004, TD-005 | Production TLS and proxy validation gate command transport. Instance-local sockets require REST reconciliation and topology testing |
| TD-006, TD-007, TD-008 | Demonstrate capacity, power-loss consistency, audit retention, export and recovery before production effects |
| TD-009, TD-010, TD-011 | 4688-only scope, absent bookmark replay and policy dependence limit corroboration |
| TD-012 | Pre-durable burst loss requires separate bounded control and result capacity |

Additional blockers include action-scoped session reauthentication, device trust provisioning, collector health visibility, independent containment approval, verified result delivery, privileged tampering controls and deployment migration preflight. Sampled network evidence and bounded correlation cannot establish containment. Track these alongside the [Phase 7 register](phase-7-completion.md).
