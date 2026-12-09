import { useEffect, useRef, useState } from 'react';
import { apiRequest, getStoredTokens, subscribeToSessionLoss } from '../api/client';
import { connectDashboardSocket, socketUrl } from './dashboardSocket';

const useDashboardSocket = (onEvent, onReady) => {
  const [connectionStatus, setConnectionStatus] = useState('connecting');
  const callbacks = useRef({ onEvent, onReady });

  useEffect(() => {
    callbacks.current = { onEvent, onReady };
  }, [onEvent, onReady]);

  useEffect(() => {
    let url;
    try { url = socketUrl(window.location, import.meta.env.VITE_WS_BASE_URL); } catch { /* Fail closed. */ }
    return connectDashboardSocket({
      url,
      sessionId: getStoredTokens()?.sessionId,
      currentSession: () => getStoredTokens()?.sessionId,
      requestTicket: async () => (await apiRequest('/api/websocket/ticket', { method: 'POST' })).data.ticket,
      openSocket: (address) => new WebSocket(address),
      subscribe: subscribeToSessionLoss,
      onStatus: setConnectionStatus,
      onEvent: (event) => callbacks.current.onEvent?.(event),
      onReady: () => callbacks.current.onReady?.(),
    });
  }, []);

  return connectionStatus;
};

export default useDashboardSocket;
