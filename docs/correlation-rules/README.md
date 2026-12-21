# Cross-family correlation rules

These built-in templates provide investigation context. They carry LOW severity and LOW confidence, and never promote a Finding to an attack verdict. Original Events and any Detections keep their own identities. Applying the migration, listing patterns, or registering a version does not activate scheduling.

| Proposed pattern | Classification | Evidence and scope |
|---|---|---|
| A · PROCESS + Windows Security 4688 | IMPLEMENTED WITH LIMITED EVIDENCE | Same owned endpoint, PID and normalized basename, with starts at most 2 seconds apart. [Process and 4688 starts](process-security-start.md) |
| B · PROCESS + NETWORK | IMPLEMENTED WITH LIMITED EVIDENCE | Same owned endpoint, sampled PID and basename, and network occurrence 0–5 seconds after process start. [Process and network samples](process-network-sample.md) |
| C · FILE + PROCESS | DEFERRED DUE TO TELEMETRY LIMITATIONS | The watcher emits file operation and path information without a responsible process. Path or time proximity is insufficient for attribution. |
| D · Multiple related Detections | DEFERRED DUE TO TELEMETRY LIMITATIONS | Grouping requires a reviewed shared-evidence definition and provenance accounting. Multiple LOW-confidence Detections and duplicated observations do not justify stronger confidence on their own. |

## Registration and opt-in

Run `node scripts/register-correlation-rules.cjs --list` to inspect the two definitions without connecting to a database. An authorized deployment operator can use `node scripts/register-correlation-rules.cjs --register process-security-start` or `node scripts/register-correlation-rules.cjs --register process-network-sample` with an explicitly supplied `DATABASE_URL` for the intended migrated database.

Registration prints the immutable version UUID and is idempotent for identical content. Registering, deploying, and evaluating are separate operations. Pin the returned UUID to the authorized owner through `CORRELATION_OWNER_VERSIONS`, then explicitly enable the [scheduler and worker](../correlation-scheduling.md). No indicator data or rule is seeded. There is no unrestricted public registration endpoint.

## Verification

Run `node scripts/verify.cjs correlation:rules` for synthetic coverage and `node scripts/verify.cjs correlation:scheduling` for PostgreSQL registration, authorization, and replay. Run `node scripts/verify.cjs correlation:native` on Windows with disposable PostgreSQL and Chromium. The native run uses a held fixture process, temporary file activity, and TCP and UDP loopback. Security collection requires effective Process Creation Success auditing and channel access. Any policy change requires fresh explicit authorization and verified restoration.

TD-002 remains open. No process creation timestamp and boot/session identity pair is available in the normalized contracts. TD-001 limits short-lived process coverage. File watcher reconciliation and Security 4688 audit dependencies remain tracked in the existing telemetry acceptance records. [Observation identity](../observation-identity.md)
