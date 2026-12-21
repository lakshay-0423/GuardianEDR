# PROCESS and sampled NETWORK activity

**Key** `builtin.correlation-process-network-sample` · **Version** 1 · **Severity and confidence** LOW

The rule compares a normalized PROCESS start with an IP Helper network observation on the same owned endpoint. It needs an observed PID and compatible Windows executable basename, with the sampled occurrence at or after the process start and no more than 5,000 ms later. A supplied intervening termination or competing start makes the relationship uncertain. Missing PID or name cannot confirm attribution. The rule caps candidates at 32 and evidence at 768 bytes per pair.

The interpretation is `POSSIBLY_SAME_PROCESS_INSTANCE`. The original network observation retains its protocol, kind, state, and address fields. Connection direction remains unknown. A UDP endpoint is a local binding without an observed peer. A loopback connection or local binding can be ordinary application behavior.

Review the actual state and network observation kind and look for conflicting lifetime evidence. PID ownership and names are sampled. Short-lived sockets can be missed, and the agent's enrichment-time process start check is not emitted as a verified start timestamp.

The native fixture launches a uniquely named, held Windows process. The real process monitor captures its start, and the Windows IP Helper collector captures that process's established loopback TCP sample and its UDP binding. The test submits production-format envelopes through authenticated ingestion into disposable PostgreSQL and evaluates the registered rule against the stored observations, including owner isolation. The report identifies the actual process source as WMI or snapshot fallback.

In the Prompt 53 verification run, snapshot fallback recorded the start. Both the established TCP sample and the UDP binding matched the exact stored Event IDs at 115 ms after the start. Both relationships retained LOW confidence.
