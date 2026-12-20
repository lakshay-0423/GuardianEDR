import { useEffect, useState } from 'react';
import { apiRequest } from '../api/client';
import { utc } from './eventPresentation';

const AlertActivity = ({ alertId, revision }) => {
  const [cursors, setCursors] = useState([null]);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState(null);
  const before = cursors.at(-1);
  useEffect(() => {
    const controller = new AbortController();
    const suffix = before === null ? '' : '?before=' + before;
    apiRequest('/api/alerts/' + encodeURIComponent(alertId) + '/activity' + suffix, { signal: controller.signal })
      .then(({ data }) => { if (!controller.signal.aborted) setResult({ before, retry, data }); })
      .catch(() => { if (!controller.signal.aborted) setResult({ before, retry, error: true }); });
    return () => controller.abort();
  }, [alertId, before, revision, retry]);
  const page = result?.before === before && result.retry === retry ? result : null;

  return <section aria-label="Alert activity">
    <h3>Activity</h3>
    {!page && <p role="status">Loading Alert activity</p>}
    {page?.error && <><p role="alert">Unable to load Alert activity.</p>
      <button type="button" onClick={() => setRetry(retry + 1)}>Retry</button></>}
    {page?.data && <>
      {!page.data.creationRecorded && <p>Creation activity is unavailable. Historical coverage may be incomplete.</p>}
      {page.data.entries.length === 0 ? <p>No recorded activity.</p> : <ol>
        {page.data.entries.map((entry) => <li key={entry.id} style={{ overflowWrap: 'anywhere' }}>
          <strong>{{ ALERT_CREATED: 'Alert created', STATUS_CHANGED: 'Status changed',
            NOTE_ADDED: 'Note added', DISPOSITION_CHANGED: 'Disposition changed' }[entry.type]}</strong>
          <div>{utc(entry.changedAt)} · {entry.actorType === 'SYSTEM' ? 'System' : 'Owner ' + entry.actorId}</div>
          {entry.status && <div>{entry.previousStatus ? entry.previousStatus + ' → ' : ''}{entry.status}</div>}
          {entry.disposition && <div>{entry.previousDisposition} → {entry.disposition}</div>}
          {entry.noteId && <div>Note ID {entry.noteId}</div>}
          {entry.reason && <div>{entry.reason}</div>}
        </li>)}
      </ol>}
      <p>{page.data.total} recorded activities</p>
    </>}
    <button type="button" disabled={cursors.length === 1}
      onClick={() => setCursors((pages) => pages.slice(0, -1))}>Newer activity</button>
    <button type="button" disabled={page?.data?.nextBefore == null}
      onClick={() => setCursors((pages) => [...pages, page.data.nextBefore])}>Older activity</button>
  </section>;
};

export default AlertActivity;
