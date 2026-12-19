const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const db = require('../config/prisma');
const env = require('../config/env');
const HttpError = require('../utils/httpError');
const { prepareBuiltInRule } = require('../validations/detectionRule.validation');
const { compileRule } = require('./detectionRuleEvaluator');
const { explainMatch } = require('./detectionExplanation');
const { catalogue } = require('./ownerDetectionTemplates');

const notFound = () => new HttpError(404, 'Detection configuration not found');

const resolvePolicy = async (tx, ownerId) => {
  if (!ownerId) return null;
  const [policy] = await tx.$queryRaw`
    SELECT p.id, p.enabled, p.revision, choice.scope,
      (SELECT count(*)::int FROM "DetectionPolicyRule" r WHERE r."policyRevisionId" = p.id AND r.enabled) AS "enabledRules",
      (SELECT count(*)::int FROM "DetectionPolicyRule" r WHERE r."policyRevisionId" = p.id AND r.enabled AND r."createAlert") AS "alertRules"
    FROM (
      SELECT "policyRevisionId", 'OWNER' AS scope, 0 AS priority FROM "OwnerDetectionActivation" WHERE "ownerId" = ${ownerId}::uuid
      UNION ALL
      SELECT "policyRevisionId", 'GLOBAL', 1 FROM "DetectionPolicyActivation" WHERE key = 'global'
      ORDER BY priority LIMIT 1
    ) AS choice JOIN "DetectionPolicyRevision" p ON p.id = choice."policyRevisionId"
  `;
  return policy ?? null;
};

const effective = async (ownerId) => {
  const policy = await resolvePolicy(db, ownerId);
  return {
    ...(policy ? { ...policy, id: policy.scope === 'OWNER' ? policy.id : null } : { scope: 'NONE', id: null }),
    members: policy?.scope === 'OWNER' ? await members(db, policy.id) : [],
    scheduling: env.DETECTION_SCHEDULING_ENABLED ? 'ENABLED' : 'DISABLED',
    worker: env.DETECTION_WORKER_ENABLED ? 'CONFIGURED_HEALTH_UNKNOWN' : 'DISABLED',
  };
};

