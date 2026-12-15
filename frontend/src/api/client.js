const API_BASE_URL = import.meta.env?.VITE_API_BASE_URL ?? '';
const TOKEN_STORAGE_KEY = 'guardian-edr.tokens';
const SESSION_LOST_EVENT = 'guardian-edr:session-lost';
let activeSessionId;
let refreshInFlight;

export class ApiError extends Error {
  constructor(message, status, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

const readStoredTokens = () => {
  const storedValue = localStorage.getItem(TOKEN_STORAGE_KEY);

  if (!storedValue) {
    return null;
  }

  try {
    return JSON.parse(storedValue);
  } catch {
    return null;
  }
};

const writeTokens = (tokens) => localStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(tokens));

export const getStoredTokens = () => {
  const tokens = readStoredTokens();
  return activeSessionId && tokens?.sessionId === activeSessionId ? tokens : null;
};

export const storeTokens = (tokens) => {
  const sessionId = crypto.getRandomValues(new Uint32Array(4)).join('-');
  writeTokens({ ...tokens, sessionId });
  activeSessionId = sessionId;
};

export const activateStoredSession = () => {
  const tokens = readStoredTokens();
  if (!tokens?.accessToken || !tokens?.refreshToken) return null;
  if (!tokens.sessionId) storeTokens(tokens);
  else activeSessionId = tokens.sessionId;
  return getStoredTokens();
};

export const clearStoredTokens = (sessionId = activeSessionId) => {
  if (!sessionId || activeSessionId !== sessionId) return;
  if (getStoredTokens()) localStorage.removeItem(TOKEN_STORAGE_KEY);
  activeSessionId = undefined;
  window.dispatchEvent(new Event(SESSION_LOST_EVENT));
};

export const subscribeToSessionLoss = (onSessionLoss) => {
  const handleStorage = (event) => {
    if ((event.key === TOKEN_STORAGE_KEY || event.key === null) && !getStoredTokens()) {
      clearStoredTokens();
    }
  };
  window.addEventListener('storage', handleStorage);
  window.addEventListener(SESSION_LOST_EVENT, onSessionLoss);
  return () => {
    window.removeEventListener('storage', handleStorage);
    window.removeEventListener(SESSION_LOST_EVENT, onSessionLoss);
  };
};

const requireSession = (sessionId) => {
  const tokens = getStoredTokens();
  if (!tokens || tokens.sessionId !== sessionId) {
    throw new ApiError('Your session has expired or changed.', 401);
  }
  return tokens;
};

const parseResponse = async (response) => {
  const contentType = response.headers.get('content-type') ?? '';

  if (!contentType.includes('application/json')) {
    return null;
  }

  return response.json();
};

const sendRequest = async (path, options, accessToken) => {
  const headers = new Headers(options.headers);

  if (options.body) {
    headers.set('Content-Type', 'application/json');
  }

  if (accessToken) {
    headers.set('Authorization', `Bearer ${accessToken}`);
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: options.method ?? 'GET',
    headers,
    signal: options.signal,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const payload = await parseResponse(response);

  if (!response.ok) {
    throw new ApiError(
      payload?.message ?? 'The request could not be completed.',
      response.status,
      payload?.errors,
    );
  }

  return payload;
};

const refreshAccessToken = async (session) => {
  const tokens = requireSession(session.sessionId);
  if (tokens.accessToken !== session.accessToken) return tokens.accessToken;
  if (refreshInFlight?.sessionId !== session.sessionId) {
    const refresh = { sessionId: session.sessionId };
    refresh.promise = (async () => {
      const payload = await sendRequest('/api/auth/refresh', {
        method: 'POST',
        body: { refreshToken: tokens.refreshToken },
      });

      const current = requireSession(session.sessionId);
      if (current.refreshToken !== tokens.refreshToken) return current.accessToken;
      writeTokens({ ...payload.data.tokens, sessionId: session.sessionId });
      return payload.data.tokens.accessToken;
    })().finally(() => {
      if (refreshInFlight === refresh) refreshInFlight = undefined;
    });
    refreshInFlight = refresh;
  }

  return refreshInFlight.promise;
};

export const apiRequest = async (
  path,
  options = {},
  { authenticate = true, retryOnUnauthorized = true } = {},
) => {
  if (!authenticate) return sendRequest(path, options);

  const session = getStoredTokens();
  if (!session) throw new ApiError('Your session has expired or changed.', 401);
  try {
    const payload = await sendRequest(path, options, session.accessToken);
    requireSession(session.sessionId);
    return payload;
  } catch (error) {
    if (!options.signal?.aborted && error instanceof ApiError && error.status === 401 && retryOnUnauthorized) {
      try {
        const accessToken = await refreshAccessToken(session);
        requireSession(session.sessionId);
        const payload = await sendRequest(path, options, accessToken);
        requireSession(session.sessionId);
        return payload;
      } catch (refreshError) {
        if (!options.signal?.aborted) clearStoredTokens(session.sessionId);
        throw refreshError;
      }
    }

    throw error;
  }
};
