import { useEffect, useRef, useState } from 'react';
import { apiRequest } from '../api/client';
import useAuth from '../auth/useAuth';
import DashboardLayout from '../components/DashboardLayout';
import useDashboardSocket from '../websocket/useDashboardSocket';

const base = '/api/detection';
const sample = {
  eventId: '9c76d41c-b679-4830-adae-a9c48b5dc24b',
  schemaVersion: 1, category: 'PROCESS', eventType: 'PROCESS_STARTED', source: 'windows.process_snapshot',
  occurredAt: '2025-01-01T00:00:00.000Z',
  payload: { processId: 42, processName: 'fixture.exe', executablePath: null,
    parentProcessId: null, parentProcessName: null, commandLine: null, username: null },
};
const call = async (route, options) => (await apiRequest(base + route, options)).data;
const post = (route, body, signal) => call(route, { method: 'POST', body, signal });

const DetectionRulesPage = () => {
  const { user, logout } = useAuth();
  const connectionStatus = useDashboardSocket();
  const [catalogue, setCatalogue] = useState([]);
  const [rules, setRules] = useState([]);
  const [history, setHistory] = useState([]);
  const [audit, setAudit] = useState([]);
  const [pages, setPages] = useState({});
  const [policy, setPolicy] = useState(null);
  const [membership, setMembership] = useState({});
  const [enabled, setEnabled] = useState(true);
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState('');
  const [simulation, setSimulation] = useState(null);
  const [wire, setWire] = useState(JSON.stringify(sample, null, 2));
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const controller = useRef(null);

  const refresh = async (signal) => {
    const [templates, configs, effective, revisions, changes] = await Promise.all(
      ['/templates', '/rules?limit=100', '/policy', '/history', '/audit'].map((route) => call(route, { signal })),
    );
    if (signal.aborted) return;
    setCatalogue(templates);
    setRules(configs.items);
    setPolicy(effective);
    setEnabled(effective.scope === 'OWNER' ? effective.enabled : true);
    setMembership(Object.fromEntries(effective.members.map((item) => [item.ruleVersionId, item])));
    setHistory(revisions.items);
    setAudit(changes.items);
    setPages({ rules: configs, history: revisions, audit: changes });
  };

  useEffect(() => {
    const loading = new AbortController();
    refresh(loading.signal).catch(() => { if (!loading.signal.aborted) setError('Unable to load detection configuration.'); });
    return () => loading.abort();
  }, []);
  useEffect(() => {
    const active = new AbortController();
    controller.current = active;
    return () => active.abort();
  }, []);

  const perform = async (action) => {
    const { signal } = controller.current;
    setBusy(true);
    setError('');
    setNotice('');
    try { await action(signal); } catch (failure) {
      if (!signal.aborted) setError(failure.message ?? 'Unable to save detection configuration.');
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const template = catalogue.find(({ id }) => id === selected);
  const create = (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    perform(async (signal) => {
      const indicators = {};
      for (const field of template.fields) {
        const name = field.replace(/\?$/, '');
        const value = form.get(name);
        if (value === '' && field.endsWith('?')) continue;
        indicators[name] = name === 'basenames' ? value.split(',').map((name) => name.trim())
          : name.endsWith('Port') ? Number(value) : value;
      }
      await post('/rules', { label: form.get('label'), template: selected, indicators }, signal);
      await refresh(signal);
      if (!signal.aborted) setNotice('Rule configured.');
    });
  };

  const changeMembership = (ruleVersionId, changes) => setMembership((current) => ({
    ...current, [ruleVersionId]: { ruleVersionId, enabled: false, createAlert: false, ...current[ruleVersionId], ...changes },
  }));
  const activate = () => perform(async (signal) => {
    const result = await post('/policy', { expectedRevisionId: policy.id, requestId: crypto.randomUUID(), enabled,
      rules: Object.values(membership) }, signal);
    await refresh(signal);
    if (!signal.aborted && result.active) setNotice(`Policy revision ${result.revision} activated.`);
  });
  const previewRule = (ruleVersionId) => perform(async (signal) => {
    setSimulation(null);
    let event;
    try { event = JSON.parse(wire); } catch { throw new Error('Enter a valid synthetic Event JSON object.'); }
    const result = await post('/preview', { ruleVersionId, event }, signal);
    if (!signal.aborted) setSimulation(result);
  });
  const loadMore = (name, append, limit = 25) => perform(async (signal) => {
    const result = await call(`/${name}?page=${pages[name].page + 1}&limit=${limit}`, { signal });
    if (signal.aborted) return;
    append((items) => [...new Map([...items, ...result.items].map((item) => [item.id, item])).values()]);
    setPages((current) => ({ ...current, [name]: result }));
  });

  return (
    <DashboardLayout title="Detection Rules" user={user} onLogout={logout} connectionStatus={connectionStatus}>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <section className="endpoint-panel" aria-label="Effective detection policy">
        <h2>Effective policy</h2>
        {policy ? <p>{policy.scope === 'NONE' ? 'No configured policy' : policy.scope === 'GLOBAL'
          ? 'Trusted global policy' : `Owner revision ${policy.revision}`}
          {policy.enabled === false ? ' · Detection disabled by policy' : policy.enabledRules === 0 ? ' · No enabled rules' : ''}
          {' · Scheduling '}{policy.scheduling.toLowerCase()}
          {' · Worker '}{policy.worker === 'DISABLED' ? 'disabled' : 'configured, health unknown'}
          {policy.alertRules === 0 ? ' · Alert generation disabled' : ''}</p> : <p>Loading policy…</p>}
        <label><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} /> Enable future detection</label>
        <button type="button" className="button button--primary" disabled={busy || !policy} onClick={activate}>Activate policy</button>
        <button type="button" className="button" disabled={busy} onClick={() => perform(refresh)}>Reload configuration</button>
      </section>
      <section className="endpoint-panel">
        <h2>Configure a rule</h2>
        <label>Category <select value={filter} onChange={(event) => { setFilter(event.target.value); setSelected(''); }}>
          <option value="">All categories</option>
          {[...new Set(catalogue.map(({ category }) => category))].map((category) => <option key={category}>{category}</option>)}
        </select></label>
        <label>Rule template <select value={selected} onChange={(event) => setSelected(event.target.value)}>
          <option value="">Choose a template</option>
          {catalogue.filter(({ category }) => !filter || category === filter).map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
        </select></label>
        {template && <form onSubmit={create} key={selected}>
          <label>Rule label <input name="label" required maxLength={48} /></label>
          {template.fields.map((field) => {
            const name = field.replace(/\?$/, '');
            return <label key={field}>{name === 'basenames' ? 'Basenames (comma separated)' : name}
              {name === 'protocol' ? <select name={name}><option>TCP</option><option>UDP</option></select>
                : <input name={name} required={!field.endsWith('?')} maxLength={512}
                  type={name.endsWith('Port') ? 'number' : 'text'} />}
            </label>;
          })}
          <button type="submit" className="button" disabled={busy}>Save rule</button>
        </form>}
      </section>
      <section className="endpoint-panel">
        <h2>Configured rules</h2>
        {rules.map(({ id, label, versions: [version] }) => version && (
          <section key={id} aria-label={label}>
            <h3>{label}</h3>
            <p>{version.category} · v{version.version} · Severity {version.definition.severity} · Confidence {version.definition.confidence}</p>
            <p>{version.definition.explanationPolicy?.limitations}</p>
            <label><input type="checkbox" checked={membership[version.id]?.enabled ?? false}
              onChange={(event) => changeMembership(version.id, { enabled: event.target.checked,
                ...(!event.target.checked && { createAlert: false }) })} /> Enable rule</label>
            <label><input type="checkbox" checked={membership[version.id]?.createAlert ?? false}
              disabled={!membership[version.id]?.enabled}
              onChange={(event) => changeMembership(version.id, { createAlert: event.target.checked })} /> Generate alerts</label>
            <button type="button" className="button" disabled={busy} onClick={() => previewRule(version.id)}>Preview rule</button>
          </section>
        ))}
        {pages.rules?.hasMore && <button type="button" disabled={busy} onClick={() => loadMore('rules', setRules, 100)}>Load more rules</button>}
        <label>Synthetic Event JSON <textarea value={wire} onChange={(event) => setWire(event.target.value)} rows={6} maxLength={50000} /></label>
        {simulation && <section aria-label="Simulation result">
          <h3>Simulation result</h3><p>{simulation.outcome} · Severity {simulation.severity} · Confidence {simulation.confidence}</p>
          {simulation.explanation && <p>{simulation.explanation.summary}</p>}
          {simulation.limitations && <p>{simulation.limitations}</p>}
          {simulation.evidence.conditions.map(({ conditionId, field, outcome }) => <p key={conditionId}>{field} {outcome}</p>)}
        </section>}
      </section>
      <section className="endpoint-panel">
        <h2>Configuration history</h2>
        <ul>{history.map(({ id, revision, enabled: on }) => <li key={id}>Revision {revision} · {on ? 'Enabled' : 'Disabled'}</li>)}</ul>
        {pages.history?.hasMore && <button type="button" disabled={busy} onClick={() => loadMore('history', setHistory)}>Load more revisions</button>}
        <h3>Recent audit entries</h3>
        <ul>{audit.map(({ id, action, createdAt }) => <li key={id}>{action} · {new Date(createdAt).toLocaleString()}</li>)}</ul>
        {pages.audit?.hasMore && <button type="button" disabled={busy} onClick={() => loadMore('audit', setAudit)}>Load more audit entries</button>}
      </section>
    </DashboardLayout>
  );
};

export default DetectionRulesPage;
