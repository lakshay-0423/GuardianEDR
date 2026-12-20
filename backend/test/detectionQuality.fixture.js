const { buildProcessRule } = require('../src/services/processDetectionRules');
const { buildFileRule } = require('../src/services/fileDetectionRules');
const { buildNetworkRule } = require('../src/services/networkDetectionRules');
const { buildSecurityRule } = require('../src/services/securityDetectionRules');
const fixtures = require('./fixtures/telemetry-v1.json');

const path = 'C:\\Fixture\\marker.exe';
const previousPath = 'C:\\Fixture\\marker.tmp';
const provenance = 'Synthetic policy';
const patterns = [
  [buildProcessRule, { pattern: 'basename', basenames: ['fixture.exe'] }, fixtures.process, {}, 'LOW'],
  [buildProcessRule, { pattern: 'image-path', imagePath: path }, fixtures.process, { executablePath: path }, 'MEDIUM'],
  [buildProcessRule, { pattern: 'parent-child', parent: 'launcher.exe', child: 'fixture.exe' }, fixtures.process, { parentProcessName: 'launcher.exe' }, 'LOW'],
  [buildFileRule, { pattern: 'created-name', fileName: 'marker.exe' }, { ...fixtures.file, eventType: 'FILE_CREATED' }, { path, fileName: 'marker.exe', extension: '.exe', previousPath: null }, 'LOW'],
  [buildFileRule, { pattern: 'protected-path', path }, { ...fixtures.file, eventType: 'FILE_MODIFIED' }, { path, fileName: 'marker.exe', extension: '.exe', previousPath: null }, 'MEDIUM'],
  [buildFileRule, { pattern: 'rename-pair', path, previousPath }, fixtures.file, { path, previousPath, fileName: 'marker.exe', extension: '.exe' }, 'MEDIUM'],
  [buildNetworkRule, { pattern: 'remote-ip', address: '::1', provenance }, fixtures.network, {
    protocol: 'TCP', observationKind: 'TCP_CONNECTION', remoteAddress: '::1', remotePort: 443, state: 'Established',
  }, 'LOW'],
  [buildNetworkRule, { pattern: 'listener', address: 'fe80::1%12', provenance }, fixtures.network, {
    protocol: 'TCP', observationKind: 'TCP_LISTENER', state: 'Listen',
  }, 'MEDIUM'],
  [buildNetworkRule, { pattern: 'process-binding', address: 'fe80::1%12', localPort: 5353, processName: 'fixture.exe', protocol: 'UDP', provenance },
    fixtures.network, { processName: 'fixture.exe' }, 'MEDIUM'],
  [buildSecurityRule, { pattern: 'basename', basenames: ['fixture.exe'] }, fixtures.security, {}, 'LOW'],
  [buildSecurityRule, { pattern: 'creator-child', creator: 'fixture-parent.exe', child: 'fixture.exe' }, fixtures.security, {}, 'LOW'],
];

module.exports = { patterns };
