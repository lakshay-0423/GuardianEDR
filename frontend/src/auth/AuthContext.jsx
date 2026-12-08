import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  activateStoredSession,
  apiRequest,
  clearStoredTokens,
  getStoredTokens,
  storeTokens,
  subscribeToSessionLoss,
} from '../api/client';
import AuthContext from './context';

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [isReady, setIsReady] = useState(false);

  useEffect(() => {
    let mounted = true;
    const unsubscribe = subscribeToSessionLoss(() => setUser(null));
    const session = activateStoredSession();
    const restoreSession = async () => {
      if (!session) {
        setIsReady(true);
        return;
      }

      try {
        const response = await apiRequest('/api/users/me');
        if (mounted && getStoredTokens()?.sessionId === session.sessionId) setUser(response.data.user);
      } catch {
        if (mounted) clearStoredTokens(session.sessionId);
      } finally {
        if (mounted) setIsReady(true);
      }
    };

    restoreSession();
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  const login = useCallback(async (credentials) => {
    const response = await apiRequest('/api/auth/login', {
      method: 'POST',
      body: credentials,
    }, { authenticate: false });

    storeTokens(response.data.tokens);
    setUser(response.data.user);
  }, []);

  const logout = useCallback(async () => {
    const tokens = getStoredTokens();

    clearStoredTokens();
    setUser(null);
    if (tokens?.refreshToken) {
      await apiRequest('/api/auth/logout', {
        method: 'POST',
        body: { refreshToken: tokens.refreshToken },
      }, { authenticate: false });
    }
  }, []);

  const value = useMemo(() => ({
    isAuthenticated: Boolean(user),
    isReady,
    login,
    logout,
    user,
  }), [isReady, login, logout, user]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
