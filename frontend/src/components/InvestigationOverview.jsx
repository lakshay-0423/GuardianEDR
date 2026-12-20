import { useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../api/client';
import { createRefreshQueue } from '../websocket/dashboardSocket';
import LoadingState from './LoadingState';

const policyState = (policy) => {
  if (policy.scope === 'NONE') return 'Detection policy is not configured.';
  if (!policy.enabled) return 'The effective detection policy is disabled.';
  if (!policy.enabledRules) return 'The effective policy has no enabled rules.';
  return `Active ${policy.scope.toLowerCase()} policy, revision ${policy.revision}.`;
};

const InvestigationOverview = ({ revision }) => {
  const [days, setDays] = useState('7');
  const [result, setResult] = useState(null);
  const [error, setError] = useState(false);
  const load = useCallback(async (signal) => {
    try {
      const { data } = await apiRequest(`/api/detections/overview?days=${days}`, { signal });
      if (!signal.aborted) { setResult(data); setError(false); }
    } catch {
      if (!signal.aborted) setError(true);
    }
  }, [days]);
  useEffect(() => {
    const controller = new AbortController();
    const queue = createRefreshQueue(() => load(controller.signal));
    queue.request();
    return () => { queue.stop(); controller.abort(); };
  }, [load, revision]);
  return <section className="endpoint-panel" aria-label="Investigation overview">
    <div className="section-heading"><h2>Investigation</h2>
      <label>Period <select value={days} onChange={(event) => { setResult(null); setDays(event.target.value); }}>
        <option value="1">Last day</option><option value="7">Last 7 days</option>
        <option value="30">Last 30 days</option><option value="90">Last 90 days</option>
      </select></label>
    </div>
    <div className="investigation-links"><a href="/detections">Browse Detections</a><a href="/alerts">Browse Alerts</a></div>
    {error && <p role="alert">Unable to load investigation totals.</p>}
    {!result && !error && <LoadingState label="Loading investigation totals" />}
    {result && <>
      <div className="investigation-counts">
        <div><strong>{result.detections}</strong> Detections in period</div>
        <div><strong>{result.alerts}</strong> Alerts created in period</div>
        <div><strong>{result.openAlerts}</strong> Open Alerts overall</div>
        <div><strong>{result.policy.enabledRules ?? 0}</strong> Enabled rules</div>
      </div>
      <p>{policyState(result.policy)} {result.policy.scheduling === 'DISABLED' ? 'Scheduling is disabled.' : 'Scheduling is enabled.'}
        {' '}{result.policy.worker === 'DISABLED' ? 'Worker is disabled.' : 'Worker runtime health is unknown.'}</p>
      {result.detections === 0 && <p>No matching Detections in this period. Absence of findings does not establish absence of malicious activity.</p>}
      {result.detectionCategories.length > 0 && <p>Detections by category — {result.detectionCategories.map(({ category, count }) => `${category} ${count}`).join(', ')}</p>}
      {result.alertSeverities.length > 0 && <p>Alerts by severity — {result.alertSeverities.map(({ severity, count }) => `${severity} ${count}`).join(', ')}</p>}
    </>}
  </section>;
};
export default InvestigationOverview;
