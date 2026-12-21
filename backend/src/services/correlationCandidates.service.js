const { z } = require('zod');
const { validatePersistedRule } = require('./correlationRule.service');
const { evaluateCorrelation, response, lifetimeScope, scopeMatches } = require('./correlationEvaluator');
const { limits, prepareObservation } = require('./observationIdentity.service');

const request = z.strictObject({
  ownerId: z.uuid(), endpointId: z.uuid(), anchorEventId: z.uuid(), ruleVersionId: z.uuid(),
});
const projection = { id: true, endpointId: true, category: true, eventType: true, schemaVersion: true,
  source: true, producerEventId: true, occurredAt: true, payload: true };
const readOptions = { select: projection, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }] };

const evaluateOwnedCorrelation = async (db, input) => {
  const parsed = request.safeParse(input);
  if (!parsed.success) return response('EVALUATION_ERROR', 'INVALID_EVALUATION_SCOPE');
  const { ownerId, endpointId, anchorEventId, ruleVersionId } = parsed.data;
  let snapshot;
  try {
    snapshot = await db.$transaction(async (tx) => {
      const owned = { endpointId, endpoint: { is: { ownerId } } };
      const anchor = await tx.event.findFirst({ where: { ...owned, id: anchorEventId }, select: projection });
      if (!anchor) return { error: response('NOT_APPLICABLE', 'ANCHOR_UNAVAILABLE') };
      const persistedRule = await tx.correlationRuleVersion.findUnique({
        where: { id: ruleVersionId }, include: { rule: { select: { key: true } } },
      });
      let rule;
      try { rule = validatePersistedRule(persistedRule); } catch { return { error: response('EVALUATION_ERROR', 'INVALID_RULE') }; }
      if (!scopeMatches(anchor, rule.anchorCategory, rule.anchorType) || !prepareObservation(anchor)) {
        return { persistedRule, anchor, candidates: [], context: [] };
      }
      const range = (windowMs) => ({
        gte: new Date(+anchor.occurredAt - windowMs), lte: new Date(+anchor.occurredAt + windowMs),
      });
      const base = { ...owned, schemaVersion: 1, id: { not: anchor.id } };
      const candidates = await tx.event.findMany({
        ...readOptions, take: rule.maxCandidates + 1,
        where: { ...base, category: rule.candidateCategory, eventType: rule.candidateType, occurredAt: range(rule.windowMs) },
      });
      const candidatesTruncated = candidates.length > rule.maxCandidates;
      const context = candidatesTruncated || !candidates.length || rule.relationship === 'SHARED_EXECUTABLE_NAME'
        ? [] : await tx.event.findMany({
          ...readOptions, take: limits.contextRows + 1,
          where: { ...base, occurredAt: range(rule.windowMs + limits.startPairMs), OR: lifetimeScope },
        });
      return { persistedRule, anchor, candidates: candidates.slice(0, rule.maxCandidates), candidatesTruncated,
        context: context.slice(0, limits.contextRows), contextTruncated: context.length > limits.contextRows };
    }, { isolationLevel: 'RepeatableRead' });
  } catch { return response('EVALUATION_ERROR', 'CANDIDATE_READ_FAILED'); }
  return snapshot.error ?? evaluateCorrelation(snapshot);
};

module.exports = { evaluateOwnedCorrelation };
