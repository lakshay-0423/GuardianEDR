# Investigation security review

Prompt 59 uses generated owners and localhost fixtures. No production endpoints, policy pins or routes change.

## Boundaries and evidence

* `backend/src/routes/case.routes.js` authenticates the router. Strict schemas reject injected owner and author fields. The service derives ownership from the session and checks endpoint ownership for creation, status changes, notes and association changes. Finding references must share the case endpoint. Composite foreign keys also protect direct inserts. Replaying a request with changed content conflicts. A failed mandatory activity insert rolls back the business change.
* Case detail, lists, activity, notes and timelines authorize through the case and owned endpoint. Correlation reads in `correlationFinding.routes.js` check both owner and job endpoint. Unknown and foreign detail IDs are hidden. Agent credentials fail authentication. The correlation list omits payloads and detail uses an evidence allowlist. The two-owner case tests cover foreign links, replay, revision races, immutable notes, ownerless data and restricted projections.
* Case and correlation lists cap pages at 100 and rows at 50. Notes cap input at 2,000 characters. Creation accepts at most 20 initial references. Timeline cursors pin the time window and case revision. These limits do not bound the cost of aggregate counts over an owner's full retention period.
* Candidate retrieval revalidates the immutable rule inside an owned repeatable-read snapshot. The shipped rules request 32 candidates plus one overflow witness. Context reads are separately bounded. Exhaustion remains visible as incomplete coverage. The scheduler serializes admission per owner and can reject the entire ingest transaction with HTTP 503. Monitor retry pressure alongside spool capacity.
* The browser fixture exercises inactive markup in notes and timelines, account switching, history navigation and manual reconciliation. WebSocket hints carry type, endpoint and time only. The REST session remains authoritative. See the WebSocket and REST suites in `node scripts/verify.cjs all` for revocation and independent-owner checks.

## Residual risk

Application append-only APIs and database mutation guards cannot protect against a privileged administrator. Bound response size and access control do not establish production throughput, retention safety or protection against every denial of service. No new exposure was observed in the exercised paths. Repeat the checks with representative tenant skew and retention before rollout.
