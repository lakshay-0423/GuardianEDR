# Network activity detection rules

See the [rule inventory](README.md) for version 2 rationale and the [evidence contract](../detection-evidence.md) for snapshot and privacy limits. Version 1 definitions retain their existing meaning.

Prompt 37 adds three opt-in rule patterns for V1 NETWORK records of type `NETWORK_CONNECTION_OBSERVED` from `windows.network`. Stable keys include the configured slug and examples start at version 1. Registration uses the immutable built-in registry, so identical definitions reuse the version and changed content requires a new version.

| Rule key | Required evidence | Severity / confidence |
|---|---|---|
| `builtin.network-remote-ip.<name>` | TCP connection observation, exact canonical remote IP, and optional configured remote port. | LOW / LOW. The peer matches a configured indicator with limited attribution. |
| `builtin.network-listener.<name>` | TCP listener observation, exact canonical local IP, and optional configured local port. | LOW / MEDIUM. The table supports the reported binding. |
| `builtin.network-process-binding.<name>` | Configured TCP listener or UDP binding, local IP and port, and exact case-sensitive process name. | LOW / MEDIUM. The confidence applies to the reported binding and available process association. |

Each rule records the condition fields as evidence and preserves the original observed address spelling. `registerNetworkRule(db, config)` requires `name`, `version`, `pattern`, `address`, and a short `provenance` describing the reviewed indicator or policy source. The remote form optionally accepts `remotePort`. The listener form optionally accepts `localPort`. The process form requires `localPort`, `protocol`, and `processName`. A missing optional port restriction broadens only the configured address and observation kind. No indicators ship configured or active. Registration leaves the active sealed global policy untouched. Owner-specific activation and expiry tooling are future work.

## Address and port comparison

`ipEquals` is an additive grammar-v1 operator restricted to NETWORK local and remote address fields. It validates IP literals with Node's network parser and uses WHATWG IPv6 serialization for canonical comparison. IPv4 and IPv6 stay distinct. Equivalent IPv6 spellings, including equivalent spellings of mapped IPv6, compare equal. IPv4-mapped IPv6 remains IPv6 and does not equal an IPv4 literal. Numeric IPv6 scopes compare by value, and a missing scope remains distinct from an explicit scope. A wildcard local binding only matches an explicitly configured wildcard of the same family and scope. Remote wildcard configurations are rejected. CIDR matching is deferred, and slash prefixes are rejected. The existing literal equality operators retain their prior behavior. Evaluation makes no DNS or network requests.

Port comparisons preserve numeric zero for local observations. Configured remote ports must be 1â€“65535. Unavailable peers and process names cannot satisfy their comparisons. UDP and listener records fail the TCP connection kind check before any remote comparison. A numeric port supplies no application protocol identity.

## Provider and investigation context

Windows IP Helper supplies sampled transport, family, kind, local address and port, paired nullable remote endpoint, nullable TCP state, nullable PID and best-effort name, source and UTC occurrence time. Direction is always null. A listener is a local binding, including when its address is wildcard. Firewall and routing context determine exposure. A UDP row reports a local endpoint only. TCP records show sampled presence and state. Polling can miss short-lived connections, and disappearance does not establish a termination event. Process names can be unavailable, and PID reuse precludes durable process identity. Payloads, DNS, application protocols, certificates, transferred bytes, and exact connection timing are outside this contract.

Shared hosting, NAT, VPNs and address reassignment can explain remote matches. Local applications and authorized services commonly bind listeners, including wildcard listeners. Review the policy reference, owner-scoped source Event, reported local and remote roles, and authorized service inventory. A match alone establishes neither exposure nor compromise.

## Verification

- `node --test backend/test/networkDetectionRules.unit.test.js` exercises canonical addresses, scope, mapped addresses, ports, wildcard bindings, unsupported inputs and uncertain metadata.
- `node scripts/verify.cjs detection:scheduling` checks definition identity, provenance, endpoint ownership boundaries and replay with real disposable PostgreSQL.
- `node scripts/verify.cjs network:collector` and `node scripts/verify.cjs detection:native` exercise controlled Windows loopback. The latter uses scoped process-owned sockets and checks listener and held TCP matches, UDP nonmatch, and replay.
- `node scripts/verify.cjs telemetry:contracts` and `node scripts/verify.cjs all` exercise mixed telemetry families, validation, authorization, and prior rules.

The Windows integration passed through native IPv4 and IPv6 listener delivery, lost-acknowledgment replay, and later held TCP and UDP observations. The sampled TCP loopback peer produced a Detection with its original address. The UDP binding completed without a remote or listener Detection. The fixture created zero alerts.
