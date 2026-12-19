import { useCallback, useEffect, useRef, useState } from 'react';
import { apiRequest } from '../api/client';
import useAuth from '../auth/useAuth';
import DashboardLayout from '../components/DashboardLayout';
import LoadingState from '../components/LoadingState';
import { createRefreshQueue } from '../websocket/dashboardSocket';
import useDashboardSocket from '../websocket/useDashboardSocket';

const AlertDetails = ({ id }) => {
  const [alert, setAlert] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    apiRequest(`/api/alerts/${id}`, { signal: controller.signal }).then(({ data }) => {
      if (!controller.signal.aborted) setAlert(data);
    }).catch(() => {
      if (!controller.signal.aborted) setError('Unable to load alert details.');
    });
    return () => controller.abort();
  }, [id]);

  if (error) return <p role="alert">{error}</p>;
  if (!alert) return <LoadingState label="Loading alert details" />;
  const version = alert.detection?.policyRule.ruleVersion;
  const explanation = alert.detection?.evidence.explanation;
  return (
    <section aria-label="Alert details">
      <h3>{alert.title}</h3>
      {alert.description && <p>{alert.description}</p>}
      {version && <p>{version.rule.key} v{version.version}</p>}
      {alert.detection && <p>Evidence confidence {alert.detection.confidence}</p>}
      {explanation && (
        <dl>
          <dt>Observation</dt><dd>{explanation.summary}</dd>
          {explanation.severityRationale && <><dt>Severity rationale</dt><dd>{explanation.severityRationale}</dd></>}
          {explanation.confidenceRationale && <><dt>Confidence rationale</dt><dd>{explanation.confidenceRationale}</dd></>}
          <dt>Limitations</dt><dd>{explanation.limitations}</dd>
          {explanation.guidance && <><dt>Investigation guidance</dt><dd>{explanation.guidance}</dd></>}
        </dl>
      )}
      {alert.detection?.evidence.truncated && <p>Some evidence values were omitted to fit the evidence limit.</p>}
      {alert.sourceEvent && <p>Source event {alert.sourceEvent.id}</p>}
      {alert.detection?.evidence.conditions?.map(({ conditionId, field, observed, outcome }) => (
        <p key={conditionId}>{field} {observed === undefined ? outcome : String(observed)}</p>
      ))}
    </section>
  );
};

const AlertsPage = () => {
  const { user, logout } = useAuth();
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const refresh = useRef(null);
  const reconcile = useCallback(() => refresh.current?.request(), []);
  const onEvent = useCallback((event) => {
    if (event.type === 'alert.created') reconcile();
  }, [reconcile]);
  const connectionStatus = useDashboardSocket(onEvent, reconcile);

  useEffect(() => {
    const controller = new AbortController();
    const queue = createRefreshQueue(async () => {
      try {
        const { data } = await apiRequest(`/api/alerts?page=${page}`, { signal: controller.signal });
        if (!controller.signal.aborted) {
          setResult(data);
          setError('');
        }
      } catch {
        if (!controller.signal.aborted) setError('Unable to load alerts.');
      }
    });
    refresh.current = queue;
    queue.request(true);
    return () => {
      queue.stop();
      controller.abort();
    };
  }, [page]);

  const changePage = (next) => {
    setSelected(null);
    setResult(null);
    setError('');
    setPage(next);
  };

  return (
    <DashboardLayout title="Alerts" user={user} onLogout={logout} connectionStatus={connectionStatus}>
      <section className="endpoint-panel" aria-label="Alert list">
        <div className="section-heading">
          <h2>Alert list</h2>
          <button type="button" className="button" onClick={reconcile}>Refresh</button>
        </div>
        {error && <p role="alert">{error}</p>}
        {!result && !error && <LoadingState label="Loading alerts" />}
        {result?.alerts.length === 0 && <p>No alerts found.</p>}
        {result?.alerts.length > 0 && (
          <div className="table-wrapper">
            <table>
              <thead><tr><th>Title</th><th>Endpoint</th><th>Severity</th><th>Status</th></tr></thead>
              <tbody>{result.alerts.map((alert) => (
                <tr key={alert.id}>
                  <td><button type="button" className="button" onClick={() => setSelected(alert.id)}>{alert.title}</button></td>
                  <td>{alert.endpoint.hostname}</td><td>{alert.severity}</td><td>{alert.status}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {result?.pagination.totalPages > 1 && (
          <nav aria-label="Alert pages">
            <button type="button" disabled={page === 1} onClick={() => changePage(page - 1)}>Previous</button>
            <span>Page {page} of {result.pagination.totalPages}</span>
            <button type="button" disabled={page >= result.pagination.totalPages} onClick={() => changePage(page + 1)}>Next</button>
          </nav>
        )}
        {selected && <AlertDetails id={selected} key={selected} />}
      </section>
    </DashboardLayout>
  );
};

export default AlertsPage;
