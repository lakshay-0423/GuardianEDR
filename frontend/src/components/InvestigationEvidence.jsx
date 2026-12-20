import { utc } from './eventPresentation';

const valueText = (value) => value == null ? 'Unavailable'
  : typeof value === 'string' ? (value === '' ? 'Empty string' : value) : JSON.stringify(value);
export const Facts = ({ values }) => <dl className="investigation-facts">{values.map(([label, value]) => (
  <div key={label}><dt>{label}</dt><dd>{valueText(value)}</dd></div>
))}</dl>;

export const Timeline = ({ event, detection, alert, showAgentObservation = false }) => (
  <Facts values={[
    ['Event occurrence (UTC)', event?.occurredAt && utc(event.occurredAt)],
    ...(showAgentObservation ? [['Agent observation (UTC)', event?.payload?.observedAt && utc(event.payload.observedAt)]] : []),
    ['Backend ingestion (UTC)', (event?.ingestedAt ?? event?.createdAt) && utc(event.ingestedAt ?? event.createdAt)],
    ['Detection evaluation (UTC)', detection?.evaluatedAt && utc(detection.evaluatedAt)],
    ['Alert creation (UTC)', alert?.createdAt && utc(alert.createdAt)],
  ]} />
);

const InvestigationEvidence = ({ detection }) => {
  const { evidence, policyRule, policy } = detection;
  const version = policyRule.ruleVersion;
  const explanation = evidence?.explanation;
  return <>
    <h3>Rule provenance</h3>
    <Facts values={[
      ['Detection ID', detection.id], ['Rule title', version.title], ['Rule key', version.rule.key],
      ['Rule ID', version.rule.id], ['Immutable version', version.version], ['Rule version ID', version.id],
      ['Policy revision', policy.revision], ['Policy revision ID', detection.policyRevisionId],
      ['Policy scope', policy.scope], ['Severity', detection.severity], ['Evidence confidence', detection.confidence],
    ]} />
    <a href="/detection-rules">Open current Detection Rules</a>
    <h3>Evidence</h3>
    <Facts values={[
      ['Observation', explanation?.summary], ['Severity rationale', explanation?.severityRationale],
      ['Confidence rationale', explanation?.confidenceRationale], ['Limitations', explanation?.limitations],
      ['Investigation guidance', explanation?.guidance],
      ...(evidence?.source ? [['Windows event version', evidence.source.eventVersion], ['Windows record ID', evidence.source.recordId]] : []),
    ]} />
    {evidence?.truncated && <p>The evidence budget omitted some values or conditions.</p>}
    {evidence?.conditions?.length ? <div className="table-wrapper">
      <table aria-label="Condition evidence">
        <thead><tr><th>Field</th><th>Operator</th><th>Expected</th><th>Observed</th><th>Result</th></tr></thead>
        <tbody>{evidence.conditions.map((condition) => <tr key={condition.conditionId}>
          <td>{valueText(condition.field)}</td><td>{valueText(condition.operator)}</td>
          <td>{valueText(condition.expected)}</td><td>{valueText(condition.observed)}</td>
          <td>{condition.outcome} ({condition.availability})</td>
        </tr>)}</tbody>
      </table>
    </div> : <p>No condition evidence is available.</p>}
  </>;
};

export default InvestigationEvidence;
