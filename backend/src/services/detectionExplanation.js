const categorySummaries = Object.freeze({
  PROCESS: 'A process observation matched the configured rule.',
  FILE: 'A file activity observation matched the configured rule.',
  NETWORK: 'A sampled network observation matched the configured rule.',
  WINDOWS_SECURITY: 'Windows recorded a process creation audit matching the configured rule.',
});

const explainMatch = ({ category, definition, severity, confidence }) => ({
  templateVersion: 1,
  summary: categorySummaries[category],
  severity,
  confidence,
  ...(definition.explanationPolicy ?? { limitations: 'The historical rule version has no detailed explanation policy.' }),
});

const buildDetectionEvidence = (event, job, ruleVersion, match) => {
  const evidence = {
    ...match.evidence,
    conditions: [...match.evidence.conditions],
    evidenceVersion: 1,
    observation: {
      eventId: event.id, endpointId: event.endpointId, producerEventId: event.producerEventId,
      category: event.category, eventType: event.eventType, source: event.source,
    },
    evaluation: {
      outcome: match.outcome, ruleKey: match.rule.key, ruleVersion: match.rule.version,
      ruleVersionId: ruleVersion.id, policyRevisionId: job.policyRevisionId,
    },
    explanation: explainMatch({ category: event.category, definition: ruleVersion.definition,
      severity: ruleVersion.definition.severity, confidence: ruleVersion.definition.confidence }),
    ...(event.category === 'WINDOWS_SECURITY' && { source: {
      category: event.category, eventType: event.eventType, provider: event.source,
      eventId: event.payload.eventId, eventVersion: event.payload.eventVersion, recordId: event.payload.recordId,
    } }),
  };
  // Reserve space for PostgreSQL's JSONB text formatting under the existing 8 KiB check.
  while (evidence.conditions.length && Buffer.byteLength(JSON.stringify(evidence)) > 7200) {
    evidence.conditions.pop();
    evidence.truncated = true;
  }
  return evidence;
};

module.exports = { buildDetectionEvidence, explainMatch };
