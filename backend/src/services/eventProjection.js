const { processTypes } = require('../validations/telemetry.validation');

const eventFields = {
  id: true, endpointId: true, producerEventId: true, schemaVersion: true,
  category: true, eventType: true, source: true, occurredAt: true, createdAt: true, payload: true,
};

const toProcessDetails = (payload) => ({
  commandLine: typeof payload?.commandLine === 'string' ? payload.commandLine : null,
  executablePath: typeof payload?.executablePath === 'string' ? payload.executablePath : null,
  id: typeof payload?.processId === 'number' ? payload.processId : null,
  name: typeof payload?.processName === 'string' ? payload.processName : null,
  parentId: typeof payload?.parentProcessId === 'number' ? payload.parentProcessId : null,
  parentName: typeof payload?.parentProcessName === 'string' ? payload.parentProcessName : null,
  username: typeof payload?.username === 'string' ? payload.username : null,
});

const projectEvent = ({ payload, endpoint, ...row }) => ({
  ...row,
  category: row.category ?? (processTypes.includes(row.eventType) ? 'PROCESS' : null),
  ingestedAt: row.createdAt,
  ...(endpoint && { endpoint, timestamp: row.occurredAt }),
  ...((!endpoint || ['FILE', 'NETWORK', 'WINDOWS_SECURITY'].includes(row.category)) && { payload }),
  ...((row.category === 'PROCESS' || (row.category === null && processTypes.includes(row.eventType)))
    && { process: toProcessDetails(payload) }),
});

module.exports = { eventFields, projectEvent };
