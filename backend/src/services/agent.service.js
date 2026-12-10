const { authorizedOperation } = require('./agentCredentials.service');

const recordHeartbeat = (identity, { cpuUsage, memoryUsage, timestamp }) =>
  authorizedOperation(identity, (db, endpointId) => db.endpoint.update({
    where: { id: endpointId },
    data: { cpuUsage, lastSeenAt: timestamp, memoryUsage, status: 'ONLINE' },
    select: { agentId: true, cpuUsage: true, id: true, lastSeenAt: true, memoryUsage: true, status: true },
  }));

const ingestEvent = (identity, { eventType, payload, timestamp }) =>
  authorizedOperation(identity, (db, endpointId) => db.event.create({
    data: { endpointId, eventType, occurredAt: timestamp, payload },
    select: { endpointId: true, eventType: true, id: true, occurredAt: true, payload: true },
  }));

module.exports = { ingestEvent, recordHeartbeat };
