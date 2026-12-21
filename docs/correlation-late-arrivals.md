# Bounded correlation late arrivals

The ingestion transaction can enqueue a single follow-up job for a previously scheduled anchor under the same currently assigned immutable rule version. Scheduling remains owner-opt-in. The new Event, the normal Detection writes, and any admitted follow-up commit before the agent receives acknowledgment.

## Time and eligibility

- Use the database clock when admitting work. Both the newly inserted candidate and the earlier scheduled anchor must have occurrence times in the inclusive interval from 120 seconds before admission through five seconds after it. The earlier anchor's database ingestion time must also be within the last 120 seconds.
- The candidate's actual category and type must match the rule. The pair must satisfy the rule's inclusive occurrence window, with its existing maximum of 30 seconds. "Earlier" refers to the anchor's admission. Either Event can have the earlier occurrence, and equal times are eligible when the rule permits them.
- These limits accommodate bounded arrival skew. They supply no clock synchronization or causal guarantee. An Event outside the limits is still stored normally and eligible for its usual initial scheduling if it is itself an anchor. It does not trigger the follow-up path.
- A candidate can revisit an initial job in processing, completed, or retries-exhausted state. A pending or retrying job can see the candidate at its next claim. Ingestion locks the initial row until commit so a simultaneous claim cannot race ahead of that Event. Permanent invalid-data or candidate-limit failures are outside the follow-up path.
- A new deployment pin does not backfill old anchors or revisit retired versions. A pending job already pinned to a retired version still evaluates as pinned. Its read snapshot can include newly committed Events permitted by that rule.

## Work bounds and recovery

Candidate admission probes an indexed endpoint/category/type/occurrence range for each applicable Event and version, returning at most 33 prior jobs for each probe. It coalesces repeated anchors within a batch and considers at most 32 distinct anchors, or less when the configured owner cap must leave room for initial jobs. A sentinel detects overflow. The backend records a sanitized admission warning when this bound is exceeded. PostgreSQL can inspect more index entries in a dense time slice. Excess observations remain stored. There is no background scan to recover candidates excluded by this cap.

Each anchor and rule version can get at most one follow-up job. Multiple candidates before that job reads can share the same evaluation, and a later candidate after that evaluation does not generate a third pass. A follow-up waits the existing settle interval and uses the existing candidate and context limits. It cannot enqueue additional work. Its immutable trigger UUID is provenance for admission, and the evaluation still reads the current bounded window.

The existing per-owner outstanding-job cap also applies to follow-ups. Temporary saturation returns HTTP 503 and rolls back that request, preserving agent retry. Identical delivery replay checks the persisted Event identity and never creates another trigger. A crash leaves a durable follow-up available for the normal lease recovery path. The transaction still fences evidence and completion together.

The horizon and one-follow-up limit deliberately exclude a complete history reconstruction. Burst saturation, missing collector evidence, retired pins, and observations beyond the horizon can leave independent Events without a correlation finding.

## Verification

`node scripts/verify.cjs correlation:reconciliation` covers late arrival, equal timestamps, lost acknowledgment, replay, scope, pin changes, and crash recovery against disposable PostgreSQL. The scheduling suite also exercises overlapping claims and findings, bounded admission, and physical database restart when configured.
