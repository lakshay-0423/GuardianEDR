# Detection reliability

Run `node scripts/verify.cjs detection:reliability` with the explicit disposable PostgreSQL cluster settings described in the [performance guide](detection-performance.md). The benchmark uses production enrollment credentials, normalization, policy pinning, the protected Windows spool, job claims, evaluation, transactions, and read APIs.

## Recovery boundaries

- The Windows fixture stages 24 protected Events while HTTP is unavailable, terminates only its owned agent process, restarts with the same spool and credentials, and checks all persisted producer identities against the protected filenames.
- The physical restart uses only the provisioned loopback cluster. While PostgreSQL is down, ingestion acknowledgements must fail and 16 new Events must remain protected. An attempted job claim and an attempted finalization must fail during the outage. The test verifies that the interrupted transaction leaves zero Detections and Alerts for the interrupted Event. After restart the job is reclaimed and completed on its second attempt, and its old lease is fenced out.
- Existing scheduling tests terminate test-owned workers after claim, after evaluation and after commit. Tests separately cover simultaneous claims, lease expiry, retry delays, terminal failure reasons, and owner activation concurrent with ingestion.
- The Alert transaction regression injects a Detection persistence failure and a completion failure after Alert materialization. Both roll back, and retry under the valid lease produces one Detection and one Alert. Chromium exercises a separate Alert-insert failure.
- The performance matrix exercises 100 identical replay attempts and one conflict, with stable Event, job, Detection and Alert counts and preserved Alert lifecycle status.
- Secure WebSocket and Chromium checks cover post-commit scope, failed delivery, reconnect, reconciliation, and bounded refresh. Notifications are refresh hints. The database is the durable source of findings.
- Native smoke runs the controlled process, file, loopback network and 4688 fixtures. Separate authorization is required for temporary Process Creation Success auditing. Verify the original effective setting immediately after the fixture.

Power-loss durability, sustained production capacity, and fairness between owners remain outside these measured fixture results.
## Observed recovery

The protected-spool crash run retained all 24 Events, occupying 14,736 protected bytes, and acknowledged all 24 after restart with zero pending records. The separate PostgreSQL restart retained 16 more protected Events with two failed batches and zero premature acknowledgments. The measured stop-to-restart interval, including controlled outage work, was 33.71 seconds. Agent delivery was reconciled 72 ms after the successful restart call in this run.

The interrupted Detection job completed on attempt two after one expiration and retry. Its original lease returned STALE. The measured post-restart Detection drain took 237 ms, ending with zero pending, processing, retry or terminal jobs. Forty primary-owner Events and one secondary-owner Event produced 41 completed jobs, 21 Detections and 20 Alerts. The secondary owner had zero Alerts by policy.

The native Windows smoke passed with process, file, loopback network and actual Security 4688 v2 evidence. Two Windows audit Events produced four v2 Detections. Chromium displayed evidence and navigated to source Events in all four families. The detection-only native policy produced zero Alerts, and the separate Alert-enabled Chromium and performance fixtures covered Alert materialization. Effective Process Creation auditing was No Auditing before the authorized run, Success during it, and verified No Auditing after restoration.
A repeat on the final harness retained the same 16 Events with one failed batch and zero premature acknowledgments. The controlled database stop-to-restart interval measured 33.91 seconds. Delivery reconciliation followed 60 ms after the restart call and the Detection drain completed in 330 ms. The interrupted job again completed on attempt two, its stale completion was rejected, and all Event, job, Detection and Alert totals matched the first run.
The 15-window soak reconciled all 4,560 persisted Events into 4,560 completed jobs, 2,265 Detections and 2,250 Alerts. There were zero pending jobs, retries or terminal outcomes. The bounded HTTP replay run preserved original Alert status and all row counts. The live Chromium probe observed three authorized Alerts with one list refresh after post-commit delivery.
