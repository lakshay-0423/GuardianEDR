const { z } = require('zod');
const { addressEquals } = require('../utils/networkAddress');
const { isProxy } = require('node:util').types;
const { detectionRuleSchema, nullableRuleFields } = require('../validations/detectionRule.validation');
const { parsePersistedPayload } = require('../validations/telemetry.validation');

const MATCH = 'MATCH';
const NO_MATCH = 'NO_MATCH';
const UNKNOWN = 'INDETERMINATE';
const NA = 'NOT_APPLICABLE';
const ERROR = 'EVALUATION_ERROR';
const policySchema = z.strictObject({
  revisionId: z.uuid(),
  ruleKey: z.string().max(100),
  ruleVersion: z.number().int().positive(),
  enabled: z.boolean(),
});
const metadataSchema = z.object({
  category: z.string().min(1).max(32).nullable(),
  eventType: z.string().min(1).max(100),
  schemaVersion: z.number().int().nullable(),
  source: z.string().min(1).max(64).nullable(),
});
const compare = Object.freeze({
  ipEquals: addressEquals,
  equals: (value, expected) => value === expected,
  notEquals: (value, expected) => value !== expected,
  in: (value, expected) => expected.includes(value),
  exists: () => true,
  greaterThan: (value, expected) => value > expected,
  greaterThanOrEqual: (value, expected) => value >= expected,
  lessThan: (value, expected) => value < expected,
  lessThanOrEqual: (value, expected) => value <= expected,
  contains: (value, expected) => value.includes(expected),
  startsWith: (value, expected) => value.startsWith(expected),
  endsWith: (value, expected) => value.endsWith(expected),
});

const ownValue = (object, key) => {
  const property = Object.getOwnPropertyDescriptor(object, key);
  if (property && !Object.hasOwn(property, 'value')) throw new TypeError('Expected data property');
  return property?.value;
};

