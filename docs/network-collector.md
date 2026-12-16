# Windows network collector

Prompt 23 adds opt-in, local Windows socket observations. The agent uses IP Helper's TCP and UDP owner-PID tables. The APIs expose TCP states and local UDP bindings for IPv4 and IPv6 from a standard Windows user session. Access to process names can be limited by the running account. ETW kernel tracing offers event-driven lifecycle coverage with additional tracing session and privilege requirements. The managed active-connection APIs lack owner PID. IP Helper provides the metadata needed for this first collector. [TCP API](https://learn.microsoft.com/en-us/windows/win32/api/iphlpapi/nf-iphlpapi-getextendedtcptable) · [UDP API](https://learn.microsoft.com/en-us/windows/win32/api/iphlpapi/nf-iphlpapi-getextendedudptable) · [Kernel TCP/IP events](https://learn.microsoft.com/en-us/windows/win32/etw/tcpip)

## Observation contract

| Kind | Fields and meaning |
| --- | --- |
| `TCP_LISTENER` | Local address and port, PID if available, and state `Listen`. Remote fields are null. Wildcard addresses describe local bindings. |
| `TCP_CONNECTION` | Local address and port, known remote endpoint, available state and PID. A state is a sample of the OS table. A new observation does not establish when the underlying connection began. |
| `UDP_ENDPOINT` | Bound local address and port and available owning PID. Remote endpoint and state are null. The table provides no per-datagram metadata. |

All observations carry the transport protocol and address family. IPv4-mapped IPv6 addresses remain IPv6. Scoped IPv6 addresses preserve the scope when provided. Ports and scope IDs use native table network byte order. Direction is null for all observations. PID zero and unavailable PID are null. The collector looks up at most 128 distinct process names per poll, discards that cache after each poll, and skips names for inaccessible, exited, or detectably recycled processes. Some PID reuse is indistinguishable in snapshots. [TCP IPv6 layout](https://learn.microsoft.com/en-us/windows/win32/api/tcpmib/ns-tcpmib-mib_tcp6row_owner_pid) · [UDP IPv6 layout](https://learn.microsoft.com/en-us/windows/win32/api/udpmib/ns-udpmib-mib_udp6row_owner_pid)

The first successful snapshot establishes a quiet baseline. Later polls emit newly observed tuples and TCP state changes. The correlation key consists of protocol, local and remote endpoints, and owning PID. Address family and scope are part of address identity. An absent tuple is removed from correlation and produces no termination event. A failed snapshot preserves the previous successful baseline. A process restart clears the baseline. Each emission has its own producer UUID and millisecond UTC sample time in the V1 `windows.network` envelope.

## Configuration and operations

| Setting under `NetworkMonitoring` | Default | Bounds or purpose |
| --- | --- | --- |
| `Enabled` | `false` | Explicit opt-in after normal agent startup authorization |
| `IntervalSeconds` | `5` | 1–60 seconds between completed polls |
| `IncludeTcp`, `IncludeUdp` | `true` | At least one protocol when enabled |
| `IncludeIPv4`, `IncludeIPv6` | `true` | At least one family when enabled |
| `MaximumEntries` | `4096` | 16–20,000 entries across enabled tables |

For example, set `GUARDIAN_AGENT_NetworkMonitoring__Enabled=true` in the agent environment. Each native table allocation is capped at 2 MiB, and native retries are capped at four calls per table. The provider validates the row count and returned length before parsing. An oversized or incomplete snapshot is discarded. The collector runs one poll at a time and checks cancellation between calls and during parsing. Individual synchronous native calls finish before cancellation takes effect. Repeated failures are logged once per failure period. The local sink logs the observation ID, kind, and TCP state at Debug level. Addresses, ports, and process names stay out of those logs. Prompt 24 can connect the typed envelope to authorized shared delivery and production ingestion.

## Verification and privacy

Run `node scripts/verify.cjs network:collector` on Windows. The standalone command needs neither PostgreSQL nor a frontend build. Its sockets use only IPv4 and IPv6 loopback, with test-owned ports and PID. The underlying OS queries read host-wide metadata into memory. The fixture filters rows before capturing observations, and it does not persist unrelated metadata. The provider reads no packet payloads, credentials, or command lines. It makes no external connections and applies no network policy.

The controlled experiment creates three short-lived TCP connections per family and samples after closure. A connection that opens and closes between polls can be missed. A tuple can also be reused between scans. Neither normalization nor delivery can recover activity the provider never observed. With the default five-second delay, the first sample of a persistent socket generally arrives within one polling interval plus native query and scheduling time. Separate native tables are sampled sequentially.

On Windows build 26300 with .NET SDK 8.0.423, a standard-user run verified one held TCP connection and one UDP binding per family. It captured both sides of each held TCP connection, emitted zero duplicates on repeated snapshots, and found zero of six short-lived tuples in post-close samples. The first manual post-connect poll published in 11.3 ms for IPv4 and 1.0 ms for IPv6. Across a 265 ms fixture window, process CPU time increased by 188 ms, working set increased from 28,704 to 34,620 KiB, and private memory increased from 8,732 to 11,316 KiB. Handles went from 212 to 271 and threads from 8 to 15. Those are whole-process readings including .NET and socket initialization and shutdown. The fixture takes immediate samples rather than running a sustained five-second polling workload.
