# Detection and Alert dashboard

The dashboard overview shows owned endpoints, their connectivity, Detections evaluated and Alerts created in the selected period, all open Alerts, and counts grouped by category or severity. Periods are rolling UTC intervals of 1, 7, 30 or 90 days. Effective policy status shows owner or global scope, scheduling, and worker configuration. A configured worker has unknown live health. A period with no findings does not establish absence of malicious activity.

A Detection is a persisted matched evaluation. An Alert is a separate investigation record. An automatic Alert requires opt-in on the pinned policy membership. Historical Alerts may lack a Detection. Findings are observations rather than confirmed incidents.

| Method | Path | Result |
|---|---|---|
| GET | `/api/detections` | Owner-scoped, paginated matching Detections and associated Alert IDs |
| GET | `/api/detections/:id` | Owned Detection, evidence, pinned rule version and revision, Event and endpoint references |
| GET | `/api/detections/overview` | Counts, category and severity breakdowns, effective policy state |
| GET | `/api/alerts` | Owner-scoped, paginated Alerts with optional Detection provenance |
| GET | `/api/alerts/:id` | Owned Alert, bounded evidence and source metadata where available |
| GET | `/api/events/:id` | Owned normalized Event and endpoint reference |
| GET | `/api/endpoints/:id` | Existing owned endpoint context |

Lists accept `endpointId`, `category`, `severity`, `confidence`, `ruleId`, `from`, `to`, `page`, and `limit`. Detection filters also accept `eventType`, `ruleVersionId`, `occurredFrom`, `occurredTo`, and `alerted=true|false`. Alert filters accept `status`. Date filters use inclusive start and exclusive end. Detection time filters use evaluation and Alert time filters use creation. Confidence and rule filters exclude Alerts that lack the requested provenance. Detections sort by evaluation time descending and Alerts retain detection-time descending order, both with descending UUID ties. Counts and rows use the same snapshot per list request. Offset pagination uses 1–100 rows, defaults to 25, and allows up to page 1000. Refine filters if new arrivals move records between requests or the page bound is reached.

All routes use dashboard authentication and owner-scoped queries. Unknown and foreign detail IDs return the same resource-level 404. Responses carrying session data use no-store. List projections omit condition evidence and payload data. Relation projections use bounded Prisma queries without per-row lookups. The current schema has endpoint-owner and Detection endpoint/time indexes, plus Alert endpoint/status/time indexes. Query-plan measurements in the Chromium fixture describe a small disposable dataset.

The secure WebSocket publishes endpoint-only refresh hints after commit and owner authorization. Investigation lists reconcile on reconnect, coalesce relevant hints for 500 ms and limit execution to one list request at a time. The overview groups its refresh hints on a one-second interval. Finding lists, open detail and pending requests reset with the authenticated session. Evidence is rendered as text.

Run `node scripts/verify.cjs browser`, `node scripts/verify.cjs all`, `node scripts/verify.cjs telemetry:contracts` and, on a suitable Windows host, `node scripts/verify.cjs detection:native`. The Chromium fixture exercises authenticated ingestion and navigation. See the [investigation workflow](detection-investigation-workflow.md).


## Local fixture observations

One disposable run used Windows x64, PostgreSQL 18 and Chrome 159. The measurement point included two independent owners, five persisted Detections and four Alerts from four matching telemetry events. Detection list requests returned in 21?33 ms, the Alert list in 23 ms, Detection detail in 18 ms, Alert detail in 19 ms and the overview in 14 ms. First useful Detection render took 1.13 s and the second page took 0.92 s, including the refresh queue delay. A manual refresh made one list request, and four Alert hints coalesced into one list request.

The disposable query plans used the existing owner lookup and Detection endpoint/time indexes. The status-filtered Alert plan used the existing status/severity/time index. The category aggregate used the existing Event endpoint/ID and Detection event/version/revision indexes. No additional indexes were needed for this change. These small-fixture measurements provide no production latency guarantee.
