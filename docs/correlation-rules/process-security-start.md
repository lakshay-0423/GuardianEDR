# PROCESS and Security 4688 starts

**Key** `builtin.correlation-process-security-start` · **Version** 1 · **Severity and confidence** LOW

The rule compares a normalized PROCESS start with a Security Event 4688 on the same owned endpoint. It requires compatible PID and Windows executable basename and an inclusive occurrence-time difference of at most 2,000 ms. The comparison accepts the same timestamp and handles either source reporting first. Intervening termination or competing start evidence can veto the relationship. Creator fields and exact record IDs remain with the original 4688 record. Neither is required or repurposed as a process-instance ID.

The only positive relationship is `POSSIBLY_SAME_PROCESS_INSTANCE`. Activity from normal software can satisfy these predicates. The two records can describe one creation and provide context without two independent votes for a threat. Missing or truncated names, reused PIDs, and collection delays limit interpretation.

Inspect both source Events, their occurrence times, and any available creator fields before attributing the observations. No new Alert or severity upgrade follows from the relationship. The rule caps candidates at 32 and evidence at 768 bytes per pair.

Synthetic verification uses the normalized Security 4688 contract fixtures with independent producer identities. Cases cover both time boundaries, benign matches, missing and conflicting fields, different PIDs or endpoints, duplicate delivery identity, PID reuse, and competing starts. Fresh native 4688 verification requires a host with the appropriate audit policy and access.
