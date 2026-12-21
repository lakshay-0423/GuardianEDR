const { z } = require('zod');
const { validatePersistedRule } = require('./correlationRule.service');
const { assessPreparedObservationPair, prepareObservation, limits } = require('./observationIdentity.service');

const uuid = z.uuid();
const codes = Object.freeze({
  MATCH: 'MATCH', NO_MATCH: 'NO_MATCH', INDETERMINATE: 'INDETERMINATE',
  NOT_APPLICABLE: 'NOT_APPLICABLE', EVALUATION_ERROR: 'EVALUATION_ERROR',
});
const { MATCH, NO_MATCH, INDETERMINATE, NOT_APPLICABLE, EVALUATION_ERROR } = codes;
const lifetimeScope = [
  { category: 'PROCESS', eventType: 'PROCESS_STARTED' },
  { category: 'PROCESS', eventType: 'PROCESS_TERMINATED' },
  { category: 'WINDOWS_SECURITY', eventType: 'SECURITY_EVENT_OBSERVED' },
];
const scopeMatches = (row, category, type) => row?.category === category && row?.eventType === type;
const response = (outcome, code, details = {}) => ({
  outcome, code, examined: 0, matches: 0, evidence: [], ...details,
});

const classify = (target, assessment, left, right) => {
  if (assessment.explanationCode === 'SAME_PRODUCER_EVENT_REFERENCE') return NOT_APPLICABLE;
  if (target === 'SHARED_EXECUTABLE_NAME') {
    if (!left.name || !right.name) return INDETERMINATE;
    return left.name === right.name && Math.abs(left.time - right.time) <= limits.startPairMs ? MATCH : NO_MATCH;
  }
  if (target === assessment.relationship) return MATCH;
  if (target === 'POSSIBLY_SAME_PROCESS_INSTANCE') {
    return (left.pid && right.pid && left.pid !== right.pid) || assessment.explanationCode === 'CONFLICTING_IMAGE_PATHS'
      ? NO_MATCH : INDETERMINATE;
  }
  if (!left.start || !right.start) return NOT_APPLICABLE;
  const parent = left.time < right.time ? left : right;
  const child = parent === left ? right : left;
  if (parent.time === child.time || !parent.pid || !child.creator || !child.creatorName || !parent.name) return INDETERMINATE;
  return parent.pid !== child.creator || parent.name !== child.creatorName ? NO_MATCH : INDETERMINATE;
};

const scoped = (rows, endpointId) => rows.every((row) => uuid.safeParse(row?.id).success && row.endpointId === endpointId);
const makeEvidence = (anchor, candidate, deltaMs, assessment, outcome, budget) => {
  const core = { anchorId: anchor.id, eventId: candidate.id, sources: [anchor.source, candidate.source], deltaMs,
    outcome, identity: assessment.relationship, strength: assessment.strength, code: assessment.explanationCode };
  const evidence = { ...core, supporting: assessment.supporting, missing: assessment.missing, conflicting: assessment.conflicting };
  const fits = (value) => Buffer.byteLength(JSON.stringify(value)) <= budget;
  if (fits(evidence)) return evidence;
  const shortened = { ...core, detailsOmitted: true };
  return fits(shortened) ? shortened : null;
};

