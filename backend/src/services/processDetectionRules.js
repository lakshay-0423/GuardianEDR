const { z } = require('zod');
const { isDeepStrictEqual } = require('node:util');
const { prepareBuiltInRule } = require('../validations/detectionRule.validation');

const scope = {
  name: z.string().max(48).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  version: z.number().int().min(1).max(2147483647),
};
const basename = z.string().min(1).max(255).refine((value) =>
  value === value.trim() && !/[\\/:*?"<>|\x00-\x1f]/.test(value) && !/^\.{1,2}$/.test(value));
const absoluteImage = z.string().max(512).refine((value) => {
  if (!/^[a-zA-Z]:\\/.test(value) || /[/:*?"<>|\x00-\x1f]/.test(value.slice(2))) return false;
  return value.slice(3).split('\\').every((segment) =>
    segment.length > 0 && segment === segment.trim() && !segment.endsWith('.'));
}, 'Expected an exact drive-qualified Windows image path with ordinary path segments');
const configuration = z.discriminatedUnion('pattern', [
  z.strictObject({ ...scope, pattern: z.literal('basename'),
    basenames: z.array(basename).min(1).max(8).refine((names) => new Set(names).size === names.length) }),
  z.strictObject({ ...scope, pattern: z.literal('image-path'), imagePath: absoluteImage }),
  z.strictObject({ ...scope, pattern: z.literal('parent-child'), parent: basename, child: basename }),
]);

const equals = (field, value) => ({ operator: 'equals', field, value });
const patterns = {
  basename: {
    title: 'Configured process basename observed',
    description: 'A process start observation reported one of the configured executable basenames.',
    confidence: 'LOW',
    evidenceFields: ['processName'],
    condition: ({ basenames }) => ({ operator: 'in', field: 'processName', value: basenames }),
  },
  'image-path': {
    title: 'Configured executable path observed',
    description: 'A process start observation reported an exact configured executable path.',
    confidence: 'MEDIUM',
    evidenceFields: ['executablePath'],
    condition: ({ imagePath }) => equals('executablePath', imagePath),
  },
  'parent-child': {
    title: 'Configured process parent and child names observed',
    description: 'A process start observation reported both configured names in one payload.',
    confidence: 'LOW',
    evidenceFields: ['parentProcessName', 'processName'],
    condition: ({ parent, child }) => ({ operator: 'all', conditions: [
      equals('parentProcessName', parent), equals('processName', child),
    ] }),
  },
};

const buildProcessRule = (input) => {
  const config = configuration.parse(input);
  const { condition, ...metadata } = patterns[config.pattern];
  return {
    key: `builtin.process-${config.pattern}.${config.name}`,
    version: config.version,
    grammarVersion: 1,
    category: 'PROCESS',
    eventTypes: ['PROCESS_STARTED'],
    schemaVersions: [1],
    sources: ['windows.wmi', 'windows.process_snapshot'],
    severity: 'LOW',
    ...metadata,
    evidenceFields: [...metadata.evidenceFields],
    condition: condition(config),
  };
};

// Registration adds immutable definitions only. Policy activation is a separate operation.
const registerProcessRule = async (db, input) => {
  const { key, version, category, definition } = prepareBuiltInRule(buildProcessRule(input));
  return db.$transaction(async (tx) => {
    await tx.detectionRule.createMany({ data: { key }, skipDuplicates: true });
    const rule = await tx.detectionRule.findUniqueOrThrow({ where: { key }, select: { id: true } });
    const data = { ruleId: rule.id, version, category, definition };
    await tx.detectionRuleVersion.createMany({ data, skipDuplicates: true });
    const existing = await tx.detectionRuleVersion.findUniqueOrThrow({
      where: { ruleId_version: { ruleId: rule.id, version } },
    });
    if (existing.category !== category || !isDeepStrictEqual(existing.definition, definition)) {
      throw new Error('Process rule version already exists with different content');
    }
    return existing;
  });
};

module.exports = { buildProcessRule, registerProcessRule };
