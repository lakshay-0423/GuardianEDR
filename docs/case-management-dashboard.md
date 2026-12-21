# Case management dashboard

The React dashboard links to Investigation cases and Correlation findings from primary navigation. Existing Alert and Detection detail pages also offer case creation. A case has one owned endpoint and can contain any combination of that endpoint's Alerts, Detections, and Correlation Findings.

## Routes and contracts

| Dashboard | Dashboard API |
| --- | --- |
| `/cases` | `GET /api/cases` lists cases by creation time and UUID. It supports status and endpoint filters. `GET /api/cases/summary` returns owner-wide counts for case statuses, Correlation Findings, and Alerts whose latest disposition is unreviewed or absent. |
| `/cases/:id` | Case detail includes the endpoint hostname, active finding count, lifecycle, timestamps, revision, and allowed transitions. Finding reads can select one kind and include the current disposition for linked Alerts. |
| `/cases/:id/timeline` | The existing timeline API provides a bounded UTC view of original Events, findings, and case activity. The case detail also shows a ten-entry preview. |
| `/correlation-findings` | `GET /api/correlation-findings` supports endpoint, relationship, and evaluation range filters. It returns projectable rule versions and endpoint summaries. |
| `/correlation-findings/:id` | `GET /api/correlation-findings/:id` provides bounded evidence, evaluation coverage, and source observations without raw payloads or job internals. |

Case and correlation list APIs order records deterministically, using UUID as the final tie-breaker. They return bounded pages of up to 50 records with a maximum page number of 100. New records can shift offset pages; refresh to reconcile the latest list. The dashboard fetches only the selected case section. Notes and activity use revision cursors. Dashboard API responses use no-store and recheck ownership on every read or mutation.

## Notes and activity

`GET /api/cases/:id/notes` accepts `limit` and an exclusive `before` revision. `POST /api/cases/:id/notes` accepts plain text up to 2,000 characters, a UUID request identity, and the expected case revision. Use a separate note to correct an earlier entry. Notes can be recorded on closed cases. Finding membership still requires reopening.

PostgreSQL stores the note, case revision, and immutable `NOTE_ADDED` activity in one transaction. The activity references the note UUID and never duplicates the body. Idempotent retries preserve the original note and revision. Triggers prevent normal database updates, deletes, and truncation of the note table. Privileged database administrators retain schema authority. The additive migration preserves existing case activity.

## Refresh and verification

Case and correlation activity publishes minimal owner-scoped hints after commit. The dashboard collapses those hints into a single manual-refresh indicator. No note or evidence is transmitted in a hint. Account changes and navigation abort stale requests and discard investigation content.

Use `node scripts/verify.cjs investigation:cases` for disposable PostgreSQL API, migration, pagination, and ownership checks. Use `node scripts/verify.cjs browser` for the Chromium analyst workflow. The test fixture measures local summary and timeline plans on disposable data; those observations do not establish production capacity.
