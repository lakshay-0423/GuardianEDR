const { z } = require('zod');
const { AlertSeverity } = require('@prisma/client');
const { isDeepStrictEqual } = require('node:util');

const families = {
  PROCESS: ['PROCESS_STARTED', 'PROCESS_TERMINATED'],
  NETWORK: ['NETWORK_CONNECTION_OBSERVED'],
  WINDOWS_SECURITY: ['SECURITY_EVENT_OBSERVED'],
};
const scope = z.strictObject({
  category: z.enum(Object.keys(families)),
  eventType: z.enum(Object.values(families).flat()),
}).refine(({ category, eventType }) => families[category].includes(eventType), 'Event type must belong to its category');
const rationale = (max) => z.string().max(max).trim().min(1).refine((value) => !value.includes('\0'));
const definition = z.strictObject({
  key: z.string().regex(/^builtin\.[a-z0-9][a-z0-9.-]{0,91}$/),
  version: z.number().int().min(1).max(2147483647),
  anchor: scope,
  candidate: scope,
  relationship: z.enum(['POSSIBLY_SAME_PROCESS_INSTANCE', 'POSSIBLE_PARENT_CHILD', 'SHARED_EXECUTABLE_NAME']),
  windowMs: z.number().int().min(1).max(30000),
  maxCandidates: z.number().int().min(1).max(64),
  maxEvidenceBytes: z.number().int().min(256).max(1024),
  severity: z.enum(AlertSeverity),
  confidence: z.literal('LOW'),
  severityRationale: rationale(500),
  confidenceRationale: rationale(500),
  limitations: rationale(1000),
  investigationGuidance: rationale(1000).nullable().default(null),
});

const prepareCorrelationRule = (input) => {
  const { key, anchor, candidate, ...row } = definition.parse(input);
  return { key, row: { ...row, anchorCategory: anchor.category, anchorType: anchor.eventType,
    candidateCategory: candidate.category, candidateType: candidate.eventType } };
};

const canonicalEvidence = (left, right) => {
  const ids = [z.uuid().parse(left).toLowerCase(), z.uuid().parse(right).toLowerCase()].sort();
  if (ids[0] === ids[1]) throw new RangeError('Correlation evidence requires two distinct Events');
  return { firstEventId: ids[0], secondEventId: ids[1] };
};

const validatePersistedRule = ({ id, ruleId, createdAt, rule, anchorCategory, anchorType,
  candidateCategory, candidateType, ...data }) => {
  const { key, row } = prepareCorrelationRule({
    ...data, key: rule?.key, anchor: { category: anchorCategory, eventType: anchorType },
    candidate: { category: candidateCategory, eventType: candidateType },
  });
  return { ...row, id: z.uuid().parse(id), key };
};

const registerCorrelationRule = (db, input) => {
  const { key, row } = prepareCorrelationRule(input);
  return db.$transaction(async (tx) => {
    await tx.correlationRule.createMany({ data: { key }, skipDuplicates: true });
    const rule = await tx.correlationRule.findUniqueOrThrow({ where: { key }, select: { id: true } });
    await tx.correlationRuleVersion.createMany({ data: { ...row, ruleId: rule.id }, skipDuplicates: true });
    const existing = await tx.correlationRuleVersion.findUniqueOrThrow({
      where: { ruleId_version: { ruleId: rule.id, version: row.version } },
    });
    const { id, ruleId, createdAt, ...values } = existing;
    if (!isDeepStrictEqual(values, row)) throw new Error('Correlation rule version already exists with different content');
    return { id, ruleId, createdAt, ...values };
  });
};

module.exports = { prepareCorrelationRule, canonicalEvidence, validatePersistedRule, registerCorrelationRule };
