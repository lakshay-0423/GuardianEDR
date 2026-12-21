import { useCallback, useEffect, useState } from 'react';

import useAuth from './auth/useAuth';
import LoadingState from './components/LoadingState';
import DashboardPage from './pages/DashboardPage';
import InvestigationPage from './pages/InvestigationPage';
import DetectionRulesPage from './pages/DetectionRulesPage';
import EventLogsPage from './pages/EventLogsPage';
import LoginPage from './pages/LoginPage';
import TimelinePage from './pages/TimelinePage';
import CasesPage from './pages/CasesPage';
import CorrelationFindingsPage from './pages/CorrelationFindingsPage';

const eventCategories = new Map([
  ['/events', 'PROCESS'], ['/events/files', 'FILE'], ['/events/network', 'NETWORK'], ['/events/security', 'WINDOWS_SECURITY'],
]);

const findingPath = /^\/(alerts|detections)(?:\/([0-9a-f-]{36}))?$/i;
const contextPath = /^\/investigation\/(events|endpoints)\/([0-9a-f-]{36})$/i;
const timelinePath = /^\/(cases|investigation\/endpoints)\/([0-9a-f-]{36})\/timeline$/i;
const casePath = /^\/cases(?:\/([0-9a-f-]{36}))?$/i;
const correlationPath = /^\/correlation-findings(?:\/([0-9a-f-]{36}))?$/i;

const App = () => {
  const { isAuthenticated, isReady, user } = useAuth();
  const [path, setPath] = useState(() => window.location.pathname);

  const navigate = useCallback((target, replace = false) => {
    window.history[replace ? 'replaceState' : 'pushState']({}, '', target);
    setPath(target);
  }, []);

  useEffect(() => {
    const handlePopState = () => setPath(window.location.pathname);

    const hideCachedPage = (event) => {
      if (event.persisted) document.documentElement.classList.add('session-frozen');
    };
    const restoreCachedPage = (event) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener('popstate', handlePopState);
    window.addEventListener('pagehide', hideCachedPage);
    window.addEventListener('pageshow', restoreCachedPage);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('pagehide', hideCachedPage);
      window.removeEventListener('pageshow', restoreCachedPage);
    };
  }, []);

  useEffect(() => {
    if (!isReady) {
      return;
    }

    if (!isAuthenticated && path !== '/login') {
      navigate('/login', true);
    }

    if (isAuthenticated && path !== '/' && !findingPath.test(path) && !contextPath.test(path) && !timelinePath.test(path)
      && !casePath.test(path) && !correlationPath.test(path) && path !== '/detection-rules' && !eventCategories.has(path)) {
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
  const investigation = path.match(findingPath) ?? path.match(contextPath);
  if (investigation) return <InvestigationPage key={`${user.id}:${path}`} kind={investigation[1]} id={investigation[2]} />;
  const timeline = path.match(timelinePath);
  if (timeline) return <TimelinePage key={`${user.id}:${path}`} scope={timeline[1] === 'cases' ? 'case' : 'endpoint'} id={timeline[2]} />;
  const investigationCase = path.match(casePath);
  if (investigationCase) return <CasesPage key={`${user.id}:${path}`} id={investigationCase[1]} />;
  const correlation = path.match(correlationPath);
  if (correlation) return <CorrelationFindingsPage key={`${user.id}:${path}`} id={correlation[1]} />;
  if (path === '/detection-rules') return <DetectionRulesPage key={user.id} />;
  return <DashboardPage key={user.id} />;
};

export default App;
