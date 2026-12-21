import { useRef, useState } from 'react';
import useAuth from '../auth/useAuth';
import DashboardLayout from '../components/DashboardLayout';
import LoadingState from '../components/LoadingState';
import { CaseMutationStatus, CasePagination, CreateCaseForm } from '../components/CaseControls';
import { findingPaths, kindLabels, readable, useCaseMutation, useInvestigationResource } from '../components/caseWorkflow';
import { Facts } from '../components/InvestigationEvidence';
import { utc } from '../components/eventPresentation';
import useDashboardSocket from '../websocket/useDashboardSocket';
import { TimelineEntries } from './TimelinePage';

const statuses = ['OPEN', 'IN_PROGRESS', 'CLOSED'];
const sections = { overview: 'Overview', ALERT: 'Associated Alerts', DETECTION: 'Associated Detections',
  CORRELATION_FINDING: 'Correlation findings', timeline: 'Timeline', notes: 'Analyst notes', activity: 'Activity history' };
const actionLabels = { CREATED: 'Case created', STATUS_CHANGED: 'Case status changed',
  FINDING_LINKED: 'Finding linked', FINDING_UNLINKED: 'Finding unlinked', NOTE_ADDED: 'Case note added' };

const CaseList = ({ revision }) => {
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState('');
  const { data, error, loading } = useInvestigationResource(`/api/cases?page=${page}&${filters}`, revision);
  const summary = useInvestigationResource('/api/cases/summary', revision);
  return <>
    <h2>Investigation cases</h2>
    {summary.data && <Facts values={ [
      ['Open cases', summary.data.cases.OPEN], ['Cases in progress', summary.data.cases.IN_PROGRESS],
      ['Closed cases', summary.data.cases.CLOSED], ['Unreviewed Alerts', summary.data.unreviewedAlerts],
      ['Correlation findings', summary.data.correlationFindings],
    ] } />}
    {summary.error && <p role="alert">Investigation totals could not be loaded.</p>}
    <CreateCaseForm />
    <form className="investigation-filters" onSubmit={(event) => {
      event.preventDefault();
      const params = new URLSearchParams();
      for (const [key, value] of new FormData(event.currentTarget)) if (value.trim()) params.set(key, value.trim());
      setFilters(params.toString());
      setPage(1);
    }}>
      <div><label htmlFor="case-status-filter">Case status</label>
      <select id="case-status-filter" name="status"><option value="">All statuses</option>
        {statuses.map((status) => <option key={status} value={status}>{readable(status)}</option>)}
      </select></div>
      <label>Endpoint ID<input name="endpointId" maxLength={36} /></label>
      <button type="submit">Apply filters</button>
    </form>
    {loading && <LoadingState label="Loading cases" />}
    {error && <p role="alert">{error}</p>}
    {data && (data.entries.length ? <div className="table-wrapper"><table>
      <thead><tr>{['Case', 'Endpoint', 'Status', 'Findings', 'Created (UTC)', 'Updated (UTC)'].map((label) =>
        <th key={label} scope="col">{label}</th>)}</tr></thead>
      <tbody>{data.entries.map((item) => <tr key={item.id}>
        <td><a href={`/cases/${item.id}`}>{item.title}</a></td><td>{item.endpoint.hostname}</td><td>{readable(item.status)}</td>
        <td>{item.findingCount}</td><td>{utc(item.createdAt)}</td><td>{utc(item.updatedAt)}</td>
      </tr>)}</tbody>
    </table></div> : <p>No investigation cases match these filters.</p>)}
    <CasePagination {...{ page, loading, setPage }} hasMore={data?.hasMore} />
  </>;
};

const FindingPicker = ({ item, kind, disabled, link }) => {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [selection, setSelection] = useState('');
  const path = findingPaths[kind];
  const { data, error, loading } = useInvestigationResource(open
    ? `/api/${path}?endpointId=${item.endpointId}&limit=10&page=${page}` : null);
  const entries = data?.entries ?? data?.[path] ?? [];
  if (!open) return <button type="button" onClick={() => setOpen(true)}>Choose owned finding</button>;
  return <form className="case-form" onSubmit={(event) => {
    event.preventDefault();
    if (selection && window.confirm('Associate this finding with the case?')) link(selection);
  }}>
    <fieldset disabled={disabled || loading}>
      <legend>Findings on {item.endpoint.hostname}</legend>
      <label>Owned finding<select required value={selection} onChange={(event) => setSelection(event.target.value)}>
        <option value="">Choose a finding</option>
        {entries.map((row) => <option key={row.id} value={row.id}>
          {row.title ?? row.policyRule?.ruleVersion?.title ?? row.rule?.rule.key ?? row.id} · {row.id}
        </option>)}
      </select></label>
      <button type="submit">Associate finding</button>
      <button type="button" onClick={() => setOpen(false)}>Cancel</button>
    </fieldset>
    <CasePagination {...{ page, loading }} setPage={(value) => { setSelection(''); setPage(value); }}
      hasMore={data?.hasMore ?? page < (data?.pagination?.totalPages ?? 0)} />
    {error && <p role="alert">{error}</p>}
    {data && !entries.length && <p>No owned findings in this page.</p>}
  </form>;
};

