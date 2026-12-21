const { registerCorrelationRule } = require('./correlationRule.service');
const { limits } = require('./observationIdentity.service');

const candidates = Object.freeze({
  'process-security-start': {
    category: 'WINDOWS_SECURITY', eventType: 'SECURITY_EVENT_OBSERVED', windowMs: limits.startPairMs,
    confidenceRationale: 'Matching endpoint PID, basename, and nearby start observations suggest a possible shared creation.',
    limitations: 'No verified boot or process-instance identity. Collector timing, PID reuse, optional fields, and Security audit coverage can affect interpretation.',
    investigationGuidance: 'Inspect the original process Event and Security record separately. Check timestamps and available creator context before attributing either observation to a process instance.',
  },
  'process-network-sample': {
    category: 'NETWORK', eventType: 'NETWORK_CONNECTION_OBSERVED', windowMs: limits.networkAfterStartMs,
    confidenceRationale: 'A sampled PID and matching basename near a start provide limited process attribution.',
    limitations: 'Network sampling can miss brief activity. PID ownership can change. Direction is unknown. UDP bindings have no observed peer.',
    investigationGuidance: 'Review the sampled protocol, kind, state, and available endpoint fields. Look for termination or competing starts before attributing the sample.',
  },
});

const buildCrossFamilyRule = (pattern) => {
  if (!Object.hasOwn(candidates, pattern)) throw new RangeError('Unknown cross-family correlation pattern');
  const { category, eventType, ...config } = candidates[pattern];
  return {
    key: 'builtin.correlation-' + pattern, version: 1,
    anchor: { category: 'PROCESS', eventType: 'PROCESS_STARTED' }, candidate: { category, eventType },
    relationship: 'POSSIBLY_SAME_PROCESS_INSTANCE', maxCandidates: 32, maxEvidenceBytes: 768,
    severity: 'LOW', confidence: 'LOW',
    severityRationale: 'This relationship provides observation context. The matched activity can be ordinary application behavior.',
    ...config,
  };
};

const registerCrossFamilyRule = (db, pattern) => registerCorrelationRule(db, buildCrossFamilyRule(pattern));

module.exports = { buildCrossFamilyRule, registerCrossFamilyRule, patterns: Object.keys(candidates) };
