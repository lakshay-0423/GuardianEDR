const { explanationPolicy } = require('./ruleExplanationPolicy');
const { z } = require('zod');
const { ruleIdentity, windowsName, equals, registerBuiltInRule } = require('./builtInRuleRegistry');

const configSchema = z.discriminatedUnion('pattern', [
  z.strictObject({ ...ruleIdentity, pattern: z.literal('basename'),
    basenames: z.array(windowsName).min(1).max(8).refine((names) => new Set(names).size === names.length) }),
  z.strictObject({ ...ruleIdentity, pattern: z.literal('creator-child'), creator: windowsName, child: windowsName }),
]);

const buildSecurityRule = (input) => {
  const config = configSchema.parse(input);
  const basename = config.pattern === 'basename';
  return {
    key: `builtin.security-4688-${config.pattern}.${config.name}`,
    version: config.version,
    ...explanationPolicy('security', config.pattern, config.version),
    grammarVersion: 1,
    category: 'WINDOWS_SECURITY',
    eventTypes: ['SECURITY_EVENT_OBSERVED'],
    schemaVersions: [1],
    sources: ['windows.eventlog.security'],
    title: basename ? 'Configured executable recorded in Windows audit' : 'Configured creator and child recorded in Windows audit',
    description: basename ? 'Windows 4688 reported a configured executable basename.'
      : 'Windows 4688 version 2 reported both configured creator and child names.',
    severity: 'LOW',
    confidence: 'LOW',
    evidenceFields: basename ? ['processName'] : ['parentProcessName', 'processName'],
    condition: { operator: 'all', conditions: [
      equals('eventId', 4688),
      ...(basename ? [{ operator: 'in', field: 'processName', value: config.basenames }] : [
        equals('eventVersion', 2), equals('parentProcessName', config.creator), equals('processName', config.child),
      ]),
    ] },
  };
};

const registerSecurityRule = async (db, input) => registerBuiltInRule(db, buildSecurityRule(input));

module.exports = { buildSecurityRule, registerSecurityRule };
