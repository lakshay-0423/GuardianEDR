import { useEffect, useRef, useState } from 'react';
import { apiRequest } from '../api/client';
import { utc } from './eventPresentation';

const labels = { OPEN: 'Reopen', ACKNOWLEDGED: 'Acknowledge', RESOLVED: 'Resolve', DISMISSED: 'Dismiss' };

const AlertLifecycle = ({ alert, patch, refresh, onUpdated }) => {
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const inFlight = useRef(null);
  const previousRequest = useRef(null);
  useEffect(() => () => inFlight.current?.abort(), []);

  const change = async (status) => {
    if (inFlight.current) return;
    if (status === 'DISMISSED' && !window.confirm('Dismiss this Alert permanently?')) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setPending(true);
    setError('');
    setNotice('');
    const expectedRevision = alert.statusRevision;
    const note = reason.trim();
    const previous = previousRequest.current;
    const request = previous?.status === status && previous.expectedRevision === expectedRevision
      && (previous.reason ?? '') === note ? previous : {
        status, expectedRevision, requestId: crypto.randomUUID(), ...(note && { reason: note }),
      };
    previousRequest.current = request;
    try {
      const { data } = await apiRequest('/api/alerts/' + encodeURIComponent(alert.id) + '/status', {
        method: 'PATCH', body: request, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      patch(data.alert);
      onUpdated?.();
      setReason('');
      setNotice(data.replayed ? 'Status request already applied.' : 'Alert status updated.');
      previousRequest.current = null;
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure.status === 409) {
        previousRequest.current = null;
        setError('Alert status changed or the transition is unavailable. Review the refreshed status.');
        await refresh();
      } else setError('Unable to update Alert status. You can retry.');
    } finally {
      inFlight.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  };

  return <section aria-label="Alert lifecycle">
    <h3>Lifecycle</h3>
    <p>Current status <strong>{alert.status}</strong></p>
    <p>Last status change {utc(alert.statusChangedAt)}</p>
    {alert.allowedTransitions.length > 0 && <>
      <label>Reason (optional) <input value={reason} maxLength={500} disabled={pending}
        onChange={(event) => { setReason(event.target.value); previousRequest.current = null; }} /></label>
      {alert.allowedTransitions.map((status) => <button key={status} type="button" className="button"
        disabled={pending} onClick={() => change(status)}>{labels[status]}</button>)}
    </>}
    {pending && <p role="status">Saving Alert status</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
};

export default AlertLifecycle;
