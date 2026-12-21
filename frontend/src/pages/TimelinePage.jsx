import { useEffect, useRef, useState } from 'react';
import { apiRequest } from '../api/client';
import useAuth from '../auth/useAuth';
import DashboardLayout from '../components/DashboardLayout';
import LoadingState from '../components/LoadingState';
import { utc } from '../components/eventPresentation';
import useDashboardSocket from '../websocket/useDashboardSocket';

const labels = {
  EVENT: 'Event', DETECTION: 'Detection', ALERT: 'Alert', CORRELATION_FINDING: 'Correlation finding',
  CASE_ACTIVITY: 'Case activity', EVENT_OCCURRENCE: 'Event occurrence', DETECTION_EVALUATION: 'Detection evaluation',
  ALERT_CREATION: 'Alert creation', CORRELATION_EVALUATION: 'Correlation evaluation', ANALYST_ACTIVITY: 'Analyst activity',
  CREATED: 'Case created', STATUS_CHANGED: 'Case status changed', FINDING_LINKED: 'Finding linked', FINDING_UNLINKED: 'Finding unlinked',
  NOTE_ADDED: 'Case note added',
  PROCESS_STARTED: 'Process started', PROCESS_TERMINATED: 'Process terminated', FILE_CREATED: 'File created',
  FILE_MODIFIED: 'File modified', FILE_DELETED: 'File deleted', FILE_RENAMED: 'File renamed',
  NETWORK_CONNECTION_OBSERVED: 'Network activity observed', SECURITY_EVENT_OBSERVED: 'Process creation audit observed',
};
const categories = { PROCESS: 'Process', FILE: 'File', NETWORK: 'Network', WINDOWS_SECURITY: 'Windows Security' };
const labelFor = (key) => Object.hasOwn(labels, key) ? labels[key] : key;
const categoryFor = (key) => Object.hasOwn(categories, key) ? categories[key] : 'Unavailable';
const links = { EVENT: '/investigation/events', ALERT: '/alerts', DETECTION: '/detections', CORRELATION_FINDING: '/correlation-findings' };
const nearby = new Set(['telemetry.changed', 'detection.changed', 'alert.created']);
const sourceHref = ({ type, id }) => links[type] && `${links[type]}/${encodeURIComponent(id)}`;

const EntryReference = ({ entry, related }) => {
  const label = related ? `${labels[entry.type]} ${entry.id}` : `Open ${labels[entry.type]}`;
  const href = sourceHref(entry);
  return href ? <a href={href}>{label}</a> : <span>{labels[entry.type]} {entry.id}</span>;
};

export const TimelineEntries = ({ entries }) => <ol className="timeline-entries">
  {entries.map((entry) => {
    const p = entry.provenance;
    return <li key={entry.id} className="timeline-entry">
      <h3>{entry.type === 'ALERT' ? entry.summary : labelFor(entry.summary)}</h3>
      <p><time dateTime={entry.timestamp}>{utc(entry.timestamp)}</time> · {labels[entry.timestampType]} · {labels[entry.type]}
        {entry.category && <> · {categoryFor(entry.category)}</>}</p>
      {entry.lateArrival && <p>Late arrival based on the reported occurrence time.</p>}
      {entry.type === 'EVENT' && <dl>
        <dt>Agent observation</dt><dd>{utc(p.observedAt)}</dd>
        <dt>Backend ingestion</dt><dd>{utc(p.ingestedAt)}</dd>
        <dt>Source</dt><dd>{p.source ?? 'Unavailable'}</dd>
      </dl>}
      {p.ruleVersionId && <p>Rule version {p.ruleVersionId}</p>}
      {p.legacy && <p>Detection provenance unavailable for this Alert.</p>}
      {entry.type === 'CORRELATION_FINDING' && <>
        <p>Possible relationship · {p.relationship}</p>
        <p>Source categories {p.sourceCategories.map(categoryFor).join(' / ')}</p>
      </>}
      {entry.type === 'CASE_ACTIVITY' && <p>Revision {p.revision} · Actor {p.actorId}
        {p.previousStatus && <> · {p.previousStatus} → {p.status}</>}</p>}
      <EntryReference entry={entry.source} />
      {entry.related.length > 0 && <details>
        <summary>Related records ({entry.related.length})</summary>
        <ul>{entry.related.map((item) => <li key={item.type + ':' + item.id}><EntryReference entry={item} related /></li>)}</ul>
      </details>}
    </li>;
  })}
</ol>;

