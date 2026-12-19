import { useCallback, useEffect, useState } from 'react';

import useAuth from './auth/useAuth';
import LoadingState from './components/LoadingState';
import DashboardPage from './pages/DashboardPage';
import AlertsPage from './pages/AlertsPage';
import DetectionRulesPage from './pages/DetectionRulesPage';
import EventLogsPage from './pages/EventLogsPage';
import LoginPage from './pages/LoginPage';

const eventCategories = new Map([
  ['/events', 'PROCESS'], ['/events/files', 'FILE'], ['/events/network', 'NETWORK'], ['/events/security', 'WINDOWS_SECURITY'],
]);

const App = () => {
  const { isAuthenticated, isReady, user } = useAuth();
  const [path, setPath] = useState(() => window.location.pathname);

  const navigate = useCallback((target, replace = false) => {
    window.history[replace ? 'replaceState' : 'pushState']({}, '', target);
    setPath(target);
  }, []);

  useEffect(() => {
    const handlePopState = () => setPath(window.location.pathname);

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    if (!isReady) {
      return;
    }

    if (!isAuthenticated && path !== '/login') {
      navigate('/login', true);
    }

    if (isAuthenticated && path !== '/' && path !== '/alerts' && path !== '/detection-rules' && !eventCategories.has(path)) {
      navigate('/', true);
    }
  }, [isAuthenticated, isReady, navigate, path]);

  if (!isReady) {
    return <LoadingState label="Restoring your session" fullScreen />;
  }

  if (!isAuthenticated) {
    return <LoginPage onAuthenticated={() => navigate('/', true)} />;
  }

  if (eventCategories.has(path)) {
    return <EventLogsPage key={`${user.id}:${path}`} category={eventCategories.get(path)} />;
  }
  if (path === '/alerts') return <AlertsPage key={user.id} />;
  if (path === '/detection-rules') return <DetectionRulesPage key={user.id} />;
  return <DashboardPage key={user.id} />;
};

export default App;
