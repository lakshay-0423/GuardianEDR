const { randomUUID } = require('node:crypto');
const { authorizedOperation } = require('./agentCredentials.service');
const { heartbeatFields, projectEndpointState } = require('./endpointProjection');

const openHeartbeatStream = (identity) => authorizedOperation(identity, async (db, endpointId) => {
  const streamId = randomUUID();
  await db.endpoint.update({
    where: { id: endpointId },
    data: { heartbeatStreamId: streamId, heartbeatStreamSessionId: identity.sessionId, heartbeatSequence: null },
    select: { id: true },
  });
  return { streamId };
});

const recordHeartbeat = (identity, { cpuUsage, memoryUsage, streamId, sequence }) =>
  authorizedOperation(identity, async (db, endpointId) => {
    const where = { id: endpointId };
    const previous = await db.endpoint.findUnique({
      where,
      select: {
        id: true, agentId: true, ...heartbeatFields,
        heartbeatSequence: true, heartbeatStreamId: true, heartbeatStreamSessionId: true,
      },
    });
    const [{ now }] = await db.$queryRaw`SELECT clock_timestamp() AS now`;
    const receivedAt = previous.heartbeatReceivedAt > now ? previous.heartbeatReceivedAt : now;
    const currentStream = streamId !== undefined && streamId === previous.heartbeatStreamId
      && identity.sessionId === previous.heartbeatStreamSessionId;
    const acceptMetrics = currentStream && sequence > (previous.heartbeatSequence ?? 0);
    const endpoint = await db.endpoint.update({
      where,
      data: {
        heartbeatReceivedAt: receivedAt,
        connectivity: 'ONLINE',
        ...(acceptMetrics && { cpuUsage: cpuUsage ?? null, memoryUsage: memoryUsage ?? null, heartbeatSequence: sequence }),
      },
      select: { id: true, agentId: true, ...heartbeatFields },
    });
    return {
      endpoint: projectEndpointState(endpoint),
      publishUpdate: acceptMetrics || previous.connectivity !== 'ONLINE',
      streamCurrent: currentStream,
    };
  });

const ingestEvent = (identity, { eventType, payload, timestamp }) =>
  authorizedOperation(identity, (db, endpointId) => db.event.create({
    data: { endpointId, eventType, occurredAt: timestamp, payload },
    select: { endpointId: true, eventType: true, id: true, occurredAt: true, payload: true },
  }));

module.exports = { ingestEvent, openHeartbeatStream, recordHeartbeat };
