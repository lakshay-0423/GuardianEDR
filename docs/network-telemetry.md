# Network telemetry ingestion

Network monitoring is off by default. Set `GUARDIAN_AGENT_NetworkMonitoring__Enabled=true` on an authorized endpoint to submit [Windows IP Helper observations](network-collector.md). The collector samples TCP listeners, TCP connections and state changes, and bound UDP endpoints over IPv4 and IPv6. It preserves wildcard local bindings and numeric IPv6 scope information. UDP endpoints and TCP listeners lack remote metadata. Direction is always null. PID and best-effort process name may be null. The collector does not record exact connection start or stop times.

The strict V1 envelope uses category `NETWORK`, type `NETWORK_CONNECTION_OBSERVED`, source `windows.network`, a producer UUID, and UTC occurrence time. The payload requires protocol, address family, observation kind, local address and port, and explicit nullable remote address and port, state, PID, process name, and direction. The remote fields are both present or both null. Both addresses must match the declared family. Only TCP can carry state. A TCP listener uses `Listen` and has no remote endpoint.

## Delivery and access

The collector passes the envelope to the [shared R10 worker](telemetry-delivery.md). The bounded queue reports refused admissions. A record becomes recoverable after the endpoint-bound DPAPI spool accepts it. Its producer UUID survives batching, retry, credential renewal, process restart and replay after a lost acknowledgment. The existing authenticated single and batch routes use the same category registry. Batches can contain process, file and network records. Invalid records receive individual permanent outcomes. Windows Security remains disabled.

The shared PostgreSQL `Event` table derives endpoint identity from authenticated credentials and ingestion time from the server. The endpoint and producer UUID namespace gives identical replays a duplicate acknowledgment. Conflicting content leaves the original row immutable. `GET /api/events?category=NETWORK` and `GET /api/endpoints/:id/events` expose the payload to the owner. The existing process and file pages keep their category filters.

## Network events dashboard

Open **Network events** at `/events/network`. The table shows local occurrence time, endpoint, observation kind, transport, local and remote sockets, available TCP state, and best-effort process association. IPv6 socket labels bracket the address and preserve numeric scopes. Wildcard addresses and port zero retain their reported values. Missing endpoints and process metadata display as unavailable. **Details** shows both UTC timestamps, event and endpoint identifiers, source, schema version, address family, and unknown direction. TCP state describes the sampled socket. UDP observations describe local bindings.

Choose endpoint, observation type, transport, and occurrence time range, or reset all filters. The view fixes `category=NETWORK` and requests 25 records per page. The API accepts exact `protocol` and `observationKind` filters only with this category. The same parameterized JSON predicates apply to rows and counts alongside endpoint ownership. Time bounds are inclusive at the start and exclusive at the end. Rows sort by occurrence time descending and then by database ID descending. Broad or deep queries can cost more because JSON field filtering and offset pagination run against the matched history. This change adds no indexes or migrations. Narrow by endpoint and time when reviewing older events.

A representative plan in the disposable fixture used the existing owner and event endpoint indexes, then applied the JSON predicate and sorted by occurrence time and ID. This fixture plan provides no production latency estimate.

Use **Refresh** for new results on the current page. The control is disabled during a request, and the existing authenticated WebSocket status remains visible. Network telemetry does not trigger automatic refetches. Navigation and session changes clear page state and cancel pending requests. Socket addresses are displayed as text without links or lookups.

## Self-traffic and privacy

Before submission, the sink excludes TCP rows bearing the current agent PID. This covers the agent's own enrollment, heartbeat, renewal and batch sockets without destination or process-name filtering. Other processes remain visible, including loopback peers and processes using the same destination. Debug logs retain only the observation ID, kind and state. Address and process metadata are sensitive and are stored under existing spool and authorization controls. Collection never reads packet payloads or credentials and uses no external address enrichment.

## Verification

Run `node scripts/verify.cjs network:collector` for native loopback checks and `node scripts/verify.cjs network:ingestion` on Windows with a dedicated [PostgreSQL fixture server](testing.md) and Chromium. The runtime harness starts the compiled agent and Express. Its Development-only PID filter accepts loopback observations from a dedicated socket fixture process. It verifies IPv4 delivery, IPv6 spool acceptance during an outage, and replay after restart and a deliberately lost batch acknowledgment. The same run verifies mixed process, file and network delivery and owner-scoped browser and API access.

The Chromium checks open the network view with actual collected IPv4 and IPv6 TCP events. Synthetic UDP records exercise scoped IPv6, port zero, absent process and remote metadata, and pagination. The same browser session navigates between process, file, and network views and switches accounts to check that details and rows clear.

The first snapshot is a quiet baseline. Unchanged tuples do not emit again, and the shared queue and spool caps govern all categories. Connections can disappear between snapshots or reuse a tuple. Polling, normalization and retries cannot recover a missed observation or a record dropped before durable acceptance.

In the Windows loopback run, the IPv4 listener persisted in 1.845 s and the IPv6 listener reached protected storage in 0.417 s during the outage. The mixed outage spool held eight records occupying 5,376 bytes. At that point the agent had used 1.36 s of cumulative CPU time, with 68.5 MiB working set and 22.9 MiB private memory. After the second restart and restoration, the duplicate acknowledgment and empty spool were observed in 0.618 s. These are fixture measurements for a one-second polling interval, with no sustained production load.
