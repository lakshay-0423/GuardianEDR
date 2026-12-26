# Response replay protection

## Storage and identity

Use a dedicated local NTFS directory with restrictive ACLs, outside telemetry roots. Use one stable absolute Response:ReceiptFile path per enrollment. Reserve its .guard and .pending siblings. Do not use a shared drive, sync folder or a writable directory shared with untrusted users.

An exclusive file handle serializes readers and writers across processes. First use creates a guard and an empty journal without overwriting existing data. Windows CurrentUser DPAPI protects the entire JSON snapshot with additional entropy derived from format version, endpoint UUID, AgentSession UUID and device public key. A write flushes a staging file to disk and replaces the snapshot in the same directory. The previous committed snapshot is authoritative until replacement. A missing snapshot with an existing guard fails closed.

Each validated UUID has one local attempt UUID, VALID validation outcome, processing state, result and LOCAL_ONLY result delivery state. The SHA-256 digest covers the exact protected header and payload including authorization, parameters and lifetime. Different ECDSA signature bytes over identical verified content do not create a new attempt. The transport separately acknowledges the exact received compact bytes. A different authenticated intent reusing a UUID records its first conflicting digest and emits a security error. The original decision remains intact.

## Recovery table

| Last durable state | Behavior after interruption |
|---|---|
| No entry | A still-authorized redelivery can validate and start a new attempt. |
| VALIDATED | No dispatch marker yet. A valid replay can continue the same attempt. |
| DISPATCHING | Recover as UNKNOWN before processing more work. Never redispatch. |
| COMPLETED | Return the stored local result on a valid identical replay. |
| UNKNOWN | Return uncertainty on valid replay. No automatic retry. |

A failure after the marker but before the handler can conservatively become UNKNOWN. There is no result-upload or result-acknowledgement protocol in this milestone. The before-ack test exits after local processing returns and before transport acknowledgement. Loss of custody acknowledgement can cause another offer. It cannot authorize another dispatch against intact history.

## Limits and recovery

Retain all records throughout the enrollment, up to 256 identities or 192 KiB protected bytes per snapshot. There is no automatic eviction. Reject new work at capacity while preserving replay checks. Keep space for staging and monitor capacity before rollout. A full journal requires controlled retirement of the enrollment.

On corruption, decryption failure, missing state or unexpected binding, disable response and stop the worker. Withdraw the grant, revoke the enrollment and cancel outstanding offers. Preserve the files for investigation and reconcile server activity with any uncertain attempts. Do not clear the guard, restore an older snapshot or retry uncertain effects. Provision a new enrollment, device key, trusted pin and unused path after review. Ordinary token rotation in the same session does not change journal identity. Recovery into a new session never inherits pending work.

The guard and DPAPI do not prevent a privileged actor or compromised worker identity from removing all files, changing the configured path or rolling back a valid snapshot. Reliable local storage and deployment controls are required. Windows process-exit tests do not prove power-loss durability. Replay protection provides no exactly-once guarantee across an external action and a local commit.

The [focused checks](agent-response-validation.md) use real DPAPI, signed C# fixtures and separate processes exiting at six checkpoints. They check one dispatch marker, durable uncertainty, conflict retention, enrollment isolation, corruption refusal and bounded capacity.
