import { useEffect, useState } from 'react';
import { apiRequest } from '../api/client';
import useAuth from '../auth/useAuth';
import DashboardLayout from '../components/DashboardLayout';
import LoadingState from '../components/LoadingState';

const CasesPage = () => {
  const { user, logout } = useAuth();
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  useEffect(() => {
    const abort = new AbortController();
    apiRequest(`/api/cases?page=${page}`, { signal: abort.signal })
      .then(({ data }) => { if (!abort.signal.aborted) setResult({ data, page }); })
      .catch(() => { if (!abort.signal.aborted) setResult({ error: true, page }); });
    return () => abort.abort();
  }, [page]);
  const current = result?.page === page;
  return <DashboardLayout user={user} onLogout={logout} title="Investigation cases">
    <section className="endpoint-panel investigation-details">
      <h2>Investigation cases</h2>
      {!current ? <LoadingState label="Loading cases" /> : result.error ? <p role="alert">Cases could not be loaded.</p>
        : result.data.entries.length ? <ul>{result.data.entries.map((item) => <li key={item.id}>
          <a href={`/cases/${item.id}/timeline`}>{item.title}</a> · {item.status}
        </li>)}</ul> : <p>No investigation cases yet.</p>}
      <nav className="timeline-actions" aria-label="Case pagination">
        <button type="button" disabled={!current || page === 1} onClick={() => setPage(page - 1)}>Previous page</button>
        <button type="button" disabled={!current || !result?.data?.hasMore || page >= 100} onClick={() => setPage(page + 1)}>Next page</button>
      </nav>
    </section>
  </DashboardLayout>;
};

export default CasesPage;
