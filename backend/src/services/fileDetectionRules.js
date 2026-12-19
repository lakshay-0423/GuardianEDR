const { explanationPolicy } = require('./ruleExplanationPolicy');
const { z } = require('zod');
const { win32 } = require('node:path');
const { ruleIdentity, windowsName, windowsPath, equals, registerBuiltInRule } = require('./builtInRuleRegistry');

const configuration = z.discriminatedUnion('pattern', [
  z.strictObject({ ...ruleIdentity, pattern: z.literal('created-name'), fileName: windowsName }),
  z.strictObject({ ...ruleIdentity, pattern: z.literal('protected-path'), path: windowsPath }),
  z.strictObject({ ...ruleIdentity, pattern: z.literal('rename-pair'), previousPath: windowsPath, path: windowsPath }),
]);

// The watcher uses .NET Path.GetExtension, including a leading dot in a dotfile.
const watcherExtension = (path) => {
  const name = win32.basename(path);
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot);
};

const buildFileRule = (input) => {
  const config = configuration.parse(input);
  const rule = {
    key: `builtin.file-${config.pattern}.${config.name}`,
    version: config.version,
    ...explanationPolicy('file', config.pattern, config.version),
    grammarVersion: 1,
    category: 'FILE',
    schemaVersions: [1],
    sources: ['windows.filesystemwatcher'],
    severity: 'LOW',
  };

  if (config.pattern === 'created-name') return {
    ...rule, title: 'Configured filename created', description: 'A create observation reported the configured filename.',
    eventTypes: ['FILE_CREATED'], confidence: 'LOW', evidenceFields: ['fileName'],
    condition: equals('fileName', config.fileName),
  };

  if (config.pattern === 'protected-path') return {
    ...rule, title: 'Configured protected path changed', description: 'A modify or delete observation matched the configured policy path.',
    eventTypes: ['FILE_MODIFIED', 'FILE_DELETED'], confidence: 'MEDIUM', evidenceFields: ['path'],
    condition: equals('path', config.path),
  };

  if (config.previousPath === config.path) throw new Error('Rename indicators require distinct source and destination paths');
  return {
    ...rule, title: 'Configured file rename observed', description: 'A rename observation matched the configured source and destination paths.',
    eventTypes: ['FILE_RENAMED'], confidence: 'MEDIUM', evidenceFields: ['previousPath', 'path', 'extension'],
    condition: { operator: 'all', conditions: [
      equals('previousPath', config.previousPath), equals('path', config.path), equals('extension', watcherExtension(config.path)),
    ] },
  };
};

const registerFileRule = async (db, input) => registerBuiltInRule(db, buildFileRule(input));

module.exports = { buildFileRule, registerFileRule };
