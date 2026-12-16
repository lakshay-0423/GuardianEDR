import { useCallback, useEffect, useMemo, useState } from 'react';

import { apiRequest } from '../api/client';
import useAuth from '../auth/useAuth';
import DashboardLayout from '../components/DashboardLayout';
import LoadingState from '../components/LoadingState';
import FileEventCells from '../components/FileEventCells';
import NetworkEventCells from '../components/NetworkEventCells';
import SecurityEventCells from '../components/SecurityEventCells';
import { observationLabels } from '../components/eventPresentation';
import useDashboardSocket from '../websocket/useDashboardSocket';

const processTypeLabels = {
  PROCESS_STARTED: 'Process started',
  PROCESS_TERMINATED: 'Process terminated',
};
const fileTypeLabels = {
  FILE_CREATED: 'Created', FILE_MODIFIED: 'Modified', FILE_DELETED: 'Deleted', FILE_RENAMED: 'Renamed',
};
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const securityTypeLabels = { SECURITY_EVENT_OBSERVED: 'Process creation audit' };

const formatTimestamp = (timestamp) => !timestamp || !Number.isFinite(Date.parse(timestamp)) ? 'Unavailable' : new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'medium',
}).format(new Date(timestamp));

const formatParentProcess = (process) => {
  if (!process?.parentName && !process?.parentId) {
    return 'Unavailable';
  }

  return process.parentId ? `${process.parentName ?? 'Unknown'} (${process.parentId})` : process.parentName;
};

