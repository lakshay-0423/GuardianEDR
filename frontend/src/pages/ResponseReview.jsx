import { useState } from 'react';
import { apiRequest } from '../api/client';

export default function ResponseReview({ endpoint }) {
  const [config, setConfig] = useState(null);
  const [row, setRow] = useState(null);
  const [history, setHistory] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = async (path, body, method = body ? 'POST' : 'GET') =>
    (await apiRequest('/api/response/' + endpoint.id + '/' + path, { method, body })).data;
  async function run(task) {
    setBusy(true);
    setError('');
    try {
      await task();
      setHistory(await request('requests'));
    } catch (e) {
      setError(e.message);
      setRow(null);
      setConfig(null);
      setHistory([]);
    } finally { setBusy(false); }
  }
  const decide = (op, proof = {}) => run(async () =>
    setRow(await request('requests/' + row.id + '/' + op, { revision: row.revision, ...proof })));
  return <fieldset disabled={busy}>
    <legend>Response review</legend>
    <p>Review only. No command will run. Cancellation withdraws pending authorization.</p>
    <button onClick={() => run(async () => {
      setRow(null);
      setConfig(await request('capabilities'));
    })}>Check response permission</button>
    {busy && <p role="status">Checking response state…</p>}
    {error && <p role="alert">{error}</p>}
    {config && <>
      <button onClick={() => run(async () => {
        setRow(null);
        setConfig(await request('configuration', { generation: config.generation,
          revision: config.revision, enabled: !config.enabled }, 'PUT'));
      })}>{config.enabled ? 'Disable' : 'Enable'} health requests</button>
      {config.enabled && <button onClick={() => run(async () => setRow(await request('requests', {
        requestId: crypto.randomUUID(), schemaVersion: 1, action: 'DIAGNOSTICS', parameters: { profile: 'HEALTH' },
      })))}>Request health review</button>}
      <h3>Latest requests (up to 10)</h3>
      {history.map(item => <button key={item.id} onClick={() => run(async () =>
        setRow(await request('requests/' + item.id)))}>{item.createdAt} · {item.state}</button>)}
    </>}
    {row && <section aria-label="Request decision" key={row.id}>
      <h3>{row.state}{row.expired || Date.parse(row.expiresAt) <= Date.now() ? ' · Expired' : ''}</h3>
      <p>{endpoint.hostname} · {row.endpointId}</p>
      <p>{row.id} · {row.action} v{row.schemaVersion} · Read-only</p>
      <pre>{JSON.stringify(row.parameters)}</pre>
      <p>Expires {row.expiresAt} (UTC)</p>
      {row.state === 'AWAITING_AUTHORIZATION' && <>
        <p>Same-user confirmation requires the original session and your current password.</p>
        {config?.enabled && <form onSubmit={event => {
          event.preventDefault();
          const password = event.currentTarget.elements.proof.value;
          event.currentTarget.reset();
          decide('confirm', { password, fingerprint: row.fingerprint });
        }}>
          <label>Confirmation password <input type="password" name="proof" required maxLength={128} autoComplete="current-password" /></label>
          <button>Confirm this request</button>
        </form>}
        <button onClick={() => decide('reject')}>Reject request</button>
      </>}
      {['AWAITING_AUTHORIZATION','AUTHORIZED','AVAILABLE','ACKNOWLEDGED'].includes(row.state) &&
        <button onClick={() => decide('cancel')}>Cancel request</button>}
    </section>}
  </fieldset>;
}
