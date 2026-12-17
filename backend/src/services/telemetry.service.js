const { isDeepStrictEqual } = require('node:util');
const HttpError = require('../utils/httpError');
const { authorizedOperation } = require('./agentCredentials.service');
const { eventFields, projectEvent } = require('./eventProjection');

// Only validated producer fields enter this record. The database sets createdAt.
const normalize = (endpointId, input) => ({
  endpointId,
  eventType: input.eventType,
  occurredAt: input.occurredAt ?? input.timestamp,
  payload: input.payload,
  ...(input.eventId && {
    producerEventId: input.eventId,
    schemaVersion: input.schemaVersion,
    category: input.category,
    source: input.source,
  }),
});

const comparablePayload = ({ category, payload }) => category === 'WINDOWS_SECURITY'
  ? { ...payload, observedAt: Date.parse(payload.observedAt) }
  : payload;

const sameContent = (event, data) => event.eventType === data.eventType
  && event.category === data.category && event.source === data.source
  && event.schemaVersion === data.schemaVersion && +event.occurredAt === +data.occurredAt
  && isDeepStrictEqual(comparablePayload(event), comparablePayload(data));

const persistEvent = async (db, endpointId, input) => {
  const data = normalize(endpointId, input);
  if (!data.producerEventId) {
    const event = await db.event.create({ data, select: eventFields });
    return { event: projectEvent(event), duplicate: false };
  }

  const { count } = await db.event.createMany({ data, skipDuplicates: true });
  const event = await db.event.findUniqueOrThrow({
    where: { endpointId_producerEventId: { endpointId, producerEventId: data.producerEventId } },
    select: eventFields,
  });
  if (!sameContent(event, data)) throw new HttpError(409, 'Producer event identity conflicts with an existing event');
  return { event: projectEvent(event), duplicate: count === 0 };
};

const ingestEvent = (identity, input) =>
  authorizedOperation(identity, (db, endpointId) => persistEvent(db, endpointId, input));

const ingestBatch = (identity, events) => authorizedOperation(identity, async (db, endpointId) => {
  const results = [];
  for (const { index, eventId, input, reason } of events) {
    if (reason) {
      results.push({ index, eventId, status: 'rejected', reason });
      continue;
    }
    try {
      const { duplicate } = await persistEvent(db, endpointId, input);
      results.push({ index, eventId, status: duplicate ? 'duplicate' : 'accepted' });
    } catch (error) {
      if (!(error instanceof HttpError) || error.statusCode !== 409) throw error;
      results.push({ index, eventId, status: 'rejected', reason: 'IDENTITY_CONFLICT' });
    }
  }
  return results;
});

module.exports = { ingestEvent, ingestBatch };
