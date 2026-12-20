# Detection rule inventory

All rule keys have a configured slug suffix. Version 1 preserves the original definition. Version 2 is the current owner-template version and adds reviewed explanation policy with the same match semantics. Indicators require operator configuration and explicit activation in a sealed policy. Eligible matches generate Alerts only when the pinned membership opts in. None ship enabled. No ATT&CK mappings are assigned.

| Key prefix | Operations and required fields | Severity / confidence | Benign explanations and limitations | Verification |
|---|---|---|---|---|
| `builtin.process-basename.` | PROCESS start, exact reported basename | LOW / LOW | Authorized tools and unrelated files can share the name. Short-lived starts can be missed. | Synthetic, native WMI and native snapshot |
| `builtin.process-image-path.` | PROCESS start, exact image path | LOW / MEDIUM | Approved deployment and maintenance locations can match. Path enrichment and aliases vary. | Synthetic |
| `builtin.process-parent-child.` | PROCESS start, exact parent and child basenames | LOW / LOW | Installers and launchers create legitimate pairs. Optional metadata and PID reuse limit lineage. | Synthetic |
| `builtin.file-created-name.` | FILE create, exact filename | LOW / LOW | Normal saves and installations can share names. Watched roots limit scope. | Synthetic and replay of native create Events |
| `builtin.file-protected-path.` | FILE modify or delete, exact path | LOW / MEDIUM | Editing, sync and backups can match. No actor or content is collected. | Synthetic and replay of native modify/delete Events |
| `builtin.file-rename-pair.` | FILE rename, exact old and new paths and destination extension | LOW / MEDIUM | Ordinary save and rename operations can match. Watcher overflow can leave gaps. | Synthetic and prior native watcher fixture |
| `builtin.network-remote-ip.` | NETWORK sampled TCP connection, remote IP and optional port | LOW / LOW | NAT, shared hosting and address reuse limit attribution. Polling does not provide direction. | Synthetic and prior native TCP loopback |
| `builtin.network-listener.` | NETWORK TCP listener, local IP and optional port | LOW / MEDIUM | Ordinary services listen locally. Wildcard binding does not determine exposure. | Synthetic and prior native IPv4 and IPv6 listeners |
| `builtin.network-process-binding.` | NETWORK TCP listener or UDP binding, local address and port plus observed process name | LOW / MEDIUM | Ordinary applications bind ports. Enrichment is best effort. UDP has no peer. | Synthetic and replay of a native UDP binding |
| `builtin.security-4688-basename.` | WINDOWS_SECURITY 4688 versions 0–2, exact basename | LOW / LOW | Routine software and renamed copies can match. Effective audit policy and channel access are required. | Synthetic and prior native 4688 v2 |
| `builtin.security-4688-creator-child.` | WINDOWS_SECURITY 4688 version 2, exact creator and child basenames | LOW / LOW | Installers and authorized automation produce pairs. Creator is optional and historical replay is absent. | Synthetic and prior native 4688 v2 |

Provider notes and examples are in the [process](process.md), [file](file.md), [network](network.md), and [Windows Security](windows-security.md) rule guides.

Prompt 43 measures these 11 patterns at both existing versions using the [labeled quality corpus](../detection-quality.md). See the [false-positive analysis](../detection-false-positive-analysis.md) for ordinary indicator collisions, case semantics, and open collection limitations.