const isRecord = (value) => value !== null && typeof value === 'object' && !isProxy(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

const readPayload = (input) => {
  if (!isRecord(input)) return null;
  const keys = Reflect.ownKeys(input);
  if (keys.length > 16) return null;
  const payload = Object.create(null);
  for (const key of keys) {
    if (typeof key !== 'string' || key.length > 64 || ['__proto__', 'constructor', 'prototype'].includes(key)) return null;
    const value = ownValue(input, key);
    if (!(value === null || typeof value === 'boolean' || Number.isFinite(value)
      || (typeof value === 'string' && value.length <= 32767))) return null;
    payload[key] = value;
  }
  return payload;
};

const result = (outcome, explanationCode, rule = null, policyRevisionId = null, evidence = { conditions: [], truncated: false }) =>
  ({ outcome, explanationCode, rule, policyRevisionId, evidence });

const tracer = (allowedFields) => {
  const evidence = { conditions: [], truncated: false };
  let bytes = 0;
  return {
    evidence,
    record: (entry, observed, expected) => {
      if (evidence.conditions.length >= 16) {
        evidence.truncated = true;
        return;
      }
      if (allowedFields.has(entry.field)) {
        const values = {
          ...(observed !== undefined && { observed }),
          ...(expected !== undefined && { expected }),
        };
        if (Buffer.byteLength(JSON.stringify(values)) <= 512) Object.assign(entry, values);
        else evidence.truncated = true;
      }
      const size = Buffer.byteLength(JSON.stringify(entry));
      if (bytes + size > 6000) {
        evidence.truncated = true;
        return;
      }
      evidence.conditions.push(entry);
      bytes += size;
    },
  };
};

const compileCondition = (condition, id = '0') => {
  const { operator, field, value } = condition;
  if (operator === 'all' || operator === 'any') {
    const children = condition.conditions.map((child, index) => compileCondition(child, id + '.' + index));
    const decisive = operator === 'all' ? NO_MATCH : MATCH;
    const fallback = operator === 'all' ? MATCH : NO_MATCH;
    return (payload, trace) => {
      let unknown = false;
      for (const child of children) {
        const outcome = child(payload, trace);
        if (outcome === decisive) return decisive;
        if (outcome === UNKNOWN) unknown = true;
      }
      return unknown ? UNKNOWN : fallback;
    };
  }
  const expected = Array.isArray(value) ? Object.freeze([...value]) : value;
  return (payload, trace) => {
    const observed = ownValue(payload, field);
    const availability = observed === undefined ? 'MISSING' : observed === null ? 'NULL' : 'PRESENT';
    const outcome = availability === 'PRESENT' ? (compare[operator](observed, expected) ? MATCH : NO_MATCH)
      : operator === 'exists' ? NO_MATCH : UNKNOWN;
    trace.record({ conditionId: id, field, operator, availability, outcome }, observed, expected);
    return outcome;
  };
};

const compileRule = (input) => {
  const parsed = detectionRuleSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'INVALID_RULE' };
  const rule = parsed.data;
  const identity = Object.freeze({ key: rule.key, version: rule.version, grammarVersion: rule.grammarVersion });
  const execute = compileCondition(rule.condition);
  const evidenceFields = new Set(rule.evidenceFields);
  const evaluate = (event, effectivePolicy) => {
    let policyRevisionId = null;
    let failure = 'INVALID_POLICY';
    try {
      if (effectivePolicy !== undefined) {
        if (!isRecord(effectivePolicy)) return result(ERROR, failure, identity);
        const policy = policySchema.safeParse(readPayload(effectivePolicy));
        if (!policy.success || policy.data.ruleKey !== identity.key || policy.data.ruleVersion !== identity.version) {
          return result(ERROR, failure, identity);
        }
        policyRevisionId = policy.data.revisionId;
        if (!policy.data.enabled) return result(NA, 'POLICY_DISABLED', identity, policyRevisionId);
      }

      failure = 'INVALID_EVENT';
      if (!isRecord(event)) return result(ERROR, failure, identity, policyRevisionId);
      const metadata = metadataSchema.safeParse(Object.fromEntries(
        ['category', 'eventType', 'schemaVersion', 'source'].map((key) => [key, ownValue(event, key)]),
      ));
      if (!metadata.success) return result(ERROR, failure, identity, policyRevisionId);
      const { category, eventType, schemaVersion, source } = metadata.data;
      if (schemaVersion === null) return result(NA, 'LEGACY_EVENT', identity, policyRevisionId);
      if (category === null || source === null) return result(ERROR, failure, identity, policyRevisionId);
      const scopeFailure = category !== rule.category ? 'CATEGORY_MISMATCH'
        : !rule.schemaVersions.includes(schemaVersion) ? 'SCHEMA_VERSION_MISMATCH'
          : !rule.eventTypes.includes(eventType) ? 'EVENT_TYPE_MISMATCH'
            : !rule.sources.includes(source) ? 'SOURCE_MISMATCH' : null;
      if (scopeFailure) return result(NA, scopeFailure, identity, policyRevisionId);

      const payload = readPayload(ownValue(event, 'payload'));
      if (!payload) return result(ERROR, failure, identity, policyRevisionId);
      // Validate a copy with absent nullable rule fields filled. Evaluate the original availability.
      const validationPayload = { ...payload };
      for (const name of nullableRuleFields(category, eventType)) {
        if (!Object.hasOwn(payload, name)) validationPayload[name] = null;
      }
      if (!parsePersistedPayload(schemaVersion, category, eventType, validationPayload)?.success) {
        return result(ERROR, failure, identity, policyRevisionId);
      }

      failure = 'INTERNAL_EVALUATION_FAILURE';
      const trace = tracer(evidenceFields);
      const outcome = execute(payload, trace);
      const explanation = outcome === MATCH ? 'RULE_CONDITION_MATCH'
        : outcome === NO_MATCH ? 'RULE_CONDITION_NO_MATCH' : 'INSUFFICIENT_FIELD_EVIDENCE';
      return result(outcome, explanation, identity, policyRevisionId, trace.evidence);
    } catch {
      return result(ERROR, failure, identity, policyRevisionId);
    }
  };
  return { ok: true, evaluate };
};

const evaluateRule = (event, rule, policy) => {
  let compiled;
  try {
    compiled = compileRule(rule);
  } catch {
    return result(ERROR, 'INVALID_RULE');
  }
  return compiled.ok ? compiled.evaluate(event, policy) : result(ERROR, compiled.error);
};

module.exports = { compileRule, evaluateRule };