const EventLogsPage = ({ category = 'PROCESS' }) => {
  const fileView = category === 'FILE';
  const networkView = category === 'NETWORK';
  const securityView = category === 'WINDOWS_SECURITY';
  const title = securityView ? 'Security events' : networkView ? 'Network events' : fileView ? 'File events' : 'Event logs';
  const timedView = fileView || networkView || securityView;
  const eventTypeLabels = securityView ? securityTypeLabels : fileView ? fileTypeLabels : processTypeLabels;
  const { logout, user } = useAuth();
  const [endpoints, setEndpoints] = useState([]);
  const [endpointId, setEndpointId] = useState('');
  const [eventType, setEventType] = useState('');
  const [protocol, setProtocol] = useState('');
  const [eventVersion, setEventVersion] = useState('');
  const [events, setEvents] = useState([]);
  const [pagination, setPagination] = useState(null);
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [page, setPage] = useState(1);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [refresh, setRefresh] = useState(0);
  const start = from ? new Date(from) : null;
  const end = to ? new Date(to) : null;
  const invalidRange = (start && !Number.isFinite(+start)) || (end && !Number.isFinite(+end)) || (start && end && start >= end);
  const fromUtc = !invalidRange && start ? start.toISOString() : '';
  const toUtc = !invalidRange && end ? end.toISOString() : '';

  const eventLogPath = useMemo(() => {
    const query = new URLSearchParams({ category, limit: '25', page: String(page) });

    if (endpointId) {
      query.set('endpointId', endpointId);
    }

    if (eventType) {
      query.set(networkView ? 'observationKind' : 'eventType', eventType);
    }
    if (networkView && protocol) query.set('protocol', protocol);
    if (securityView && eventVersion !== '') query.set('eventVersion', eventVersion);

    if (fromUtc) query.set('from', fromUtc);
    if (toUtc) query.set('to', toUtc);
    return `/api/events?${query.toString()}`;
  }, [category, endpointId, eventType, fromUtc, toUtc, page, networkView, protocol, securityView, eventVersion]);

  const loadEvents = useCallback(() => setRefresh((value) => value + 1), []);
  useEffect(() => {
    if (invalidRange) {
      setEvents([]);
      setPagination(null);
      setError('Enter a valid time range with an end after the start.');
      setIsLoading(false);
      return;
    }
    const controller = new AbortController();
    setError('');
    setIsLoading(true);

    apiRequest(eventLogPath, { signal: controller.signal }).then(({ data }) => {
      if (controller.signal.aborted) return;
      const lastPage = Math.max(1, data.pagination.totalPages);
      if (page > lastPage) {
        setPage(lastPage);
        return;
      }
      setEvents(data.events);
      setPagination(data.pagination);
      setIsLoading(false);
    }).catch((requestError) => {
      if (controller.signal.aborted) return;
      setEvents([]);
      setPagination(null);
      setError(requestError.status === 401 ? 'Your session has expired.' : 'Unable to load event logs. Try again.');
      setIsLoading(false);
    });
    return () => controller.abort();
  }, [eventLogPath, invalidRange, page, refresh]);

  useEffect(() => {
    const controller = new AbortController();
    const loadEndpoints = async () => {
      try {
        const response = await apiRequest('/api/endpoints', { signal: controller.signal });
        if (!controller.signal.aborted) setEndpoints(response.data.endpoints);
      } catch {
        if (!controller.signal.aborted) setEndpoints([]);
      }
    };

    loadEndpoints();
    return () => controller.abort();
  }, []);

  const connectionStatus = useDashboardSocket();

  const handleEndpointFilter = (event) => {
    setEndpointId(event.target.value);
    setPage(1);
  };

  const handleEventTypeFilter = (event) => {
    setEventType(event.target.value);
    setPage(1);
  };

  const handleLogout = async () => {
    setIsSigningOut(true);
    await logout();
  };

  const totalPages = pagination?.totalPages ?? 0;

  return (
    <>
      <DashboardLayout
        connectionStatus={connectionStatus}
        title={title}
        user={user}
        onLogout={handleLogout}
      >
        <section className="event-log-panel" aria-labelledby="event-log-title">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Telemetry</p>
              <h2 id="event-log-title">{securityView ? 'Windows Security observations' : networkView ? 'Endpoint network observations' : fileView ? 'Endpoint file events' : 'Endpoint event logs'}</h2>
            </div>
            <span>{pagination?.total ?? 0} events</span>
          </div>
          {securityView && <p>Coverage is limited to new Windows event 4688 records. Collection requires Process Creation Success auditing and Security log read access.</p>}

          <div className="event-log-filters">
            <label>
              Endpoint
              <select value={endpointId} onChange={handleEndpointFilter}>
                <option value="">All endpoints</option>
                {endpoints.map((endpoint) => (
                  <option key={endpoint.id} value={endpoint.id}>{endpoint.hostname}</option>
                ))}
              </select>
            </label>
            <label>
              {networkView ? 'Observation type' : 'Event type'}
              <select value={eventType} onChange={handleEventTypeFilter}>
                <option value="">{networkView ? 'All observations' : 'All event types'}</option>
                {Object.entries(networkView ? observationLabels : eventTypeLabels).map(([value, label]) => (
                  <option key={value} value={value}>{securityView ? `4688 · ${label}` : label}</option>
                ))}
              </select>
            </label>
            {networkView && <label>Transport
              <select value={protocol} onChange={(event) => { setProtocol(event.target.value); setPage(1); }}>
                <option value="">All transports</option><option>TCP</option><option>UDP</option>
              </select>
            </label>}
            {securityView && <label>Windows event version
              <select value={eventVersion} onChange={(event) => { setEventVersion(event.target.value); setPage(1); }}>
                <option value="">All versions</option>
                {[0, 1, 2].map((version) => <option key={version} value={version}>{version}</option>)}
              </select>
            </label>}
            {timedView && <>
              <label>From ({zone})<input type="datetime-local" value={from}
                onChange={(event) => { setFrom(event.target.value); setPage(1); }} /></label>
              <label>Before ({zone})<input type="datetime-local" value={to}
                onChange={(event) => { setTo(event.target.value); setPage(1); }} /></label>
              <button className="button button--quiet" type="button" disabled={isLoading || !!invalidRange} onClick={loadEvents}>Refresh</button>
            </>}
            {(networkView || securityView) && <button className="button button--quiet" type="button"
              onClick={() => { setEndpointId(''); setEventType(''); setProtocol(''); setEventVersion(''); setFrom(''); setTo(''); setPage(1); }}>
              Reset filters
            </button>}
          </div>

          {isLoading && <LoadingState label={pagination ? 'Refreshing event logs' : 'Loading event logs'} />}

          {!isLoading && error && (
            <div className="event-log-error" role="alert">
              <p>{error}</p>
              {!invalidRange && <button className="button button--primary" type="button" onClick={loadEvents}>Try again</button>}
            </div>
          )}

          {!isLoading && !error && events.length === 0 && (
            <div className="empty-state">
              <h3>{timedView && !endpointId && !eventType && !protocol && !eventVersion && !from && !to
                ? `No ${securityView ? 'Security' : networkView ? 'network' : 'file'} events received` : 'No matching events'}</h3>
            </div>
          )}

          {!isLoading && !error && events.length > 0 && (
            <>
              <div className="table-wrapper event-log-table-wrapper">
                <table className="event-log-table">
                  <thead>
                    <tr>
                      <th>{timedView ? `Occurred (${zone})` : 'Timestamp'}</th>
                      <th>Endpoint</th>
                      <th>{networkView ? 'Observation' : 'Event type'}</th>
                      {networkView ? <><th>Local endpoint</th><th>Remote endpoint</th><th>TCP state</th><th>Process</th><th>Details</th></>
                        : securityView ? <><th>Windows event</th><th>Process</th><th>Creator</th><th>Details</th></>
                        : fileView ? <><th>File</th><th>Size</th><th>Source</th><th>Details</th></> : <><th>Process</th>
                      <th>Parent process</th>
                      <th>Executable path</th>
                      <th>Username</th></>}
                    </tr>
                  </thead>
                  <tbody>
                    {events.map((event) => (
                      <tr key={event.id}>
                        <td>{formatTimestamp(event.occurredAt ?? event.timestamp)}</td>
                        <td>{event.endpoint.hostname}</td>
                        {!networkView && <td><span className="event-type">{eventTypeLabels[event.eventType] ?? event.eventType}</span></td>}
                        {securityView ? <SecurityEventCells event={event} /> : networkView ? <NetworkEventCells event={event} /> : fileView ? <FileEventCells event={event} /> : <><td>
                          <strong>{event.process?.name ?? 'Unavailable'}</strong>
                          <span>PID {event.process?.id ?? 'Unavailable'}</span>
                        </td>
                        <td>{formatParentProcess(event.process)}</td>
                        <td className="event-log-table__path">{event.process?.executablePath ?? 'Unavailable'}</td>
                        <td>{event.process?.username ?? 'Unavailable'}</td></>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <nav className="pagination" aria-label="Event log pagination">
                <span>Page {pagination.page} of {Math.max(totalPages, 1)}</span>
                <div>
                  <button className="button button--quiet" type="button" disabled={page === 1} onClick={() => setPage((current) => current - 1)}>Previous</button>
                  <button className="button button--quiet" type="button" disabled={page >= totalPages} onClick={() => setPage((current) => current + 1)}>Next</button>
                </div>
              </nav>
            </>
          )}
        </section>
      </DashboardLayout>
      {isSigningOut && <LoadingState label="Signing out" fullScreen />}
    </>
  );
};

export default EventLogsPage;
