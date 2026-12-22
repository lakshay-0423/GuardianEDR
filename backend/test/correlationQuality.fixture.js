const { id, observation } = require('./correlationEvaluator.fixture');

const process = observation('process', 2000);
const candidate = (family, ms = 0, payload = {}, number = 2001) =>
  observation(family, number, { ms, payload: { processName: 'fixture.exe', ...payload } });
const processEvent = (number, ms, eventType = 'PROCESS_STARTED', payload = {}) =>
  observation('process', number, { ms, eventType, source: 'windows.wmi', payload });
const late = (row, createdAt) => ({ ...row, createdAt: new Date(createdAt) });

// Labels are specified from fixture construction and the reviewed rule contracts.
// The binary label refers to the bounded association predicate, not actual attack activity.
const corpus = [];
const scenario = (pattern, name, outcome, binary, rationale, input, extra = {}) =>
  corpus.push({ pattern, version: 1, name, outcome, binary, rationale, input: { anchor: process, context: [], ...input }, ...extra });
const securityPattern = 'process-security-start';
const networkPattern = 'process-network-sample';

for (const [pattern, family, inside, outside] of [
  [securityPattern, 'security', 2000, 2001], [networkPattern, 'network', 5000, 5001],
]) {
  const sample = (ms, payload = {}, number) => candidate(family, ms, payload, number);
  const add = (name, outcome, binary, reason, input, extra) => scenario(pattern, name, outcome, binary, reason, input, extra);
  add('held benign observation', 'MATCH', true, 'Fixture follows the same PID and basename inside the window.', { candidates: [sample(250)] });
  add('equal time', 'MATCH', true, 'Equal millisecond timestamps satisfy the inclusive window.', { candidates: [sample(0)] });
  add('inclusive upper boundary', 'MATCH', true, 'The rule includes its exact upper boundary.', { candidates: [sample(inside)] });
  add('first outside upper boundary', 'INDETERMINATE', null, 'No eligible sample is available in the configured window.',
    { candidates: [sample(outside)] }, { code: 'NO_ELIGIBLE_CANDIDATES', incomplete: true });
  add('same basename unrelated PID', 'NO_MATCH', false, 'Independent fixture process shares the name but has a distinct PID.',
    { candidates: [sample(250, { processId: 80 })] });
  add('missing verified process birth and boot identity', 'MATCH', true, 'Available data support a possible link only.',
    { candidates: [sample(250)] }, { missing: 'verifiedProcessStartTime' });
  add('unavailable anchor basename', 'INDETERMINATE', null, 'A PID alone does not establish the relationship.',
    { anchor: { ...process, payload: { ...process.payload, processName: null } }, candidates: [sample(250)] },
    { evidenceCode: 'PID_WITHOUT_CORROBORATION', missing: 'executableBasename', incomplete: true });
  add('WMI name truncation', 'INDETERMINATE', null, 'The truncated WMI name cannot establish basename compatibility.',
    { anchor: processEvent(2002, 0, 'PROCESS_STARTED', { processName: 'fixtur' }), candidates: [sample(250)] },
    { evidenceCode: 'CONFLICTING_OR_TRUNCATED_NAMES', incomplete: true });
  add('PID reused after a recorded exit', 'INDETERMINATE', null, 'The same PID was observed terminating between the pair.',
    { candidates: [sample(500)], context: [processEvent(2003, 100, 'PROCESS_TERMINATED')] },
    { evidenceCode: 'INTERVENING_TERMINATION', incomplete: true });
  add('PID reuse with both lifetime witnesses missing', 'MATCH', null,
    'Fixture truth assigns the observations to independently launched processes. An unseen exit and restart leave matching PID, basename, and time metadata.',
    { candidates: [sample(500)] }, { hiddenCollision: true, missing: 'bootOrSessionIdentity' });
  add('multiple plausible starts', 'INDETERMINATE', null, 'The context contains another start for this PID.',
    { candidates: [sample(500)], context: [processEvent(2004, 100)] },
    { evidenceCode: 'MULTIPLE_PLAUSIBLE_STARTS', incomplete: true });
  add('malformed candidate', 'EVALUATION_ERROR', null, 'Persisted payload is missing required fields.',
    { candidates: [{ ...sample(250), payload: {} }] }, { code: 'INVALID_CANDIDATE_OBSERVATION' });
  add('same PID on another endpoint', 'EVALUATION_ERROR', null, 'A pair may only contain observations from a single endpoint.',
    { candidates: [{ ...sample(250), endpointId: id(2999) }] }, { code: 'INVALID_OBSERVATION_SCOPE' });
  add('file anchor out of scope', 'NOT_APPLICABLE', null, 'File watcher does not provide responsible process identity.',
    { anchor: observation('file', 2010), candidates: [sample(250)] }, { code: 'ANCHOR_OUTSIDE_RULE' });
  add('duplicate producer reference', 'NOT_APPLICABLE', null, 'Two rows with one producer identity are not independent observations.',
    { candidates: [{ ...sample(250), producerEventId: process.producerEventId }] },
    { evidenceCode: 'SAME_PRODUCER_EVENT_REFERENCE' });
  add('candidate retrieval saturated', 'INDETERMINATE', null, 'An incomplete candidate set cannot support an exhaustive conclusion.',
    { candidates: [sample(250)], candidatesTruncated: true }, { code: 'CANDIDATE_LIMIT_EXCEEDED', incomplete: true });
  add('lifetime context saturated', 'INDETERMINATE', null, 'Missing lifetime witnesses can mask process reuse.',
    { candidates: [sample(250)], contextTruncated: true }, { code: 'CONTEXT_LIMIT_EXCEEDED', incomplete: true });
  add('out-of-order ingestion and overlapping windows', 'MATCH', true,
    'Occurrence governs assessment. A nearby lookalike PID is independent even when it arrived first.',
    { anchor: late(process, '2025-01-02T03:30:00Z'), candidates: [
      late(sample(500, {}, 2001), '2025-01-02T03:45:00Z'),
      late(sample(100, { processId: 52 }, 2005), '2025-01-02T03:10:00Z'),
    ] }, { matchIds: [id(2001)] });
  add('separate source episode', 'NO_MATCH', false, 'A candidate within the window has a different process instance in the fixture.',
    { candidates: [sample(1250, { processId: 93 })] });
}

