const { Prisma } = require('@prisma/client');
const { z } = require('zod');
const prisma = require('../config/prisma');
const HttpError = require('../utils/httpError');
const { getDashboardEndpointFilter } = require('./endpointAccess.service');
const { processTypes } = require('../validations/telemetry.validation');

const sql = Prisma.sql;
const types = ['EVENT', 'DETECTION', 'ALERT', 'CORRELATION_FINDING', 'CASE_ACTIVITY'];
const categories = ['PROCESS', 'FILE', 'NETWORK', 'WINDOWS_SECURITY'];
const day = 86400000;
const utc = z.iso.datetime({ precision: 3 });
const querySchema = z.strictObject({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  type: z.enum(types).optional(),
  category: z.enum(categories).optional(),
  limit: z.string().regex(/^[1-9]\d?$/).transform(Number).pipe(z.number().max(50)).default(25),
  cursor: z.string().min(1).max(768).regex(/^[A-Za-z0-9_-]+$/).optional(),
});
const cursorSchema = z.strictObject({
  version: z.literal(1), scope: z.enum(['endpoint', 'case']), id: z.uuid(),
  from: utc, to: utc, snapshot: utc, revision: z.number().int().min(0).max(2147483647).nullable(),
  category: z.enum(categories).nullable(), type: z.enum(types).nullable(),
  position: z.strictObject({ at: utc, rank: z.number().int().min(1).max(5), key: z.uuid() }).nullable(),
});
const invalid = () => new HttpError(400, 'Invalid timeline time range or cursor');
const asIso = (value) => new Date(value).toISOString();
const parseCursor = (encoded) => {
  try { return cursorSchema.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))); }
  catch { throw invalid(); }
};

const windowFor = (scope, id, query, revision, now) => {
  const prior = query.cursor && parseCursor(query.cursor);
  const to = query.to ? asIso(query.to) : (prior?.to ?? now);
  const from = query.from ? asIso(query.from) : (prior?.from ?? asIso(Date.parse(to) - day));
  const type = query.type ?? null;
  const category = query.category ?? null;
  const snapshot = prior?.snapshot ?? now;
  const length = Date.parse(to) - Date.parse(from);
  if (length <= 0 || length > day * 30 || snapshot > now
    || (scope === 'endpoint' && ['CASE_ACTIVITY', 'CORRELATION_FINDING'].includes(type))
    || (prior && (prior.scope !== scope || prior.id !== id || prior.from !== from || prior.to !== to
      || prior.type !== type || prior.category !== category
      || (prior.position && (prior.position.at < from || prior.position.at >= to))
      || (scope === 'case' ? prior.revision === null || prior.revision > revision : prior.revision !== null)))) throw invalid();
  return { scope, id, from, to, snapshot, revision: prior?.revision ?? revision, type, category, position: prior?.position ?? null };
};

