const { explanationPolicy } = require('./ruleExplanationPolicy');
const { z } = require('zod');
const { ruleIdentity: scope, windowsName: basename, windowsPath: absoluteImage, equals, registerBuiltInRule } = require('./builtInRuleRegistry');

const configuration = z.discriminatedUnion('pattern', [
  z.strictObject({ ...scope, pattern: z.literal('basename'),
    basenames: z.array(basename).min(1).max(8).refine((names) => new Set(names).size === names.length) }),
  z.strictObject({ ...scope, pattern: z.literal('image-path'), imagePath: absoluteImage }),
  z.strictObject({ ...scope, pattern: z.literal('parent-child'), parent: basename, child: basename }),
]);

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
    ...explanationPolicy('process', config.pattern, config.version),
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

const registerProcessRule = async (db, input) => registerBuiltInRule(db, buildProcessRule(input));

module.exports = { buildProcessRule, registerProcessRule };
