const Sidebar = () => {
  const currentPath = window.location.pathname;

  return (
  <aside className="sidebar">
    <div className="brand">
      <span className="brand__mark" aria-hidden="true">G</span>
      <span>Guardian EDR</span>
    </div>

    <nav className="sidebar__nav" aria-label="Primary navigation">
      <a href="/" className={`sidebar__link ${currentPath === '/' ? 'active' : ''}`}>
        <span aria-hidden="true">◈</span>
        Overview
      </a>
      <a href="/events" className={`sidebar__link ${currentPath === '/events' ? 'active' : ''}`}>
        <span aria-hidden="true">Logs</span>
        Event logs
      </a>
      <a href="/events/files" aria-current={currentPath === '/events/files' ? 'page' : undefined}
        className={`sidebar__link ${currentPath === '/events/files' ? 'active' : ''}`}>
        File events
      </a>
      <a href="/events/network" aria-current={currentPath === '/events/network' ? 'page' : undefined}
        className={`sidebar__link ${currentPath === '/events/network' ? 'active' : ''}`}>
        Network events
      </a>
      <a href="/events/security" aria-current={currentPath === '/events/security' ? 'page' : undefined}
        className={`sidebar__link ${currentPath === '/events/security' ? 'active' : ''}`}>
        Security events
      </a>
      <a href="/detections" aria-current={currentPath === '/detections' ? 'page' : undefined}
        className={`sidebar__link ${currentPath === '/detections' ? 'active' : ''}`}>
        Detections
      </a>
      <a href="/alerts" aria-current={currentPath === '/alerts' ? 'page' : undefined}
        className={`sidebar__link ${currentPath === '/alerts' ? 'active' : ''}`}>
        Alerts
      </a>
      <a href="/detection-rules" aria-current={currentPath === '/detection-rules' ? 'page' : undefined}
        className={`sidebar__link ${currentPath === '/detection-rules' ? 'active' : ''}`}>
        Detection Rules
      </a>
      <a href="/cases" aria-current={currentPath.startsWith('/cases') ? 'page' : undefined}
        className={`sidebar__link ${currentPath.startsWith('/cases') ? 'active' : ''}`}>
        Investigation cases
      </a>
      <a href="/correlation-findings" aria-current={currentPath.startsWith('/correlation-findings') ? 'page' : undefined}
        className={`sidebar__link ${currentPath.startsWith('/correlation-findings') ? 'active' : ''}`}>
        Correlation findings
      </a>
    </nav>

  </aside>
  );
};

export default Sidebar;