// A page merges only the first limit + 1 entries from each eligible branch.
const timelineQuery = (endpointId, ownerId, window, limit) => {
  const { scope, id, from, to, snapshot, revision, type, category, position } = window;
  const isCase = scope === 'case';
  const endpoint = sql`${endpointId}::uuid`;
  const caseId = sql`${id}::uuid`;
  const water = sql`${snapshot}::timestamptz`;
  const rows = [];
  const add = (name, timestamp, rank, columns, source, predicate, categoryFilter) => {
    if (type && type !== name) return;
    if (category && !categoryFilter) return;
    rows.push(sql`(SELECT r.id, ${timestamp} AS at, ${rank}::int AS rank, ${columns}
      FROM ${source} WHERE ${predicate}
      AND ${timestamp} >= ${from}::timestamptz AND ${timestamp} < ${to}::timestamptz
      ${category ? sql`AND (${categoryFilter})` : Prisma.empty}
      ${position ? sql`AND (${timestamp}, ${rank}::int, r.id) <
        (${position.at}::timestamptz, ${position.rank}::int, ${position.key}::uuid)` : Prisma.empty}
      ORDER BY ${timestamp} DESC, r.id DESC LIMIT ${limit})`);
  };
  const json = sql`'[]'::jsonb`;
  const cols = (categoryValue, summary, provenance, related = json) =>
    sql`${categoryValue} AS category, ${summary} AS summary, ${provenance} AS provenance, ${related} AS related`;
  const eventScope = isCase ? sql`JOIN supporting s ON s.id = r.id` : Prisma.empty;
  const eventCategory = (alias) => sql`COALESCE(${alias}.category,
    CASE WHEN ${alias}."eventType" IN (${Prisma.join(processTypes)}) THEN 'PROCESS' END)`;
  const directCategory = eventCategory(sql`r`);
  const evidenceCategory = eventCategory(sql`e`);
  add('EVENT', sql`r."occurredAt"`, 1, cols(directCategory, sql`r."eventType"`, sql`jsonb_build_object(
    'source', r.source, 'schemaVersion', r."schemaVersion", 'producerEventId', r."producerEventId",
    'observedAt', CASE WHEN r.category = 'WINDOWS_SECURITY' AND jsonb_typeof(r.payload::jsonb -> 'observedAt') = 'string'
      THEN left(r.payload::jsonb ->> 'observedAt', 40) END, 'ingestedAt', r."createdAt")`,
  isCase ? sql`s.related` : json), sql`"Event" r ${eventScope}`,
  sql`r."endpointId" = ${endpoint} AND r."createdAt" <= ${water}`, sql`${directCategory} = ${category}`);
  const membership = (kind) => isCase ? sql`JOIN facts f ON f.kind = ${kind} AND f.id = r.id` : Prisma.empty;
  const eventRef = (eventId) => sql`CASE WHEN ${eventId} IS NULL THEN ${json}
    ELSE jsonb_build_array(jsonb_build_object('type', 'EVENT', 'id', ${eventId})) END`;
  add('DETECTION', sql`r."evaluatedAt"`, 2, cols(evidenceCategory, sql`'Rule match recorded'::text`,
    sql`jsonb_build_object('ruleVersionId', r."ruleVersionId", 'policyRevisionId', r."policyRevisionId",
      'severity', r.severity, 'confidence', r.confidence)`, eventRef(sql`e.id`)),
  sql`"Detection" r ${membership('DETECTION')} JOIN "Event" e ON e.id = r."eventId" AND e."endpointId" = r."endpointId"`,
  sql`r."endpointId" = ${endpoint} AND r."evaluatedAt" <= ${water}`, sql`${evidenceCategory} = ${category}`);
  add('ALERT', sql`r."createdAt"`, 3, cols(evidenceCategory, sql`r.title`,
    sql`jsonb_build_object('severity', r.severity, 'detectionId', r."detectionId", 'legacy', r."detectionId" IS NULL)`,
    sql`${eventRef(sql`e.id`)} || CASE WHEN r."detectionId" IS NULL THEN ${json} ELSE
      jsonb_build_array(jsonb_build_object('type', 'DETECTION', 'id', r."detectionId")) END`),
  sql`"Alert" r ${membership('ALERT')} LEFT JOIN "Event" e ON e.id = r."sourceEventId" AND e."endpointId" = r."endpointId"`,
  sql`r."endpointId" = ${endpoint} AND r."createdAt" <= ${water}`, sql`${evidenceCategory} = ${category}`);

  if (isCase) {
    add('CORRELATION_FINDING', sql`r."evaluatedAt"`, 4, cols(sql`NULL::text`, sql`'Possible relationship between observations'::text`,
      sql`jsonb_build_object('ruleVersionId', r."ruleVersionId", 'relationship', r.relationship,
        'sourceCategories', jsonb_build_array(e.category, b.category))`,
      sql`${eventRef(sql`e.id`)} || ${eventRef(sql`b.id`)}`),
    sql`"CorrelationFinding" r ${membership('CORRELATION_FINDING')}
      JOIN "Event" e ON e.id = r."firstEventId" AND e."endpointId" = r."endpointId"
      JOIN "Event" b ON b.id = r."secondEventId" AND b."endpointId" = r."endpointId"`,
    sql`r."endpointId" = ${endpoint} AND r."ownerId" = ${ownerId}::uuid AND r."evaluatedAt" <= ${water}`,
    sql`e.category = ${category} OR b.category = ${category}`);
    add('CASE_ACTIVITY', sql`r."occurredAt"`, 5, cols(sql`NULL::text`, sql`r.type::text`,
      sql`jsonb_build_object('actorId', r."actorId", 'revision', r.revision, 'previousStatus', r."previousStatus",
        'status', r.status, 'associationId', r."associationId", 'noteId', r."noteId")`,
      sql`CASE WHEN cf.id IS NULL THEN ${json} ELSE jsonb_build_array(jsonb_build_object(
        'id', COALESCE(cf."alertId", cf."detectionId", cf."correlationId"), 'type', cf.kind)) END`),
    sql`"CaseActivity" r LEFT JOIN "CaseFinding" cf ON cf."caseId" = r."caseId" AND cf.id = r."associationId"`,
    sql`r."caseId" = ${caseId} AND r."actorId" = ${ownerId}::uuid AND r.revision <= ${revision} AND r."occurredAt" <= ${water}`);
  }
  if (!rows.length) return null;

  const facts = isCase ? sql`WITH facts AS (
    SELECT cf.kind::text AS kind, COALESCE(a.id, d.id, c.id) AS id,
      COALESCE(a."sourceEventId", d."eventId", c."firstEventId") AS first,
      c."secondEventId" AS second
    FROM "CaseFinding" cf
    LEFT JOIN "Alert" a ON a.id = cf."alertId" AND a."endpointId" = cf."endpointId"
    LEFT JOIN "Detection" d ON d.id = cf."detectionId" AND d."endpointId" = cf."endpointId"
    LEFT JOIN "CorrelationFinding" c ON c.id = cf."correlationId" AND c."endpointId" = cf."endpointId"
      AND c."ownerId" = ${ownerId}::uuid
    WHERE cf."caseId" = ${caseId} AND cf."endpointId" = ${endpoint} AND cf."linkedRevision" <= ${revision}
      AND (cf."unlinkedRevision" IS NULL OR cf."unlinkedRevision" > ${revision})
  ), supporting AS (
    SELECT item.id, jsonb_agg(jsonb_build_object('type', f.kind, 'id', f.id) ORDER BY f.kind, f.id) AS related
    FROM facts f CROSS JOIN LATERAL (SELECT f.first AS id UNION SELECT f.second) item
    WHERE item.id IS NOT NULL GROUP BY item.id
  )` : Prisma.empty;
  return sql`${facts} SELECT * FROM (${Prisma.join(rows, ' UNION ALL ')}) timeline
    ORDER BY at DESC, rank DESC, id DESC LIMIT ${limit}`;
};

