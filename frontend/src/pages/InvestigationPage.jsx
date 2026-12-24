import { useCallback, useEffect, useRef, useState } from 'react';
import AlertLifecycle from '../components/AlertLifecycle';
import AlertActivity from '../components/AlertActivity';
import AlertTriage from '../components/AlertTriage';
import { CreateCaseForm } from '../components/CaseControls';
import { apiRequest } from '../api/client';
import useAuth from '../auth/useAuth';
import DashboardLayout from '../components/DashboardLayout';
import LoadingState from '../components/LoadingState';
import { coverage } from '../components/investigationCoverage';
import InvestigationEvidence, { Facts, Timeline } from '../components/InvestigationEvidence';
import { utc } from '../components/eventPresentation';
import { createRefreshQueue } from '../websocket/dashboardSocket';
import useDashboardSocket from '../websocket/useDashboardSocket';

const severity = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const confidence = ['LOW', 'MEDIUM', 'HIGH'];
const categories = Object.keys(coverage);
const eventTypes = ['PROCESS_STARTED', 'PROCESS_TERMINATED', 'FILE_CREATED', 'FILE_MODIFIED', 'FILE_DELETED',
  'FILE_RENAMED', 'NETWORK_CONNECTION_OBSERVED', 'SECURITY_EVENT_OBSERVED'];
