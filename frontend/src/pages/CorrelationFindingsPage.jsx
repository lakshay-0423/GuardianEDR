import { useRef, useState } from 'react';
import useAuth from '../auth/useAuth';
import DashboardLayout from '../components/DashboardLayout';
import LoadingState from '../components/LoadingState';
import { CasePagination, CreateCaseForm } from '../components/CaseControls';
import { readable, useInvestigationResource } from '../components/caseWorkflow';
import { Facts } from '../components/InvestigationEvidence';
import { utc } from '../components/eventPresentation';
import useDashboardSocket from '../websocket/useDashboardSocket';

const relationships = ['POSSIBLY_SAME_PROCESS_INSTANCE', 'POSSIBLE_PARENT_CHILD', 'SHARED_EXECUTABLE_NAME'];

const CorrelationDetail = ({ row }) => <>
  <h2>{readable(row.relationship)}</h2>
  <p>Correlation records an association between observations. Use the source Events to assess what happened.</p>
  <Facts values={ [
    ['Finding ID', row.id], ['Rule', row.rule.rule.key], ['Rule version', row.rule.version], ['Rule version ID', row.rule.id],
    ['Evaluation (UTC)', utc(row.evaluatedAt)], ['Severity', row.rule.severity], ['Confidence', row.rule.confidence],
    ['Severity rationale', row.rule.severityRationale], ['Confidence rationale', row.rule.confidenceRationale],
  ] } />
  {row.coverage?.incomplete && <p>Some observations could not be assessed conclusively. This finding covers only the evidence shown.</p>}
  <div className="investigation-links">
    <a href={`/investigation/endpoints/${row.endpoint.id}`}>Open endpoint {row.endpoint.hostname}</a>
  </div>
  <h3>Supporting observations</h3>
  <div className="table-wrapper"><table>
    <thead><tr><th scope="col">Event</th><th scope="col">Source</th><th scope="col">Occurrence (UTC)</th><th scope="col">Ingestion (UTC)</th></tr></thead>
    <tbody>{[row.first, row.second].map((event) => <tr key={event.id}>
      <td><a href={`/investigation/events/${event.id}`}>{event.category} · {event.eventType}</a></td>
      <td>{event.source ?? 'Unavailable'}</td><td>{utc(event.occurredAt)}</td><td>{utc(event.createdAt)}</td>
    </tr>)}</tbody>
  </table></div>
  <h3>Relationship evidence</h3>
  <Facts values={ [
    ['Assessment', row.evidence?.identity], ['Identity strength', row.evidence?.strength], ['Evaluation reason', row.evidence?.code],
    ['Occurrence difference (ms, candidate minus anchor)', row.evidence?.deltaMs],
    ['Supporting fields', row.evidence?.supporting], ['Missing metadata', row.evidence?.missing], ['Conflicting fields', row.evidence?.conflicting],
    ['Candidate coverage', row.coverage ? (row.coverage.incomplete ? 'Incomplete' : 'Within the configured evaluation bounds') : 'Unavailable'],
    ['Omitted evidence entries', row.coverage?.omitted],
  ] } />
  {row.evidence?.detailsOmitted && <p>The evidence budget omitted condition details.</p>}
  <h3>Known limitations</h3><p>{row.rule.limitations}</p>
  {row.rule.investigationGuidance && <><h3>Investigation guidance</h3><p>{row.rule.investigationGuidance}</p></>}
  <CreateCaseForm endpointId={row.endpointId} finding={{ kind: 'CORRELATION_FINDING', findingId: row.id }} />
</>;

const CorrelationFindingsPage = ({ id }) => {
  const { user, logout } = useAuth();
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState('');
  const [revision, setRevision] = useState(0);
  const [update, setUpdate] = useState(false);
  const connected = useRef(false);
  const { data, error, loading } = useInvestigationResource(id ? `/api/correlation-findings/${id}`
    : `/api/correlation-findings?page=${page}&${filters}`, revision);
  const connectionStatus = useDashboardSocket(({ type, endpointId }) => {
    if (type === 'correlation.changed' && (!id || data?.endpointId === endpointId)) setUpdate(true);
  }, () => {
    if (connected.current) setUpdate(true);
    connected.current = true;
  });
  return <DashboardLayout user={user} onLogout={logout} connectionStatus={connectionStatus} title="Correlation findings">
    <section className="endpoint-panel investigation-details" aria-label="Correlation findings">
      {!id && <p>Evaluations that reach a candidate limit can finish without a finding. This list shows recorded associations.</p>}
      {!id && <form className="investigation-filters" onSubmit={(event) => {
        event.preventDefault();
        const params = new URLSearchParams();
        for (const [key, value] of new FormData(event.currentTarget)) if (value.trim()) params.set(key, value.trim());
        setFilters(params.toString());
        setPage(1);
      }}>
        <label>Endpoint ID<input name="endpointId" maxLength={36} /></label>
        <div><label htmlFor="correlation-relationship">Relationship</label>
        <select id="correlation-relationship" name="relationship"><option value="">All relationships</option>
          {relationships.map((value) => <option value={value} key={value}>{readable(value)}</option>)}
        </select></div>
        <button type="submit">Apply filters</button>
      </form>}
      <div className="timeline-actions">
        {id && <a href="/correlation-findings">All correlation findings</a>}
        <button type="button" onClick={() => { setUpdate(false); setRevision(revision + 1); }}>Refresh findings</button>
        {update && <span role="status">New correlation activity may be available.</span>}
      </div>
      {loading && <LoadingState label="Loading correlation findings" />}
      {error && <p role="alert">{error}</p>}
      {data && (id ? <CorrelationDetail row={data} /> : <>
        {data.entries.length > 0 ? <div className="table-wrapper"><table>
          <thead><tr><th scope="col">Rule</th><th scope="col">Endpoint</th><th scope="col">Relationship</th>
            <th scope="col">Evaluation (UTC)</th><th scope="col">Severity</th><th scope="col">Confidence</th></tr></thead>
          <tbody>{data.entries.map((row) => <tr key={row.id}>
            <td><a href={`/correlation-findings/${row.id}`}>{row.rule.rule.key} v{row.rule.version}</a></td>
            <td>{row.endpoint.hostname}</td><td>{readable(row.relationship)}</td><td>{utc(row.evaluatedAt)}</td>
            <td>{row.rule.severity}</td><td>{row.rule.confidence}</td>
          </tr>)}</tbody>
        </table></div> : <p>No correlation findings match these filters.</p>}
        <CasePagination {...{ page, loading, setPage }} hasMore={data.hasMore} />
      </>)}
    </section>
  </DashboardLayout>;
};

export default CorrelationFindingsPage;
