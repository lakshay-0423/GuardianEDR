const { win32 } = require('node:path');
const { supportsTelemetry, parsePersistedPayload } = require('../validations/telemetry.validation');

const limits = Object.freeze({ startPairMs: 2000, networkAfterStartMs: 5000, lifetimeMs: 30000, contextRows: 64 });
const instant = (value) => value instanceof Date ? +value
  : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) ? Date.parse(value) : NaN;
const executable = (value) => value ? win32.basename(value).toLowerCase().replace(/\.exe$/, '') || null : null;
const reference = ({ id, endpointId, producerEventId, category, source, eventType }) =>
  ({ id, endpointId, producerEventId: producerEventId ?? null, category, source, eventType });

const observation = (event) => {
  const { id, endpointId, schemaVersion, category, eventType, source, occurredAt, payload } = event ?? {};
  if (!id || !endpointId || !supportsTelemetry(schemaVersion, category, eventType, source)) return null;
  const parsed = parsePersistedPayload(schemaVersion, category, eventType, payload);
  const time = instant(occurredAt);
  if (!parsed?.success || !Number.isFinite(time)) return null;
  const data = parsed.data;
  return { id, endpointId, category, source, time, pid: data.processId, name: executable(data.processName),
    path: data.executablePath ? win32.normalize(data.executablePath).toLowerCase() : null,
    creator: data.parentProcessId, creatorName: executable(data.parentProcessName),
    start: eventType === 'PROCESS_STARTED' || category === 'WINDOWS_SECURITY',
    stop: eventType === 'PROCESS_TERMINATED' };
};

const assessPreparedObservationPair = (left, right, a, b, context) => {
  const eventRefs = [left, right].filter(Boolean).map(reference)
    .sort((a, b) => String(a.id) < String(b.id) ? -1 : Number(String(a.id) !== String(b.id)));
  const missing = ['verifiedProcessStartTime', 'bootOrSessionIdentity'];
  const supporting = [];
  const result = (explanationCode, conflicting = [], relationship = 'UNRESOLVED_IDENTITY', strength = 'INSUFFICIENT') =>
    ({ relationship, strength, explanationCode, supporting, conflicting, missing, events: eventRefs });
  if (!a || !b) return result('UNSUPPORTED_OR_INVALID_OBSERVATION');
  if (a.id === b.id) return result('SAME_EVENT_REFERENCE');
  if (a.endpointId !== b.endpointId) return result('DIFFERENT_ENDPOINTS', ['endpointId']);
  if (left.producerEventId && left.producerEventId === right.producerEventId) return result('SAME_PRODUCER_EVENT_REFERENCE');
  supporting.push('endpointId');
  if (a.category === 'FILE' || b.category === 'FILE') {
    missing.push('fileProcessAttribution');
    return result('FILE_PROCESS_ATTRIBUTION_UNAVAILABLE');
  }
  if (!a.pid || !b.pid) missing.push('processId');
  if (!a.name || !b.name) missing.push('executableBasename');
  const span = Math.abs(a.time - b.time);
  const nearby = span <= limits.startPairMs;
  const matchingNames = Boolean(a.name && a.name === b.name);
  if (matchingNames) supporting.push('executableBasename');
  if (!Array.isArray(context) || context.length > limits.contextRows) return result('CANDIDATE_LIMIT_EXCEEDED');
  const candidates = context.filter((row) => row && row.endpointId === a.endpointId && row.id !== a.id && row.id !== b.id);

  if (!a.pid || !b.pid) return result('PROCESS_ID_UNAVAILABLE', [],
    matchingNames && nearby ? 'SHARED_EXECUTABLE_NAME' : 'UNRESOLVED_IDENTITY');
  if (a.pid !== b.pid) {
    const parent = a.time < b.time ? a : b;
    const child = parent === a ? b : a;
    if (child.start && parent.start && child.creator === parent.pid) {
      if (!child.creatorName || !parent.name) {
        missing.push('creatorExecutableBasename');
        return result('CREATOR_NAME_UNAVAILABLE');
      }
      if (child.creatorName !== parent.name) return result('CONFLICTING_CREATOR_NAME', ['creatorExecutableBasename']);
      if (parent.time < child.time && nearby) {
        if (candidates.some((row) => row.pid === parent.pid &&
          ((row.stop && row.time >= parent.time && row.time <= child.time)
            || (row.start && Math.abs(row.time - parent.time) <= limits.startPairMs)))) {
          return result('AMBIGUOUS_CREATOR_LIFETIME', ['candidateLifetime']);
        }
        supporting.push('creatorProcessId', 'creatorExecutableBasename', 'boundedOccurrence');
        return result('PID_NAME_AND_CREATOR_TIMING', [], 'POSSIBLE_PARENT_CHILD', 'LIMITED');
      }
    }
    return result('DIFFERENT_PROCESS_IDS', ['processId'],
      matchingNames && nearby ? 'SHARED_EXECUTABLE_NAME' : 'UNRESOLVED_IDENTITY');
  }
  supporting.push('processId');
  if (a.name && b.name && !matchingNames) return result('CONFLICTING_OR_TRUNCATED_NAMES', ['executableBasename']);
  if (a.path && b.path && a.path !== b.path) return result('CONFLICTING_IMAGE_PATHS', ['executablePath']);
  if (!matchingNames) return result('PID_WITHOUT_CORROBORATION');
  const start = a.start ? a : b.start ? b : null;
  const other = start === a ? b : a;
  const crossSourceStart = a.start && b.start && a.category !== b.category && nearby;
  const sampledNetwork = start && other.category === 'NETWORK' && other.time >= start.time && span <= limits.networkAfterStartMs;
  const orderedStop = start && other.stop && start.source === other.source && start.source === 'windows.wmi'
    && other.time >= start.time && span <= limits.lifetimeMs;
  if (!crossSourceStart && !sampledNetwork && !orderedStop) return result('NO_SUPPORTED_TEMPORAL_PAIR');
  const first = Math.min(a.time, b.time);
  const last = Math.max(a.time, b.time);
  if (candidates.some((row) => row.pid === a.pid && row.stop && row.time >= first && row.time <= last)) {
    return result('INTERVENING_TERMINATION', ['candidateLifetime']);
  }
  if (candidates.some((row) => row.pid === a.pid && row.start
    && row.time >= first - limits.startPairMs && row.time <= last + limits.startPairMs)) {
    return result('MULTIPLE_PLAUSIBLE_STARTS', ['candidateLifetime']);
  }
  supporting.push('boundedOccurrence');
  if (a.path && b.path) supporting.push('executablePath');
  const code = crossSourceStart ? 'CROSS_SOURCE_START_CANDIDATE'
    : sampledNetwork ? 'SAMPLED_NETWORK_OWNER_CANDIDATE' : 'ORDERED_START_STOP_CANDIDATE';
  return result(code, [], 'POSSIBLY_SAME_PROCESS_INSTANCE', 'LIMITED');
};

const assessObservationPair = (left, right, context = []) => assessPreparedObservationPair(
  left, right, observation(left), observation(right),
  Array.isArray(context) && context.length <= limits.contextRows ? context.map(observation) : null,
);

module.exports = { assessObservationPair, assessPreparedObservationPair, prepareObservation: observation, limits };