const listFilters = [
  ['endpointId', 'Endpoint ID'], ['category', 'Category', categories], ['severity', 'Severity', severity],
  ['confidence', 'Confidence', confidence], ['ruleId', 'Rule ID'],
  ['from', 'Period start', 'datetime-local'], ['to', 'Period end', 'datetime-local'],
];
const detectionFilters = [
  ['eventType', 'Event type', eventTypes], ['ruleVersionId', 'Rule version ID'],
  ['alerted', 'Has Alert', ['true', 'false']], ['occurredFrom', 'Occurrence start', 'datetime-local'],
  ['occurredTo', 'Occurrence end', 'datetime-local'],
];
const alertFilters = [['status', 'Status', ['OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'DISMISSED']]];
const displayFilters = (fields, defaults = {}) => fields.map(([name, label, options]) => (
  <label key={name}>{label}
    {Array.isArray(options) ? <select name={name} defaultValue={defaults[name] ?? ''}><option value="">Any</option>
      {options.map((option) => <option key={option}>{option}</option>)}</select>
      : <input name={name} type={options ?? 'text'} maxLength={36}
        {...(options === 'number' && { min: 1, max: 100 })} defaultValue={defaults[name] ?? ''} />}
  </label>
));

const Resource = ({ resource, id, refreshVersion, children }) => {
  const [result, setResult] = useState(null);
  const active = useRef(null);
  const refresh = useCallback(async () => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    try {
      const { data } = await apiRequest(`/api/${resource}/${encodeURIComponent(id)}`, { signal: controller.signal });
      if (!controller.signal.aborted) setResult((current) =>
        (current?.data?.statusRevision ?? 0) > (data.statusRevision ?? 0) ? current : { data });
    } catch {
      if (!controller.signal.aborted) setResult({ error: 'This record could not be opened.' });
    }
  }, [resource, id]);
  useEffect(() => {
    void refresh();
    return () => active.current?.abort();
  }, [refresh, refreshVersion]);
  const patch = (data) => setResult((current) => current?.data && current.data.statusRevision <= data.statusRevision
    ? { data: { ...current.data, ...data } } : current);
  if (!result) return <LoadingState label="Loading details" />;
  if (result.error) return <p role="alert">{result.error}</p>;
  return children(result.data, { patch, refresh });
};

const FindingDetails = ({ kind, id, refreshVersion, onUpdated }) => {
  const isAlert = kind === 'alerts';
  const [triageVersion, setTriageVersion] = useState(0);
  const version = (refreshVersion ?? 0) + triageVersion;
  return <Resource resource={kind} id={id} refreshVersion={refreshVersion}>{(row, { patch, refresh }) => {
    const detection = isAlert ? row.detection : row;
    const event = isAlert ? row.sourceEvent : row.event;
    const endpoint = isAlert ? row.endpoint : event.endpoint;
    return <section aria-label={isAlert ? 'Alert details' : 'Detection details'} className="endpoint-panel investigation-details">
      <h2>{isAlert ? row.title : detection.policyRule.ruleVersion.title}</h2>
      {isAlert && <>
        <p>{row.description}</p>
        <Facts values={ [['Alert ID', row.id], ['Severity', row.severity]] } />
        <AlertLifecycle alert={row} patch={patch} refresh={refresh} onUpdated={onUpdated} />
        <AlertTriage key={row.id + ':triage'} alert={row} refreshVersion={version} onChanged={async () => {
          await refresh();
          setTriageVersion((previous) => previous + 1);
        }} />
        <AlertActivity key={row.id + ':activity'} alertId={row.id} revision={row.statusRevision + version} />
      </>}
      <Facts values={ [['Category', event?.category], ['Event type', event?.eventType], ['Source', event?.source]] } />
      <Timeline event={event} detection={detection} alert={isAlert ? row : null} />
      <div className="investigation-links">
        {event && <a href={`/investigation/events/${event.id}`}>Open source Event</a>}
        <a href={`/investigation/endpoints/${endpoint.id}`}>Open endpoint {endpoint.hostname}</a>
        {isAlert && detection && <a href={`/detections/${detection.id}`}>Open Detection</a>}
        {!isAlert && row.alertId && <a href={`/alerts/${row.alertId}`}>Open associated Alert</a>}
      </div>
      <CreateCaseForm endpointId={endpoint.id} finding={{ kind: isAlert ? 'ALERT' : 'DETECTION', findingId: row.id }} />
      {detection ? <InvestigationEvidence detection={detection} /> : <p>No Detection provenance is recorded for this historical Alert.</p>}
      {!isAlert && !row.alertId && <p>This Detection has no associated Alert.</p>}
      {coverage[event?.category] && <><h3>General coverage limitations</h3><p>{coverage[event.category]}</p></>}
    </section>;
  }}</Resource>;
};

import ResponseReview from './ResponseReview';

const Context = ({ kind, id }) => <Resource resource={kind} id={id}>{(data) => kind === 'events'
  ? <section aria-label="Source Event" className="endpoint-panel investigation-details">
    <h2>{data.eventType}</h2>
    <Facts values={[
      ['Event ID', data.id], ['Producer Event ID', data.producerEventId], ['Endpoint ID', data.endpointId],
      ['Category', data.category], ['Source', data.source], ['Schema version', data.schemaVersion],
    ]} />
    <Timeline event={data} showAgentObservation />
    <h3>Normalized observation</h3>
    <Facts values={Object.entries(data.payload ?? data.process ?? {})} />
    <p>{coverage[data.category]}</p>
    <a href={`/investigation/endpoints/${data.endpointId}`}>Open endpoint {data.endpoint.hostname}</a>
  </section>
  : <section aria-label="Endpoint context" className="endpoint-panel investigation-details">
    <h2>{data.endpoint.hostname}</h2>
    <Facts values={[
      ['Endpoint ID', data.endpoint.id], ['Connectivity', data.endpoint.connectivity],
      ['Last heartbeat (UTC)', utc(data.endpoint.lastSeenAt)],
      ['Platform', data.endpoint.osName],
    ]} />
    <p>Collector health is unavailable. Connectivity reflects heartbeat activity.</p>
    <a href={`/investigation/endpoints/${data.endpoint.id}/timeline`}>Open endpoint timeline</a>
    <ResponseReview key={data.endpoint.id} endpoint={data.endpoint} />
  </section>
}</Resource>;

const FindingList = ({ kind }) => {
  const { user, logout } = useAuth();
  const isAlert = kind === 'alerts';
  const [filters, setFilters] = useState('');
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const [detailVersion, setDetailVersion] = useState(0);
  const form = useRef(null);
  const refresh = useRef(null);
  const reconcile = useCallback(() => refresh.current?.request(), []);
  const onEvent = useCallback((event) => {
    if (event.type === 'alert.created' || event.type === 'alert.status_changed' || (isAlert && event.type === 'alert.triage_changed')
      || (!isAlert && event.type === 'detection.changed')) reconcile();
  }, [isAlert, reconcile]);
  const connectionStatus = useDashboardSocket(onEvent, reconcile);

  useEffect(() => {
    const controller = new AbortController();
    const queue = createRefreshQueue(async () => {
      try {
        const { data } = await apiRequest(`/api/${kind}?page=${page}&${filters}`, { signal: controller.signal });
        if (!controller.signal.aborted) { setResult(data); setError(''); setDetailVersion((version) => version + 1); }
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure.status === 400 ? 'Check the filter values and time ranges.' : 'Unable to load findings.');
      }
    }, 500);
    refresh.current = queue;
    queue.request();
    return () => { queue.stop(); controller.abort(); };
  }, [kind, page, filters]);

  const change = (nextPage, nextFilters = filters) => {
    setSelected(null);
    if (page === nextPage && filters === nextFilters) { reconcile(); return; }
    setResult(null); setError(''); setPage(nextPage); setFilters(nextFilters);
  };
  const apply = (event) => {
    event.preventDefault();
    const query = new URLSearchParams();
    for (const [name, value] of new FormData(event.currentTarget)) {
      if (value.trim()) query.set(name, name === 'from' || name === 'to' || name.startsWith('occurred')
        ? new Date(value).toISOString() : value.trim());
    }
    change(1, query.toString());
  };
  const label = isAlert ? 'Alert' : 'Detection';
  const rows = result?.[kind] ?? [];
  return <DashboardLayout title={isAlert ? 'Alerts' : 'Detections'} user={user} onLogout={logout} connectionStatus={connectionStatus}>
    <section className="endpoint-panel" aria-label={`${label} list`}>
      <div className="section-heading"><h2>{label} list</h2><button className="button" onClick={reconcile}>Refresh</button></div>
      <p>{isAlert ? 'Alerts are investigation records. Some historical Alerts have no linked Detection.'
        : 'Detections are persisted rule matches. A Detection may have no Alert.'}</p>
      <p>Filter times use {Intl.DateTimeFormat().resolvedOptions().timeZone}.</p>
      <form className="investigation-filters" onSubmit={apply} ref={form}>
        {displayFilters([...listFilters, ...(isAlert ? alertFilters : detectionFilters), ['limit', 'Rows per page', 'number']], { limit: '25' })}
        <button className="button" type="submit">Apply filters</button>
        <button className="button" type="button" onClick={() => { form.current.reset(); change(1, ''); }}>Clear filters</button>
      </form>
      {error && <p role="alert">{error}</p>}
      {!result && !error && <LoadingState label="Loading findings" />}
      {result && !rows.length && <p>No {kind} found.</p>}
      {rows.length > 0 && <div className="table-wrapper"><table>
        <thead><tr>{['Title', 'Endpoint', 'Category', 'Severity', 'Confidence', 'Rule version', isAlert ? 'Status' : 'Alert',
          isAlert ? 'Created (UTC)' : 'Evaluated (UTC)', ...(!isAlert ? ['Occurred (UTC)'] : [])].map((heading) => <th key={heading}>{heading}</th>)}</tr></thead>
        <tbody>{rows.map((row) => {
          const detection = isAlert ? row.detection : row;
          const event = isAlert ? row.sourceEvent : row.event;
          const version = detection?.policyRule.ruleVersion;
          return <tr key={row.id}>
            <td><button className="button" onClick={() => setSelected(row.id)}>{isAlert ? row.title : version.title}</button></td>
            <td>{(isAlert ? row.endpoint : event.endpoint).hostname}</td><td>{event?.category ?? 'Unavailable'}</td>
            <td>{row.severity}</td><td>{detection?.confidence ?? 'Unavailable'}</td>
            <td>{version ? `${version.rule.key} v${version.version}` : 'Unavailable'}</td>
            <td>{isAlert ? row.status : row.alertId ? 'Associated' : 'None'}</td>
            <td>{utc(isAlert ? row.createdAt : row.evaluatedAt)}</td>
            {!isAlert && <td>{utc(event.occurredAt)}</td>}
          </tr>;
        })}</tbody>
      </table></div>}
      {result && <nav aria-label={`${label} pages`}>
        <button className="button" disabled={page === 1} onClick={() => change(page - 1)}>Previous</button>
        <span> Page {page} of {Math.max(1, result.pagination.totalPages)} · {result.pagination.total} results </span>
        <button className="button" disabled={page >= Math.min(1000, result.pagination.totalPages)} onClick={() => change(page + 1)}>Next</button>
        {page === 1000 && result.pagination.totalPages > page && <p>Refine filters to reach older results.</p>}
      </nav>}
    </section>
    {selected && <FindingDetails kind={kind} id={selected} refreshVersion={detailVersion} onUpdated={reconcile} key={selected} />}
  </DashboardLayout>;
};

const LinkedFinding = ({ kind, id }) => {
  const [version, setVersion] = useState(0);
  const refresh = useRef(null);
  useEffect(() => {
    const queue = createRefreshQueue(async () => setVersion((previous) => previous + 1), 500);
    refresh.current = queue;
    return () => queue.stop();
  }, []);
  const reconcile = useCallback(() => refresh.current?.request(), []);
  const onEvent = useCallback((event) => {
    if ((event.type === 'alert.status_changed' || event.type === 'alert.triage_changed') && kind === 'alerts') reconcile();
  }, [kind, reconcile]);
  useDashboardSocket(onEvent, reconcile);
  return <FindingDetails kind={kind} id={id} refreshVersion={version} />;
};

const InvestigationPage = ({ kind, id }) => {
  const { user, logout } = useAuth();
  if (!id) return <FindingList kind={kind} />;
  const context = kind === 'events' || kind === 'endpoints';
  return <DashboardLayout title="Investigation" user={user} onLogout={logout}>
    <div className="investigation-links"><a href="/detections">Detections</a><a href="/alerts">Alerts</a></div>
    {context ? <Context kind={kind} id={id} /> : <LinkedFinding kind={kind} id={id} />}
  </DashboardLayout>;
};

export default InvestigationPage;
