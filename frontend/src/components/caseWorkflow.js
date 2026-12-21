import { useEffect, useRef, useState } from 'react';
import { apiRequest } from '../api/client';

export const findingPaths = { ALERT: 'alerts', DETECTION: 'detections', CORRELATION_FINDING: 'correlation-findings' };
export const kindLabels = { ALERT: 'Alerts', DETECTION: 'Detections', CORRELATION_FINDING: 'Correlation findings' };
export const readable = (value) => value?.replaceAll('_', ' ').toLowerCase();

export const useInvestigationResource = (path, revision = 0) => {
  const [response, setResponse] = useState(null);
  useEffect(() => {
    if (!path) return undefined;
    const abort = new AbortController();
    apiRequest(path, { signal: abort.signal })
      .then(({ data }) => { if (!abort.signal.aborted) setResponse({ path, revision, data }); })
      .catch((error) => { if (!abort.signal.aborted) setResponse({ path, revision, error: error.message }); });
    return () => abort.abort();
  }, [path, revision]);
  return { ...(response?.path === path ? response : null),
    loading: Boolean(path && (response?.path !== path || response.revision !== revision)) };
};

export const useCaseMutation = () => {
  const [state, setState] = useState({});
  const active = useRef(null);
  const previous = useRef(null);
  useEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);
  const submit = async (path, method, body, onSuccess) => {
    if (active.current) return;
    const signature = JSON.stringify({ path, method, body });
    const requestId = previous.current?.signature === signature ? previous.current.requestId : crypto.randomUUID();
    previous.current = { signature, requestId };
    const abort = new AbortController();
    active.current = abort;
    setState({ pending: true });
    let result;
    try {
      result = await apiRequest(path, { method, body: { ...body, requestId }, signal: abort.signal });
      if (!abort.signal.aborted) {
        previous.current = null;
        setState({ success: true });
      }
    } catch (error) {
      if (!abort.signal.aborted) setState({ error: error.message, conflict: error.status === 409 });
    } finally {
      if (active.current === abort) active.current = null;
    }
    if (result && !abort.signal.aborted) onSuccess(result.data);
  };
  return { ...state, submit };
};
