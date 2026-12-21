# Bounded correlation architecture

Correlation remains in the Guardian EDR PostgreSQL monolith. Single-Event Detection keeps its current evaluation and Alert behavior. Correlation owns separate versioned pair rules, jobs, and findings. Applying the migration creates empty tables and indexes. Ingestion, Detection scheduling, workers, and APIs have no correlation hook.

| Option | Assessment |
|---|---|
| Inline correlation during ingestion | Shares the Event transaction but holds ingestion locks during candidate lookups and increases retry and acknowledgment latency. |
| In-memory correlation | Can bound local work, but restart loses pending windows and multiple backend processes can disagree. |
| PostgreSQL-backed jobs | Reuses transactional scheduling and durable lease patterns. Adds queue writes, indexes, sweeps, and retained references. Selected for future execution. |
| Periodic bounded reconciliation | Useful for repairing missed enqueue or explicitly handling late arrivals. Requires a checkpoint, a lateness policy, and caps per endpoint. Deferred. |
| Event-triggered candidate evaluation | Gives each job a specific committed source Event and avoids historical scans. It is the planned trigger for PostgreSQL jobs. |

## Transaction and failure boundaries

1. A future scheduling transaction can enqueue one job per normalized Event and immutable rule version in the same database transaction as acceptance. With scheduling enabled, an enqueue failure must fail that acceptance transaction. Identical delivery replay must leave the existing job intact.
2. Claims and expired-lease sweeps should use bounded, ordered `FOR UPDATE SKIP LOCKED` queries. Claims increment attempts and issue a fresh UUID fence using database time. A recoverable error sets an availability time and a failure enum. Persisted failure metadata contains no raw exception text or telemetry.
3. Evaluate outside a long-running transaction. Query a single owned endpoint and an indexed category/type/time slice, ordered by occurrence and Event ID. Read at most the version's candidate cap plus one. A saturated range should yield an explicit limit outcome rather than silently use an arbitrary subset.
4. Finalization should lock the job and verify the caller's lease token and expiry before producing findings. Recheck the fence at completion and roll back the findings if the lease is lost. PostgreSQL checks that the referenced job has a live lease and that its scope matches the evidence. The runtime token comparison and retry/sweep loop are future work.
5. An interrupted worker leaves a recoverable lease. The unique finding identity fences duplicate pair results after lost responses and retried jobs. The migration does not enqueue or execute work.

The rule's window limits event-time distance. It does not establish ingestion order or completeness. A later scheduling milestone must choose a lateness watermark and freeze the candidate view or declare how newly committed arrivals will be reconciled. The same evidence pair under the same version has a deterministic identity across arrival order. A different observed candidate set may produce a different pair. Fairness, workload capacity, retention, and settlement under late arrivals require runtime evidence.

The Event candidate index adds write amplification and storage to every Event. Job readiness and lease-expiry indexes are partial. PID or JSON expression indexes would add writes and imply a stable identity the current sources cannot supply. Introduce them only after measuring selector costs and reviewing semantics. The additive index build can acquire write-blocking locks on a populated deployment. Plan a deployment window based on measured table size.

See [Correlation data model](correlation-data-model.md), [Observation identity](observation-identity.md), and [Detection scheduling](detection-scheduling.md).