const FindingSection = ({ item, kind, revision, changed, refreshing }) => {
  const [page, setPage] = useState(1);
  const [message, setMessage] = useState(null);
  const root = `/api/cases/${item.id}/findings`;
  const { data, loading, error } = useInvestigationResource(`${root}?kind=${kind}&limit=10&page=${page}`, revision);
  const mutation = useCaseMutation();
  const act = (path, method, fields) => {
    setMessage(null);
    void mutation.submit(path, method, { ...fields, expectedRevision: item.revision }, (result) => {
      setMessage(result.replayed ? 'Finding already associated.' : (method === 'POST' ? 'Finding associated.' : 'Finding removed from case.'));
      changed();
    });
  };
  return <>
    <h3>{sections[kind]}</h3>
    {item.status !== 'CLOSED' && <FindingPicker item={item} kind={kind} disabled={mutation.pending || refreshing}
      link={(findingId) => act(root, 'POST', { kind, findingId })} />}
    <CaseMutationStatus mutation={mutation} success={message ?? 'Saved.'} />
    {loading && <LoadingState label="Loading associated findings" />}
    {error && <p role="alert">{error}</p>}
    {data && (data.entries.length ? <div className="table-wrapper"><table>
      <thead><tr><th scope="col">Finding</th><th scope="col">Linked (UTC)</th>
        {kind === 'ALERT' && <th scope="col">Alert disposition</th>}<th scope="col">Actions</th></tr></thead>
      <tbody>{data.entries.map((row) => <tr key={row.id}>
        <td><a href={`/${findingPaths[kind]}/${row.findingId}`}>{row.alert?.title ?? row.findingId}</a></td>
        <td>{utc(row.linkedAt)}</td>
        {kind === 'ALERT' && <td>{readable(row.alert?.disposition)}</td>}
        <td>{item.status !== 'CLOSED' && <button type="button" disabled={mutation.pending || refreshing} onClick={() => {
          if (window.confirm('Remove this association from the case? The original finding will remain available.')) {
            act(`${root}/${row.id}`, 'DELETE', {});
          }
        }}>Remove association</button>}</td>
      </tr>)}</tbody>
    </table></div> : <p>No associated findings of this type.</p>)}
    <CasePagination {...{ page, loading, setPage }} hasMore={data?.hasMore} />
  </>;
};

const CaseHistory = ({ item, section, revision, changed, refreshing }) => {
  const [cursors, setCursors] = useState([null]);
  const cursor = cursors.at(-1);
  const root = `/api/cases/${item.id}/${section}`;
  const { data, loading, error } = useInvestigationResource(`${root}?limit=10${cursor ? `&before=${cursor}` : ''}`, revision);
  const mutation = useCaseMutation();
  const isNotes = section === 'notes';
  return <>
    <h3>{sections[section]}</h3>
    {isNotes && <form className="case-form" onSubmit={(event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const text = new FormData(form).get('text').trim();
      if (!text || !window.confirm('Add this note to the permanent case history?')) return;
      void mutation.submit(root, 'POST', { text, expectedRevision: item.revision }, () => {
        form.reset();
        setCursors([null]);
        changed();
      });
    }}>
      <label>Investigation note<textarea name="text" rows={4} maxLength={2000} required /></label>
      <button type="submit" disabled={mutation.pending || refreshing}>Add case note</button>
      <CaseMutationStatus mutation={mutation} success="Note added." />
    </form>}
    {loading && <LoadingState label={isNotes ? 'Loading notes' : 'Loading activity'} />}
    {error && <p role="alert">{error}</p>}
    {data && (data.entries.length ? <ol className="timeline-entries">{data.entries.map((record) => <li key={record.id} className="timeline-entry">
      {isNotes ? <p className="case-note">{record.text}</p> : <strong>{actionLabels[record.type]}</strong>}
      <p>{utc(record.createdAt ?? record.occurredAt)} · Revision {record.revision} · {record.authorId ?? record.actorId}</p>
      {!isNotes && record.previousStatus && <p>{readable(record.previousStatus)} → {readable(record.status)}</p>}
      {!isNotes && record.association && <a href={`/${findingPaths[record.association.kind]}/${record.association.findingId}`}>Open finding</a>}
    </li>)}</ol> : <p>No entries in this section.</p>)}
    <CasePagination page={cursors.length} hasMore={Boolean(data?.nextBefore)} loading={loading}
      setPage={(page) => setCursors(page < cursors.length ? cursors.slice(0, -1) : [...cursors, data.nextBefore])} />
  </>;
};

