const { buildProcessRule } = require('./processDetectionRules');
const { buildFileRule } = require('./fileDetectionRules');
const { buildNetworkRule } = require('./networkDetectionRules');
const { buildSecurityRule } = require('./securityDetectionRules');

const entries = [
  ['PROCESS', 'basename', 'Executable basename', buildProcessRule, ['basenames']],
  ['PROCESS', 'image-path', 'Executable image path', buildProcessRule, ['imagePath']],
  ['PROCESS', 'parent-child', 'Parent and child executable', buildProcessRule, ['parent', 'child']],
  ['FILE', 'created-name', 'Created filename', buildFileRule, ['fileName']],
  ['FILE', 'protected-path', 'Protected file change', buildFileRule, ['path']],
  ['FILE', 'rename-pair', 'File rename pair', buildFileRule, ['previousPath', 'path']],
  ['NETWORK', 'remote-ip', 'Remote TCP address', buildNetworkRule, ['address', 'remotePort?', 'provenance']],
  ['NETWORK', 'listener', 'TCP listener', buildNetworkRule, ['address', 'localPort?', 'provenance']],
  ['NETWORK', 'process-binding', 'Process socket binding', buildNetworkRule, ['address', 'localPort', 'processName', 'protocol', 'provenance']],
  ['WINDOWS_SECURITY', 'basename', '4688 executable basename', buildSecurityRule, ['basenames']],
  ['WINDOWS_SECURITY', 'creator-child', '4688 creator and child', buildSecurityRule, ['creator', 'child']],
];
const catalogue = new Map(entries.map(([category, pattern, title, build, fields]) => {
  const id = `${category}:${pattern}`;
  return [id, { id, category, pattern, title, build, fields }];
}));
const templates = [...catalogue.values()].map(({ build, pattern, ...entry }) => ({ ...entry, version: 2 }));

module.exports = { catalogue, templates };
