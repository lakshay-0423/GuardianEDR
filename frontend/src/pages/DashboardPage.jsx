import { useCallback, useEffect, useRef, useState } from 'react';

import { apiRequest } from '../api/client';
import useAuth from '../auth/useAuth';
import LoadingState from '../components/LoadingState';
import InvestigationOverview from '../components/InvestigationOverview';
import DashboardLayout from '../components/DashboardLayout';
import StatCard from '../components/StatCard';
import useDashboardSocket from '../websocket/useDashboardSocket';
import { createRefreshQueue } from '../websocket/dashboardSocket';

const formatLastSeen = (dateTime) => {
  if (!dateTime) {
    return 'No recent activity';
  }

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(dateTime));
};

const DashboardPage = () => {
  const { logout, user } = useAuth();
  const [summary, setSummary] = useState(null);
  const [endpoints, setEndpoints] = useState([]);
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const refresh = useRef(null);

  const loadDashboard = useCallback(async ({ showLoading = true } = {}) => {
    setError('');

    if (showLoading) {
      setIsLoading(true);
    }

    try {
      const [summaryResponse, endpointsResponse] = await Promise.all([
        apiRequest('/api/dashboard/summary'),
        apiRequest('/api/endpoints'),
      ]);

      setSummary(summaryResponse.data.summary);
      setEndpoints(endpointsResponse.data.endpoints);
    } catch (requestError) {
      setSummary(null);
      setEndpoints([]);
      setError(requestError.message ?? 'Unable to load dashboard data.');
    } finally {
      if (showLoading) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const queue = createRefreshQueue(loadDashboard);
    refresh.current = queue;
    queue.request(true);
    return () => queue.stop();
  }, [loadDashboard]);

  const reconcile = useCallback(() => refresh.current?.request(), []);

  const [investigationRevision, setInvestigationRevision] = useState(0);
  const refreshFindings = useRef(null);
  useEffect(() => {
    const queue = createRefreshQueue(async () => setInvestigationRevision((revision) => revision + 1), 1000);
    refreshFindings.current = queue;
    return () => queue.stop();
  }, []);
  const onNotification = useCallback(({ type }) => {
    if (['case.changed', 'telemetry.changed', 'correlation.changed'].includes(type)) return;
    if (type === 'alert.created' || type === 'alert.status_changed' || type === 'detection.changed') refreshFindings.current?.request();
    if (type !== 'detection.changed') reconcile();
  }, [reconcile]);
  const onReconnect = useCallback(() => { reconcile(); refreshFindings.current?.request(); }, [reconcile]);
  const connectionStatus = useDashboardSocket(onNotification, onReconnect);

  const handleLogout = async () => {
    setIsSigningOut(true);
    await logout();
  };

  return (
    <>
      <DashboardLayout
        connectionStatus={connectionStatus}
        title="Dashboard overview"
        user={user}
        onLogout={handleLogout}
      >

        {isLoading && !summary && <LoadingState label="Loading dashboard data" />}

        {!isLoading && error && !summary && (
          <section className="error-panel" role="alert">
            <div>
              <p className="eyebrow">Data unavailable</p>
              <h2>We could not load your dashboard.</h2>
              <p>{error}</p>
            </div>
            <button className="button button--primary" type="button" onClick={() => refresh.current?.request(true)}>
              Try again
            </button>
          </section>
        )}

        {summary && (
          <>
            {error && <p className="dashboard-update-error" role="alert">{error}</p>}
            <section className="summary-grid" aria-label="Endpoint security summary">
              <StatCard label="Total endpoints" value={summary.totalEndpoints} tone="neutral" />
              <StatCard label="Online endpoints" value={summary.onlineEndpoints} tone="success" />
              <StatCard label="Offline endpoints" value={summary.offlineEndpoints} tone="muted" />
              <StatCard label="Unknown connectivity" value={summary.unknownEndpoints} tone="muted" />
              <StatCard label="Isolation recorded" value={summary.isolatedEndpoints} tone="neutral" />
              <StatCard label="Total alerts" value={summary.totalAlerts} tone="alert" />
            </section>

            <InvestigationOverview revision={investigationRevision} />

            <section className="endpoint-panel" aria-labelledby="endpoint-title">
              <div className="section-heading">
                <div>
                  <p className="eyebrow">Inventory</p>
                  <h2 id="endpoint-title">Endpoints</h2>
                </div>
                <span>{endpoints.length} total</span>
              </div>

              {endpoints.length === 0 ? (
                <div className="empty-state">
                  <h3>No endpoints yet</h3>
                  <p>Enrolled devices will appear here when they begin reporting.</p>
                </div>
              ) : (
                <div className="table-wrapper">
                  <table>
                    <thead>
                      <tr>
                        <th>Endpoint</th>
                        <th>Platform</th>
                        <th>Connectivity</th>
                        <th>Containment record</th>
                        <th>Last seen</th>
                      </tr>
                    </thead>
                    <tbody>
                      {endpoints.map((endpoint) => (
                        <tr key={endpoint.id}>
                          <td>
                            <strong><a href={`/investigation/endpoints/${endpoint.id}/timeline`}>{endpoint.hostname}</a></strong>
                            <span>{endpoint.ipAddress ?? endpoint.agentId}</span>
                          </td>
                          <td>{endpoint.osName ?? 'Unknown'}</td>
                          <td>
                            <span className={`endpoint-status endpoint-status--${endpoint.connectivity.toLowerCase()}`}>
                              {endpoint.connectivity.toLowerCase()}
                            </span>
                          </td>
                          <td>{endpoint.containment === 'ISOLATED' ? 'Isolation recorded' : 'No isolation recorded'}</td>
                          <td>{formatLastSeen(endpoint.lastSeenAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      </DashboardLayout>
      {isSigningOut && <LoadingState label="Signing out" fullScreen />}
    </>
  );
};

export default DashboardPage;
