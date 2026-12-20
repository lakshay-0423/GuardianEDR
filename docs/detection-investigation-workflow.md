# Detection investigation workflow

1. Open **Detections** for persisted rule matches or **Alerts** for investigation records.
2. Filter by category, severity, confidence, timestamp range or endpoint UUID. Detections also support Alert association, event type, occurrence range and immutable rule version ID. Use **Apply filters** and the page controls. Use **Refresh** to reconcile manually.
3. Select a record to inspect the pinned rule version and policy revision, severity, confidence, deterministic explanation and condition evidence. The **Detection Rules** link opens current configuration. The investigation record retains the historical version used at evaluation.
4. Follow the source Event link for normalized observation values and producer identity. Follow the endpoint link for hostname, endpoint ID, connectivity and last heartbeat.
5. Read the rule-specific limitations and review legitimate explanations. Confirm relevant observations using independently available context before assigning incident meaning.

The evidence table shows the approved field, operator, expected value, observed value and recorded outcome. Missing values appear as unavailable. Empty strings are labeled separately. Evidence budget omissions are indicated when recorded. Windows record IDs retain their exact string representation. Links refer only to internal application records. Values such as executable paths and network addresses render as inert text.

UTC display separates Event occurrence, agent observation where present, backend ingestion, Detection evaluation and Alert creation. These times do not measure attack duration. Endpoint heartbeat reflects connectivity and does not establish collector health.

| Category | General collection limitations |
|---|---|
| Process | Short-lived WMI coverage gap, best-effort enrichment and reusable PID identities |
| File | Configured watched roots, watcher overflow and limited reconciliation |
| Network | Sampled endpoint metadata, gaps for short-lived connections, UDP binding semantics and no packet contents |
| Windows Security | Event 4688 only, audit policy and channel access dependency, no persistent bookmark recovery or historical replay |

The controlled Chromium test submits normalized synthetic Events through authenticated ingestion to exercise the dashboard contract. Native Windows verification uses the existing collector fixture and checks persisted Detection evidence and source links. For the Security variation, only run under an authorized fixture policy and restore the prior effective setting after verification. A Windows host without the required audit configuration cannot establish native 4688 coverage.


The Prompt 42 Windows run displayed persisted process, file, network and Windows Security Detections through the investigation detail and source routes. The Security fixture produced two native 4688 version 2 Events and four Detections covering the executable basename and creator-child rules. Exact record strings were checked and replay created no duplicates. Effective Process Creation auditing was `No Auditing` before the run, `Success` during the authorized fixture, and `No Auditing` after verified restoration.
