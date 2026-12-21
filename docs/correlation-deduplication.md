# Correlation deduplication

| Identity | Boundary |
|---|---|
| Producer delivery | The endpoint and producer Event UUID identify delivery. Identical content returns the stored Event. Conflicting content returns an identity conflict. Neither creates correlation work. |
| Stored observation | The database Event UUID identifies one accepted source observation. Equal timestamps, identical names, and compatible PIDs leave observations independent. |
| Correlation job | The anchor Event UUID, immutable rule-version UUID, and generation identify a job. Generation zero is initial work. Generation one is the single possible late-arrival pass. |
| Evaluation | A worker claim uses a new lease token. An expired or replaced token cannot finish or publish work. An evaluation can observe more eligible Events after retry. |
| Finding | The endpoint, immutable rule-version UUID, ordered pair of distinct database Event UUIDs, and relationship identify one finding. |
| Cross-source equivalence | A possible shared observation is a supported relationship with limited evidence. The original Events and Detections retain their separate provenance. |

An episode in this schema is one pair, rather than a time bucket or a merged incident. The two Event UUIDs are validated, lowercased, and ordered before insertion. PostgreSQL checks the ordering and enforces the unique tuple. Correlation pins rule versions directly. There is currently no separate Correlation policy-revision object, and changing a deployment assignment does not relabel already queued jobs or findings. Detection policy revisions stay outside this key.

Opposite anchors and overlapping windows can propose the same pair. Workers insert findings in canonical order and skip an existing unique key within their fenced completion transaction. Job results distinguish evaluated matches from newly inserted findings. A duplicate leaves the prior finding's evidence, evaluation time, and producing job intact. Distinct Event pairs or a different rule version remain distinct, even when they share one Event, PID, time window, or executable name.

Late evidence can create a new immutable pair finding. There are no finding revisions or mutable evidence associations. The follow-up job links its triggering Event and preserves its own outcome, including an ambiguous result. Historical findings represent the evidence visible at their producing evaluation. A later ambiguous evaluation does not erase a historical finding or establish that it is still supported by every subsequently collected observation. Analyst history and original detections remain intact.

See [late arrivals](correlation-late-arrivals.md) and [worker fencing](correlation-scheduling.md).
