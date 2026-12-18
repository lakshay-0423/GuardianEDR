const assert = require('node:assert/strict');
const { test } = require('node:test');
const { detectionRuleSchema, prepareBuiltInRule } = require('../src/validations/detectionRule.validation');
const fixture = require('./detectionRule.fixture');

test('strict declarative rule accepts scoped predicates and projects persistence fields', () => {
  const rule = fixture();
  rule.condition = { operator: 'all', conditions: [
    rule.condition, { operator: 'exists', field: 'parentProcessName' },
    { operator: 'greaterThan', field: 'processId', value: 4 },
  ] };
  assert.deepEqual(detectionRuleSchema.parse(rule), rule);
  const { key, version, category, definition } = prepareBuiltInRule(rule);
  assert.deepEqual({ key, version, category, ...definition }, rule);
});

const invalid = (name, change) => test(name, () => {
  const rule = fixture();
  change(rule);
  assert.equal(detectionRuleSchema.safeParse(rule).success, false);
});

invalid('unsupported operator is rejected', (rule) => { rule.condition.operator = 'regex'; });
invalid('unknown and credential field identifiers are rejected', (rule) => { rule.condition.field = 'accessToken'; });
invalid('category and type scope must agree', (rule) => { rule.eventTypes = ['FILE_CREATED']; });
invalid('source must belong to the scoped contract', (rule) => { rule.sources = ['windows.network']; });
invalid('operator and field type must agree', (rule) => { rule.condition.operator = 'greaterThan'; });
invalid('strict shape rejects unknown properties', (rule) => { rule.condition.script = 'literal'; });
invalid('rule depth is bounded', (rule) => {
  for (let level = 0; level < 5; level++) rule.condition = { operator: 'all', conditions: [rule.condition] };
});
invalid('total condition nodes are bounded', (rule) => {
  const branch = { operator: 'any', conditions: Array.from({ length: 16 }, () => rule.condition) };
  rule.condition = { operator: 'all', conditions: Array.from({ length: 4 }, () => branch) };
});
invalid('oversized operands are rejected', (rule) => { rule.condition.value = 'x'.repeat(256); });
invalid('rule version must be positive', (rule) => { rule.version = 0; });
invalid('prototype traversal is rejected', (rule) => { rule.condition.field = 'constructor.prototype'; });
invalid('literal prototype properties are rejected', (rule) => {
  Object.defineProperty(rule.condition, '__proto__', { value: {}, enumerable: true });
});
invalid('rename-only metadata is rejected for other file events', (rule) => {
  Object.assign(rule, { category: 'FILE', sources: ['windows.filesystemwatcher'],
    eventTypes: ['FILE_CREATED', 'FILE_RENAMED'], evidenceFields: [],
    condition: { operator: 'exists', field: 'previousPath' } });
});
invalid('membership list and values are bounded', (rule) => {
  rule.condition = { operator: 'in', field: 'processId', value: Array.from({ length: 25 }, (_, index) => index + 1) };
});
invalid('rule byte size is bounded independently of node count', (rule) => {
  Object.assign(rule, { category: 'FILE', sources: ['windows.filesystemwatcher'],
    eventTypes: ['FILE_CREATED'], evidenceFields: [],
    condition: { operator: 'all', conditions: Array.from({ length: 6 }, () =>
      ({ operator: 'in', field: 'path', value: Array.from({ length: 8 }, (_, i) => i + 'x'.repeat(500)) })) } });
});