const CaseTimeline = ({ id, revision }) => {
  const { data, loading, error } = useInvestigationResource(`/api/cases/${id}/timeline?limit=10`, revision);
  return <>
    <h3>Investigation timeline</h3>
    <a href={`/cases/${id}/timeline`}>Open full timeline</a>
    {loading && <LoadingState label="Loading investigation timeline" />}
    {error && <p role="alert">{error}</p>}
    {data && (data.entries.length ? <TimelineEntries entries={data.entries} /> : <p>No activity in the last 24 hours.</p>)}
  </>;
};

const CaseOverview = ({ item, changed, refreshing }) => {
  const mutation = useCaseMutation();
  return <>
    <Facts values={ [
      ['Case ID', item.id], ['Status', readable(item.status)], ['Findings', item.findingCount], ['Revision', item.revision],
      ['Created (UTC)', utc(item.createdAt)], ['Updated (UTC)', utc(item.updatedAt)],
    ] } />
    {item.description && <p className="case-note">{item.description}</p>}
    <form className="case-form" onSubmit={(event) => {
      event.preventDefault();
      const status = new FormData(event.currentTarget).get('status');
      if (!status || !window.confirm(`Change case status to ${readable(status)}?`)) return;
      void mutation.submit(`/api/cases/${item.id}/status`, 'PATCH', { status, expectedRevision: item.revision }, changed);
    }}>
      <label>New case status<select name="status" required key={item.status}>
        <option value="">Choose status</option>
        {item.allowedTransitions.map((status) => <option key={status} value={status}>{readable(status)}</option>)}
      </select></label>
      <button type="submit" disabled={mutation.pending || refreshing}>Change status</button>
      <CaseMutationStatus mutation={mutation} />
    </form>
  </>;
};

const CaseDetail = ({ item, revision, changed, refreshing }) => {
  const [section, setSection] = useState('overview');
  return <>
    <h2>{item.title}</h2>
    <div className="investigation-links">
      <a href={`/investigation/endpoints/${item.endpointId}`}>Open endpoint {item.endpoint.hostname}</a>
      <a href={`/cases/${item.id}/timeline`}>Open full timeline</a>
    </div>
    <nav className="timeline-actions" aria-label="Case sections">
      {Object.entries(sections).map(([key, title]) => <button type="button" aria-pressed={key === section}
        key={key} onClick={() => setSection(key)}>{title}</button>)}
    </nav>
    {section === 'overview' && <CaseOverview {...{ item, changed, refreshing }} />}
    {section === 'timeline' && <CaseTimeline id={item.id} revision={revision} />}
    {Object.hasOwn(kindLabels, section) && <FindingSection key={section} kind={section} {...{ item, revision, changed, refreshing }} />}
    {['notes', 'activity'].includes(section) && <CaseHistory key={section} {...{ item, section, revision, changed, refreshing }} />}
  </>;
};

const CasesPage = ({ id }) => {
  const { user, logout } = useAuth();
  const [revision, setRevision] = useState(0);
  const [update, setUpdate] = useState(false);
  const connected = useRef(false);
  const { data, error, loading } = useInvestigationResource(id ? `/api/cases/${id}` : null, revision);
  const changed = () => { setUpdate(false); setRevision((value) => value + 1); };
  const connectionStatus = useDashboardSocket(({ type, endpointId }) => {
    const relevant = id ? ['case.changed', 'alert.triage_changed'] : ['case.changed', 'alert.created', 'alert.triage_changed', 'correlation.changed'];
    if (relevant.includes(type) && (!id || data?.endpointId === endpointId)) setUpdate(true);
  }, () => {
    if (connected.current) setUpdate(true);
    connected.current = true;
  });
  return <DashboardLayout user={user} onLogout={logout} connectionStatus={connectionStatus} title={id ? 'Investigation case' : 'Investigation cases'}>
    <section className="endpoint-panel investigation-details" aria-label={id ? 'Case details' : 'Investigation cases'}>
      <div className="timeline-actions">
        {id && <a href="/cases">All cases</a>}
        <button type="button" onClick={changed}>{id ? 'Refresh case' : 'Refresh cases'}</button>
        {update && <span role="status">Investigation updates may be available.</span>}
      </div>
      {loading && <LoadingState label="Loading investigation case" />}
      {error && <p role="alert">{error}</p>}
      {id ? data && <CaseDetail item={data} refreshing={loading} {...{ revision, changed }} /> : <CaseList revision={revision} />}
    </section>
  </DashboardLayout>;
};

export default CasesPage;