const timestampTypes = ['EVENT_OCCURRENCE', 'DETECTION_EVALUATION', 'ALERT_CREATION', 'CORRELATION_EVALUATION', 'ANALYST_ACTIVITY'];
const timelineEntry = (endpointId, row) => {
  const type = types[row.rank - 1];
  let lateArrival = null;
  if (type === 'EVENT') {
    const { provenance } = row;
    const observed = provenance.observedAt && z.iso.datetime({ offset: true }).safeParse(provenance.observedAt).success;
    provenance.observedAt = observed ? asIso(provenance.observedAt) : null;
    provenance.ingestedAt = asIso(provenance.ingestedAt);
    const delay = Date.parse(provenance.ingestedAt) - +row.at;
    if (provenance.schemaVersion !== null && delay >= 0) lateArrival = delay >= 5 * 60 * 1000;
  }
  return { id: type + ':' + row.id, type, endpointId, source: { type, id: row.id },
    timestamp: row.at, timestampType: timestampTypes[row.rank - 1], category: row.category,
    summary: row.summary, provenance: row.provenance, related: row.related, lateArrival };
};

const getTimeline = (ownerId, scope, id, query) => prisma.$transaction(async (tx) => {
  const endpointFilter = getDashboardEndpointFilter(ownerId);
  const row = scope === 'case'
    ? await tx.investigationCase.findFirst({ where: { id, ownerId, endpoint: { is: endpointFilter } },
      select: { endpointId: true, revision: true, title: true } })
    : await tx.endpoint.findFirst({ where: { id, ...endpointFilter }, select: { id: true, hostname: true } });
  if (!row) throw new HttpError(404, 'Timeline not found');
  const [{ now }] = await tx.$queryRaw`SELECT transaction_timestamp()::timestamptz(3) AS now`;
  const endpointId = row.endpointId ?? row.id;
  const { limit } = query;
  const window = windowFor(scope, id, query, row.revision ?? null, asIso(now));
  const statement = timelineQuery(endpointId, ownerId, window, limit + 1);
  const rows = statement ? await tx.$queryRaw(statement) : [];
  const last = rows.length > limit ? rows[limit - 1] : null;
  const encode = (position) => Buffer.from(JSON.stringify({ version: 1, ...window, position })).toString('base64url');
  const nextCursor = last ? encode({ at: asIso(last.at), rank: last.rank, key: last.id }) : null;
  return { endpointId, title: row.title ?? row.hostname, range: { from: window.from, to: window.to },
    entries: rows.slice(0, limit).map((entry) => timelineEntry(endpointId, entry)), cursor: encode(window.position), nextCursor };
}, { isolationLevel: 'RepeatableRead' });

module.exports = { getTimeline, querySchema, timelineQuery };
