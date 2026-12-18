const baseRule = require('./detectionRule.fixture');

const conditions = {
  PROCESS: { field: 'processId', operator: 'greaterThanOrEqual', value: 1 },
  FILE: { field: 'path', operator: 'exists' },
  NETWORK: { field: 'localPort', operator: 'greaterThanOrEqual', value: 0 },
  WINDOWS_SECURITY: { field: 'eventId', operator: 'equals', value: 4688 },
};

const ruleFor = ({ category, eventType, source }) => {
  const condition = conditions[category];
  return { ...baseRule(), category, eventTypes: [eventType], sources: [source],
    condition: { ...condition }, evidenceFields: [condition.field] };
};

module.exports = { ruleFor };
