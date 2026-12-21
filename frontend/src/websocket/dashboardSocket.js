export const notificationTypes = new Set(['endpoint.registered', 'endpoint.offline', 'heartbeat.update', 'alert.created',
  'alert.status_changed', 'alert.triage_changed', 'detection.changed', 'telemetry.changed', 'case.changed', 'correlation.changed']);

export const socketUrl = (location, configured) => {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = new URL(configured || `${protocol}//${location.host}`);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
  if (base.username || base.password || base.search || base.hash
    || (base.protocol !== 'wss:' && !(base.protocol === 'ws:' && loopback && protocol === 'ws:'))) {
    throw new Error('Dashboard WebSocket URL is invalid');
  }
  return new URL('/ws', base).href;
};

export const connectDashboardSocket = ({
  sessionId, currentSession, requestTicket, openSocket, subscribe, url, onStatus, onEvent, onReady,
  schedule = setTimeout, cancel = clearTimeout, random = Math.random,
}) => {
  let active = true;
  let attempts = 0;
  let socket;
  let retry;
  let deadline;
  const current = () => active && sessionId && currentSession() === sessionId;
  const stop = () => {
    active = false;
    cancel(retry);
    cancel(deadline);
    const previous = socket;
    socket = undefined;
    previous?.close();
    unsubscribe();
  };
  const unsubscribe = subscribe(() => {
    stop();
    onStatus('disconnected');
  });

  const reconnect = () => {
    if (!current() || retry !== undefined) return;
    const base = Math.min(1000 * 2 ** Math.min(attempts++, 5), 30_000);
    onStatus('reconnecting');
    retry = schedule(() => {
      retry = undefined;
      void connect();
    }, Math.round(base * (0.5 + random() * 0.5)));
  };

  const connect = async () => {
    if (!current() || !url) { onStatus('disconnected'); return; }
    onStatus(attempts ? 'reconnecting' : 'connecting');
    try {
      let ticket = await requestTicket();
      if (!current()) return;
      if (typeof ticket !== 'string') throw new Error('Ticket missing');
      const client = openSocket(url);
      socket = client;
      let authenticated = false;
      const ownsSocket = () => current() && socket === client;
      deadline = schedule(() => client.close(), 10_000);
      client.onopen = () => {
        if (!ownsSocket()) { client.close(); return; }
        try { client.send(JSON.stringify({ type: 'authenticate', ticket })); }
        catch { client.close(); }
        finally { ticket = undefined; }
      };
      client.onmessage = ({ data }) => {
        if (!ownsSocket() || typeof data !== 'string') return;
        let message;
        try { message = JSON.parse(data); } catch { return; }
        if (!message || typeof message !== 'object') return;
        if (!authenticated && message.type === 'authenticated') {
          authenticated = true;
          attempts = 0;
          cancel(deadline);
          onStatus('connected');
          onReady?.();
        } else if (authenticated && notificationTypes.has(message.type)) onEvent?.(message);
      };
      client.onclose = () => {
        ticket = undefined;
        if (socket !== client) return;
        socket = undefined;
        cancel(deadline);
        reconnect();
      };
    } catch (error) {
      if (!current()) return;
      if (error?.status === 401 || error?.status === 403) {
        stop();
        onStatus('disconnected');
      } else reconnect();
    }
  };
  void connect();
  return stop;
};

export const createRefreshQueue = (refresh, delay = 250) => {
  let timer;
  let pending = false;
  let running = false;
  let showLoading = false;
  let stopped = false;
  const request = (loading = false) => {
    if (stopped) return;
    pending = true;
    showLoading ||= loading;
    if (running || timer !== undefined) return;
    timer = setTimeout(async () => {
      timer = undefined;
      running = true;
      pending = false;
      const loading = showLoading;
      showLoading = false;
      try { await refresh({ showLoading: loading }); }
      finally {
        running = false;
        if (pending) request();
      }
    }, delay);
  };
  return { request, stop: () => { stopped = true; clearTimeout(timer); } };
};