const TimelineFilters = ({ scope, onApply }) => <form className="investigation-filters" onSubmit={(event) => {
  event.preventDefault();
  const fields = new FormData(event.currentTarget);
  const filters = new URLSearchParams();
  for (const [key, value] of fields) {
    if (value) filters.set(key, key === 'from' || key === 'to' ? new Date(value).toISOString() : value);
  }
  onApply(filters.toString());
}}>
  <label>Entry type<select name="type"><option value="">All types</option>
    {(scope === 'case' ? [...Object.keys(links), 'CASE_ACTIVITY'] : ['EVENT', 'DETECTION', 'ALERT'])
      .map((type) => <option key={type} value={type}>{labels[type]}</option>)}
  </select></label>
  <label>Source category<select name="category"><option value="">All categories</option>
    {Object.entries(categories).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
  </select></label>
  <label>Start (local time)<input type="datetime-local" name="from" /></label>
  <label>End (local time)<input type="datetime-local" name="to" /></label>
  <button type="submit">Apply filters</button>
  <button type="reset" onClick={() => onApply('')}>Clear filters</button>
</form>;

const TimelinePage = ({ scope, id }) => {
  const { user, logout } = useAuth();
  const [request, setRequest] = useState({ filters: '', cursors: [null] });
  const [result, setResult] = useState(null);
  const [updated, setUpdated] = useState(false);
  const endpoint = useRef(scope === 'endpoint' ? id : null);
  const connected = useRef(false);
  const connectionStatus = useDashboardSocket((hint) => {
    if (hint.endpointId === endpoint.current && (scope === 'case' ? hint.type === 'case.changed' : nearby.has(hint.type))) setUpdated(true);
  }, () => {
    if (connected.current) setUpdated(true);
    connected.current = true;
  });
  useEffect(() => {
    const abort = new AbortController();
    const query = new URLSearchParams(request.filters);
    const cursor = request.cursors.at(-1);
    if (cursor) query.set('cursor', cursor);
    const resource = scope === 'case' ? 'cases' : 'endpoints';
    apiRequest(`/api/${resource}/${encodeURIComponent(id)}/timeline?${query}`, { signal: abort.signal })
      .then(({ data }) => {
        if (abort.signal.aborted) return;
        endpoint.current = data.endpointId;
        setResult({ data, request });
      })
      .catch((error) => {
        if (!abort.signal.aborted) setResult({ error: error.message || 'Timeline could not be loaded.', request });
      });
    return () => abort.abort();
  }, [scope, id, request]);
  const refresh = (filters = request.filters) => {
    setUpdated(false);
    setRequest({ filters, cursors: [null] });
  };
  const current = result?.request === request;
  const data = result?.data;
  return <DashboardLayout connectionStatus={connectionStatus} onLogout={logout}
    title={scope === 'case' ? 'Case timeline' : 'Endpoint timeline'} user={user}>
    <section className="endpoint-panel investigation-details timeline-panel" aria-label="Investigation timeline" aria-busy={!current}>
      <h2>{data?.title ?? 'Activity timeline'}</h2>
      {scope === 'case' && <a href="/cases">All cases</a>}
      {data && <a href={`/investigation/endpoints/${encodeURIComponent(data.endpointId)}`}>Endpoint details</a>}
      <p>Times are shown in UTC. Display order does not establish causality.</p>
      <TimelineFilters scope={scope} onApply={refresh} />
      <div className="timeline-actions">
        <button type="button" onClick={() => refresh()}>Refresh timeline</button>
        <span role="status">{updated ? 'New timeline activity may be available.' : ''}</span>
      </div>
      {!current && <LoadingState label="Loading timeline" />}
      {current && result.error && <p role="alert">{result.error}</p>}
      {data && (!current || !result.error) && <>
        <p>{utc(data.range.from)} to {utc(data.range.to)} (end exclusive)</p>
        {data.entries.length === 0 ? <p>No timeline entries in this range.</p> : <TimelineEntries entries={data.entries} />}
        <nav aria-label="Timeline pagination" className="timeline-actions">
          <button type="button" disabled={!current || request.cursors.length <= 1}
            onClick={() => setRequest({ ...request, cursors: request.cursors.slice(0, -1) })}>Previous page</button>
          <span>Page {request.cursors.length}</span>
          <button type="button" disabled={!current || !data.nextCursor}
            onClick={() => setRequest({ ...request,
              cursors: [...request.cursors.slice(0, -1), data.cursor, data.nextCursor] })}>Next page</button>
        </nav>
      </>}
    </section>
  </DashboardLayout>;
};

export default TimelinePage;
