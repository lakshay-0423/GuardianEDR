const { z } = require('zod');
const prisma = require('../config/prisma');
const logger = require('../config/logger');
const { getDashboardEndpointFilter } = require('../services/endpointAccess.service');

const eventSchema = z.enum(['endpoint.registered', 'heartbeat.update', 'endpoint.offline', 'alert.created',
  'alert.status_changed', 'alert.triage_changed', 'detection.changed', 'telemetry.changed', 'case.changed', 'correlation.changed']);
const publication = z.object({ type: eventSchema, id: z.uuid() }).strict();
const capacity = 256;
let subscriber;

const publish = (type, id) => subscriber?.({ type, id });

const startPublishing = (connectionManager) => {
  const queue = new Map();
  let draining = false;
  let closed = false;
  const dispatch = async ({ type, id }) => {
    const owners = connectionManager.owners();
    if (!owners.length) return;
    const resolve = async (ownerIds) => {
      const ownerFilter = { OR: ownerIds.map((userId) => getDashboardEndpointFilter(userId)) };
      if (type.startsWith('alert.')) {
        const alert = await prisma.alert.findFirst({
          where: { id, endpoint: { is: ownerFilter } },
          select: { endpoint: { select: { id: true, ownerId: true } } },
        });
        return alert?.endpoint;
      }
      return prisma.endpoint.findFirst({ where: { id, ...ownerFilter }, select: { id: true, ownerId: true } });
    };
    const endpoint = await resolve(owners);
    if (!endpoint || closed) return;
    const message = JSON.stringify({ type, endpointId: endpoint.id, occurredAt: new Date().toISOString() });
    await connectionManager.deliver(endpoint.ownerId, message, async () => (await resolve([endpoint.ownerId]))?.ownerId);
  };
  const drain = async () => {
    draining = true;
    try {
      for (const [key, event] of queue) {
        queue.delete(key);
        try { await dispatch(event); } catch { logger.warn('Dashboard notification delivery failed'); }
      }
    } finally { draining = false; }
  };
  const receive = (input) => {
    const result = publication.safeParse(input);
    if (closed || !result.success) return;
    const key = `${input.type}:${input.id}`;
    if (queue.size >= capacity && !queue.has(key)) return;
    queue.set(key, result.data);
    if (!draining) void drain();
  };
  subscriber = receive;
  return () => {
    closed = true;
    queue.clear();
    if (subscriber === receive) subscriber = undefined;
  };
};

module.exports = { publish, startPublishing };