scenario(securityPattern, 'inclusive negative boundary', 'MATCH', true,
  'Security and process collectors may observe the same start in either order, including the lower boundary.',
  { candidates: [candidate('security', -2000)] });
scenario(securityPattern, 'different process despite matching creator metadata', 'NO_MATCH', false,
  'The Security record describes a different PID. Creator metadata cannot prove a shared start.',
  { candidates: [candidate('security', 1, { processId: 82 })] });
scenario(securityPattern, 'snapshot delay beyond negative boundary', 'INDETERMINATE', null,
  'The earlier Security occurrence falls outside the configured window.',
  { candidates: [candidate('security', -2001)] }, { code: 'NO_ELIGIBLE_CANDIDATES', incomplete: true });
scenario(networkPattern, 'clock skew places network sample before start', 'INDETERMINATE', null,
  'Earlier samples cannot prove process attribution.', { candidates: [candidate('network', -1)] },
  { evidenceCode: 'NO_SUPPORTED_TEMPORAL_PAIR', incomplete: true });
scenario(networkPattern, 'network PID unavailable', 'INDETERMINATE', null,
  'The collector could not attribute this sample to a PID.', { candidates: [candidate('network', 1, { processId: null, processName: null })] },
  { evidenceCode: 'PROCESS_ID_UNAVAILABLE', incomplete: true });
scenario(networkPattern, 'UDP binding lacks a peer', 'MATCH', true,
  'The fixture binds localhost UDP with a known owner. Process attribution does not establish a remote connection.',
  { candidates: [candidate('network', 1)] }, { evidenceCode: 'SAMPLED_NETWORK_OWNER_CANDIDATE' });
scenario(networkPattern, 'TCP loopback benign collision', 'MATCH', true,
  'A held localhost TCP socket can meet the predicate during ordinary application use.',
  { candidates: [candidate('network', 100, { protocol: 'TCP', observationKind: 'TCP_CONNECTION', state: 'Established', localAddress: '127.0.0.1', addressFamily: 'IPv4',
    remoteAddress: '127.0.0.1', remotePort: 43210 })] }, { evidenceCode: 'SAMPLED_NETWORK_OWNER_CANDIDATE' });

module.exports = { corpus, process, candidate, processEvent };