const paginated = (model, ownerId, { page, limit }, select) => db[model].findMany({
  where: { ownerId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  skip: (page - 1) * limit, take: limit + 1, select,
}).then((rows) => ({ items: rows.slice(0, limit), page, limit, hasMore: rows.length > limit }));
const listRules = (ownerId, page) => paginated('detectionRule', ownerId, page, {
  id: true, key: true, label: true, createdAt: true, versions: { select: {
    id: true, version: true, category: true, definition: true,
  }, orderBy: { version: 'desc' }, take: 1 },
});
const members = (tx, policyRevisionId) => tx.detectionPolicyRule.findMany({
  where: { policyRevisionId }, orderBy: { ruleVersionId: 'asc' },
  select: { ruleVersionId: true, enabled: true, createAlert: true },
});
const listRevisions = (ownerId, page) => paginated('detectionPolicyRevision', ownerId, page, {
  id: true, revision: true, enabled: true, createdAt: true, sealedAt: true,
  rules: { select: { ruleVersionId: true, enabled: true, createAlert: true }, orderBy: { ruleVersionId: 'asc' } },
});
const listAudit = (ownerId, page) => paginated('detectionConfigurationAudit', ownerId, page);

const createRule = async (ownerId, { label, template, indicators }) => {
  const selected = catalogue.get(template);
  if (!selected) throw new HttpError(400, 'Unknown rule template');
  const allowed = new Set(selected.fields.map((field) => field.replace(/\?$/, '')));
  if (Object.keys(indicators).some((field) => !allowed.has(field))) throw new HttpError(400, 'Unexpected indicator field');
  let prepared;
  try {
    prepared = prepareBuiltInRule(selected.build({ ...indicators,
      name: randomUUID(), pattern: selected.pattern, version: 2 }));
  } catch { throw new HttpError(400, 'Invalid indicators for the selected template'); }
  return db.$transaction(async (tx) => {
    const { key, version, category, definition } = prepared;
    const rule = await tx.detectionRule.create({ data: { ownerId, key, label } });
    const record = await tx.detectionRuleVersion.create({ data: { ruleId: rule.id, version, category, definition } });
    await tx.detectionConfigurationAudit.create({ data: {
      ownerId, actorId: ownerId, action: 'RULE_CREATED', ruleIds: [rule.id],
    } });
    return { id: rule.id, key: rule.key, label, versions: [record] };
  });
};

const preview = async (ownerId, { ruleVersionId, event }) => {
  const record = await db.detectionRuleVersion.findFirst({
    where: { id: ruleVersionId, rule: { ownerId } }, include: { rule: { select: { key: true } } },
  });
  if (!record) throw notFound();
  const definition = { ...record.definition, category: record.category, version: record.version, key: record.rule.key };
  const compiled = compileRule(definition);
  if (!compiled.ok) throw new HttpError(409, 'Stored rule cannot be evaluated');
  const result = compiled.evaluate(event);
  return { simulation: true, ...result, severity: definition.severity, confidence: definition.confidence,
    explanation: result.outcome === 'MATCH' ? explainMatch({ ...definition, definition }) : null,
    limitations: definition.explanationPolicy?.limitations };
};

const activate = (ownerId, { expectedRevisionId, requestId, enabled, rules }) => db.$transaction(async (tx) => {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ownerId}::uuid FOR UPDATE`;
  const active = await tx.ownerDetectionActivation.findUnique({ where: { ownerId } });
  const previousId = active?.policyRevisionId ?? null;
  const requested = [...rules].sort((a, b) => a.ruleVersionId.localeCompare(b.ruleVersionId, 'en'));
  const prior = await tx.detectionPolicyRevision.findUnique({ where: { ownerId_requestId: { ownerId, requestId } } });
  if (prior) {
    if (prior.enabled !== enabled || !isDeepStrictEqual(await members(tx, prior.id), requested)) {
      throw new HttpError(409, 'Activation request ID has different content');
    }
    return { id: prior.id, revision: prior.revision, active: previousId === prior.id };
  }
  if (expectedRevisionId !== previousId) throw new HttpError(409, 'Policy changed. Reload before activating.');
  const versions = await tx.detectionRuleVersion.findMany({
    where: { id: { in: requested.map(({ ruleVersionId }) => ruleVersionId) }, rule: { ownerId } },
    select: { id: true, ruleId: true },
  });
  if (versions.length !== requested.length) throw notFound();
  if (new Set(versions.map(({ ruleId }) => ruleId)).size !== versions.length) {
    throw new HttpError(400, 'Select one version per rule');
  }
  const latest = await tx.detectionPolicyRevision.findFirst({ where: { ownerId }, orderBy: { revision: 'desc' } });
  const revision = await tx.detectionPolicyRevision.create({ data: {
    ownerId, requestId, enabled, revision: (latest?.revision ?? 0) + 1,
  } });
  if (requested.length) await tx.detectionPolicyRule.createMany({ data: requested.map((item) => ({
    ...item, policyRevisionId: revision.id, ruleId: versions.find(({ id }) => id === item.ruleVersionId).ruleId,
  })) });
  await tx.detectionPolicyRevision.update({ where: { id: revision.id }, data: { sealedAt: new Date() } });
  await tx.ownerDetectionActivation.upsert({ where: { ownerId }, create: { ownerId, policyRevisionId: revision.id },
    update: { policyRevisionId: revision.id } });
  await tx.detectionConfigurationAudit.create({ data: { ownerId, actorId: ownerId, action: 'POLICY_ACTIVATED',
    previousRevisionId: previousId, newRevisionId: revision.id, ruleIds: versions.map(({ ruleId }) => ruleId) } });
  return { id: revision.id, revision: revision.revision, active: true };
});

module.exports = { resolvePolicy, effective, listRules, listRevisions, listAudit, createRule, preview, activate };