const evaluateCorrelation = ({ persistedRule, anchor, candidates, context, candidatesTruncated = false, contextTruncated = false }) => {
  let rule;
  try { rule = validatePersistedRule(persistedRule); } catch { return response(EVALUATION_ERROR, 'INVALID_RULE'); }
  if (!scopeMatches(anchor, rule.anchorCategory, rule.anchorType)) return response(NOT_APPLICABLE, 'ANCHOR_OUTSIDE_RULE');
  if (!uuid.safeParse(anchor?.endpointId).success || !scoped([anchor], anchor.endpointId)) {
    return response(EVALUATION_ERROR, 'INVALID_ANCHOR_IDENTITY');
  }
  const details = { rule: { id: rule.id, key: rule.key, version: rule.version, relationship: rule.relationship,
    severity: rule.severity, confidence: rule.confidence, limitations: rule.limitations,
    investigationGuidance: rule.investigationGuidance }, endpointId: anchor.endpointId };
  const preparedAnchor = prepareObservation(anchor);
  if (!preparedAnchor) return response(EVALUATION_ERROR, 'INVALID_ANCHOR_OBSERVATION', details);
  if (!Array.isArray(candidates) || !Array.isArray(context)) return response(EVALUATION_ERROR, 'INVALID_CANDIDATE_SET', details);
  if (candidatesTruncated || candidates.length > rule.maxCandidates) {
    return response(INDETERMINATE, 'CANDIDATE_LIMIT_EXCEEDED', { ...details, incomplete: true });
  }
  if (contextTruncated || context.length > limits.contextRows) {
    return response(INDETERMINATE, 'CONTEXT_LIMIT_EXCEEDED', { ...details, incomplete: true });
  }
  if (!scoped(candidates, anchor.endpointId) || !scoped(context, anchor.endpointId)
    || new Set(candidates.map(({ id }) => id)).size !== candidates.length) {
    return response(EVALUATION_ERROR, 'INVALID_OBSERVATION_SCOPE', details);
  }
  const preparedContext = context.map(prepareObservation);
  if (preparedContext.some((row) => !row)) return response(EVALUATION_ERROR, 'INVALID_CONTEXT_OBSERVATION', details);
  const eligible = candidates.filter((row) => row.id !== anchor.id && scopeMatches(row, rule.candidateCategory, rule.candidateType))
    .map((row) => ({ row, parsed: prepareObservation(row) }));
  if (eligible.some(({ parsed }) => !parsed)) return response(EVALUATION_ERROR, 'INVALID_CANDIDATE_OBSERVATION', details);
  const lifetime = new Map(preparedContext.map((row) => [row.id, row]));
  if (rule.relationship !== 'SHARED_EXECUTABLE_NAME') {
    for (const { parsed } of eligible) {
      if (parsed.start || parsed.stop) lifetime.set(parsed.id, parsed);
    }
  }
  if (lifetime.size > limits.contextRows) {
    return response(INDETERMINATE, 'CONTEXT_LIMIT_EXCEEDED', { ...details, incomplete: true });
  }
  const witnesses = [...lifetime.values()];
  const ordered = eligible.filter(({ parsed }) => Math.abs(parsed.time - preparedAnchor.time) <= rule.windowMs)
    .sort((a, b) => a.parsed.time - b.parsed.time || (a.row.id < b.row.id ? -1 : 1));
  if (!ordered.length) return response(INDETERMINATE, 'NO_ELIGIBLE_CANDIDATES', { ...details, incomplete: true });

  let matches = 0;
  let uncertain = false;
  let applicable = false;
  let omitted = 0;
  const evidence = [];
  for (const { row, parsed } of ordered) {
    const assessment = assessPreparedObservationPair(anchor, row, preparedAnchor, parsed, witnesses);
    const outcome = classify(rule.relationship, assessment, preparedAnchor, parsed);
    const entry = makeEvidence(anchor, row, parsed.time - preparedAnchor.time, assessment, outcome, rule.maxEvidenceBytes);
    if (entry) evidence.push(entry);
    else omitted++;
    if (outcome === MATCH && entry) matches++;
    if (outcome === INDETERMINATE || (outcome === MATCH && !entry)) uncertain = true;
    if (outcome !== NOT_APPLICABLE) applicable = true;
  }
  const outcome = matches ? MATCH : uncertain ? INDETERMINATE : applicable ? NO_MATCH : NOT_APPLICABLE;
  return response(outcome, omitted ? 'EVIDENCE_LIMIT' : 'BOUNDED_EVALUATION',
    { ...details, examined: ordered.length, matches, evidence, omitted, incomplete: uncertain || omitted > 0 });
};

module.exports = { evaluateCorrelation, response, lifetimeScope, scopeMatches };
