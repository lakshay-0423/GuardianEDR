const { spawnSync } = require('node:child_process');
const { readdirSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const windows = process.platform === 'win32';
const backend = path.join(root, 'backend');
const frontend = path.join(root, 'frontend');

const run = (label, executable, args, cwd = root, extra = {}, timeout = 240000) => {
  console.log(`\n[${label}]`);
  const start = Date.now();
  const result = spawnSync(executable, args, { cwd, stdio: 'inherit', env: { ...process.env, ...extra }, timeout });
  const status = result.status ?? 1;
  console.log(`[${label}] exit ${status} in ${Date.now() - start}ms`);
  if (status) throw Object.assign(new Error(`${label} failed`), { exitCode: status });
};
const node = (label, args, cwd, env, timeout) => run(label, process.execPath, args, cwd, env, timeout);
const npm = (label, args, cwd, env, timeout) => windows
  ? node(label, [path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args], cwd, env, timeout)
  : run(label, 'npm', args, cwd, env, timeout);
const prisma = (action) => node(`Prisma ${action}`, ['node_modules/prisma/build/index.js', action], backend,
  { DATABASE_URL: 'postgresql://fixture@127.0.0.1:1/schema_validation' });
const buildBackend = () => {
  for (const directory of ['src', 'test']) {
    const files = readdirSync(path.join(backend, directory), { recursive: true }).filter((file) => file.endsWith('.js'));
    for (const file of files) {
      const result = spawnSync(process.execPath, ['--check', path.join(backend, directory, file)], { stdio: 'inherit' });
      if (result.status !== 0) throw new Error('Backend syntax check failed');
    }
  }
  prisma('validate');
  prisma('generate');
};
const buildFrontend = () => {
  npm('Frontend lint', ['run', 'lint'], frontend);
  npm('Frontend build', ['run', 'build'], frontend);
};
const unit = () => npm('Backend unit', ['test'], backend);
const frontendTests = () => npm('Frontend logic and components', ['test'], frontend);
const agentProject = 'agent.tests/Guardian.Agent.EnrollmentTests.csproj';
const buildAgent = () => {
  run('Agent restore', 'dotnet', ['restore', agentProject]);
  run('Agent build', 'dotnet', ['build', agentProject, '--no-restore']);
};
const agent = () => {
  if (!windows) throw new Error('Windows is required for the real DPAPI checks');
  buildAgent();
  run('Agent tests (Windows DPAPI)', 'dotnet', ['run', '--project', agentProject, '--no-build'], root,
    { GUARDIAN_WINDOWS_COLLECTOR_TESTS: '0' });
};
const collectorAgent = (label, filter) =>
  run(label, 'dotnet', ['run', '--project', 'agent.tests', '--no-build', '--', '--filter', filter],
    root, { GUARDIAN_WINDOWS_COLLECTOR_TESTS: '1' });
const nativeWmi = () => collectorAgent('Native WMI process tracing', 'WMI process tracing');
const integration = async (commands) => {
  const { provisionFixtures } = require('../backend/test/provisionFixtures');
  for (const [label, script, variables, timeout] of commands) {
    await provisionFixtures(variables, (environment) => npm(label, ['run', script], backend, environment, timeout));
    if (process.exitCode) throw new Error('Fixture cleanup failed');
  }
};
const enrollment = ['Enrollment and historical upgrade', 'test:integration', ['GUARDIAN_ENROLLMENT_TEST_DATABASE_URL', 'GUARDIAN_ENROLLMENT_UPGRADE_DATABASE_URL']];
const rest = ['REST authorization', 'test:authorization', ['GUARDIAN_AUTHORIZATION_TEST_DATABASE_URL']];
const socket = ['WebSockets and populated session upgrade', 'test:websocket', ['GUARDIAN_SOCKET_TEST_DATABASE_URL', 'GUARDIAN_SOCKET_UPGRADE_DATABASE_URL']];
const browser = ['Real Chromium dashboard', 'test:browser', ['GUARDIAN_BROWSER_TEST_DATABASE_URL']];
const connectivity = ['Windows agent end-to-end', 'test:connectivity', ['GUARDIAN_CONNECTIVITY_TEST_DATABASE_URL']];
const collectors = ['Windows collector delivery', 'test:collectors', ['GUARDIAN_CONNECTIVITY_TEST_DATABASE_URL'], 450000];
const detection = ['Detection integrity and historical upgrade', 'test:detection', [
  'GUARDIAN_DETECTION_TEST_DATABASE_URL', 'GUARDIAN_DETECTION_UPGRADE_DATABASE_URL',
  'GUARDIAN_DETECTION_INCONSISTENT_DATABASE_URL',
]];
const detectionScheduling = ['Detection scheduling and crash recovery', 'test:detection-scheduling', [
  'GUARDIAN_DETECTION_SCHEDULING_TEST_DATABASE_URL',
]];
const correlation = ['Correlation schema and populated upgrade', 'test:correlation-schema', [
  'GUARDIAN_CORRELATION_TEST_DATABASE_URL', 'GUARDIAN_CORRELATION_UPGRADE_DATABASE_URL',
]];
const correlationScheduling = ['Correlation scheduling and recovery', 'test:correlation-scheduling', [
  'GUARDIAN_CORRELATION_SCHEDULING_TEST_DATABASE_URL',
]];
const investigationCases = ['Investigation cases and timelines', 'test:investigation-cases', [
  'GUARDIAN_CASES_TEST_DATABASE_URL', 'GUARDIAN_CASES_UPGRADE_DATABASE_URL',
]];
const telemetryWorkload = async (mode, detectionRun = false, profile) => {
  if (!windows) throw new Error('Telemetry workload verification requires Windows DPAPI');
  if (mode === 'performance') buildFrontend();
  run('Release workload build', 'dotnet', ['build', agentProject, '-c', 'Release']);
  const { provisionFixtures } = require('../backend/test/provisionFixtures');
  await provisionFixtures(['GUARDIAN_PERFORMANCE_TEST_DATABASE_URL'], (environment) =>
    run(`Telemetry ${mode}`, process.execPath, ['backend/test/telemetryPerformance.cjs'], root,
      { ...environment, GUARDIAN_TELEMETRY_WORKLOAD: mode,
        GUARDIAN_DETECTION_WORKLOAD: detectionRun ? '1' : '0', ...(profile && { GUARDIAN_TELEMETRY_PROFILE: profile }) }, 1200000));
};
const detectionMatrix = async () => {
  const { provisionFixtures } = require('../backend/test/provisionFixtures');
  await provisionFixtures(['GUARDIAN_DETECTION_SCHEDULING_TEST_DATABASE_URL'], (environment) =>
    node('Detection performance matrix', ['backend/test/detectionPerformance.cjs'], root, environment, 240000));
};
const modes = {
  'detection:soak': () => telemetryWorkload('performance', true, 'soak'),
  'investigation:soak': () => telemetryWorkload('performance', true, 'investigation'),
  'correlation:performance': async () => {
    process.env.GUARDIAN_INVESTIGATION_PROFILE = '1';
    await integration([correlation, correlationScheduling, investigationCases]);
    await telemetryWorkload('performance', true, 'short');
  },
  'correlation:reliability': async () => {
    if (!process.env.GUARDIAN_PERF_RESTART_DIR) throw new Error('Disposable restart cluster required');
    await integration([correlationScheduling, investigationCases, detectionScheduling]);
    await telemetryWorkload('reliability', true);
  },
  'detection:reliability': async () => { await telemetryWorkload('reliability', true); await integration([detectionScheduling]); },
  'detection:performance': async () => { await detectionMatrix(); await telemetryWorkload('performance', true, 'short'); },
  'telemetry:performance': () => telemetryWorkload('performance'),
  'telemetry:reliability': () => telemetryWorkload('reliability'),
  'telemetry:contracts': () => {
    if (!windows) throw new Error('Generated telemetry contract verification requires Windows DPAPI');
    buildAgent();
    node('Generated cross-family telemetry contracts', ['backend/test/generatedTelemetryContracts.cjs']);
  },
  fast: () => { unit(); frontendTests(); },
  unit,
  frontend: () => { frontendTests(); buildFrontend(); },
  agent,
  build: () => { buildBackend(); buildFrontend(); },
  integration: async () => { buildBackend(); await integration([enrollment, rest, socket]); },
  migrations: async () => { buildBackend(); await integration([enrollment, socket, detection]); },
  detection: async () => { buildBackend(); await integration([detection]); },
  'correlation:schema': async () => { buildBackend(); await integration([correlation]); },
  'correlation:scheduling': async () => { buildBackend(); await integration([correlationScheduling]); },
  'investigation:cases': async () => { buildBackend(); await integration([investigationCases]); },
  'response:delivery': async () => {
    buildBackend();
    buildAgent();
    await integration([['Authenticated health delivery', 'test:response-delivery', ['GUARDIAN_BROWSER_TEST_DATABASE_URL']]]);
  },
  'response:schema': async () => {
    process.env.GUARDIAN_RESPONSE_SCHEMA_TEST = '1';
    buildBackend();
    await integration([investigationCases]);
  },
  'correlation:reconciliation': async () => {
    buildBackend();
    await integration([[correlationScheduling[0], 'test:correlation-reconciliation', correlationScheduling[2]]]);
  },
  'correlation:rules': () => node('Cross-family correlation rule tests', ['--test', 'backend/test/crossFamilyCorrelationRules.unit.test.js']),
  'correlation:evaluator': async () => {
    buildBackend();
    node('Correlation evaluator unit tests', ['--test', 'backend/test/correlationEvaluator.unit.test.js']);
    await integration([correlation]);
  },
  'detection:quality': () => node('Labeled detection quality', ['--test', 'backend/test/detectionQuality.unit.test.js']),
  'correlation:quality': () => node('Labeled correlation quality', ['--test', 'backend/test/correlationQuality.unit.test.js']),
  'detection:scheduling': async () => { buildBackend(); await integration([detectionScheduling]); },
  browser: async () => { buildBackend(); buildFrontend(); await integration([browser]); },
  connectivity: async () => {
    if (!windows) throw new Error('Connectivity verification requires Windows and DPAPI');
    buildBackend(); buildFrontend(); agent();
    await integration([connectivity]);
  },
  collectors: async () => {
    if (!windows) throw new Error('Collector verification requires Windows');
    buildBackend(); buildFrontend(); agent();
    collectorAgent('Real file watcher', 'file collector');
    collectorAgent('Real process snapshot fallback', 'process snapshot fallback');
    await integration([collectors]);
    nativeWmi();
  },
  'collectors:wmi': () => {
    if (!windows) throw new Error('Native WMI verification requires Windows');
    buildAgent();
    nativeWmi();
  },
  'network:collector': () => {
    if (!windows) throw new Error('Native network verification requires Windows');
    buildAgent();
    collectorAgent('Native Windows network collector', 'network collector');
  },
  'security:collector': () => {
    if (!windows) throw new Error('Native Security log verification requires Windows');
    buildAgent();
    collectorAgent('Native Windows Security collector', 'security collector');
  },
  'network:ingestion': async () => {
    if (!windows) throw new Error('Native network delivery verification requires Windows');
    buildBackend(); buildFrontend(); buildAgent();
    process.env.GUARDIAN_NETWORK_FIXTURE = '1';
    await integration([collectors]);
  },
  'detection:native': async () => {
    if (!windows) throw new Error('Native detection verification requires Windows');
    buildBackend(); buildFrontend(); buildAgent();
    process.env.GUARDIAN_NETWORK_FIXTURE = '1';
    process.env.GUARDIAN_DETECTION_NATIVE_FIXTURE = '1';
    await integration([collectors]);
  },
  'correlation:native': async () => {
    if (!windows) throw new Error('Native correlation verification requires Windows');
    buildBackend(); buildFrontend(); buildAgent();
    process.env.GUARDIAN_NETWORK_FIXTURE = '1';
    process.env.GUARDIAN_DETECTION_NATIVE_FIXTURE = '1';
    process.env.GUARDIAN_CORRELATION_NATIVE_FIXTURE = '1';
    await integration([collectors]);
  },
  'security:ingestion': async () => {
    if (!windows) throw new Error('Native Security delivery verification requires Windows');
    buildBackend(); buildFrontend(); buildAgent();
    process.env.GUARDIAN_NETWORK_FIXTURE = '1';
    process.env.GUARDIAN_SECURITY_FIXTURE = '1';
    await integration([collectors]);
  },
  server: async () => { buildBackend(); unit(); await integration([enrollment, rest, socket, detection, detectionScheduling, correlation, correlationScheduling, investigationCases]); },
  'phase6:native': async () => {
    if (!windows || process.env.GUARDIAN_SECURITY_FIXTURE !== '1') {
      throw new Error('Phase 6 native acceptance requires the explicitly authorized Windows Security fixture');
    }
    buildBackend(); buildFrontend(); buildAgent();
    process.env.GUARDIAN_NETWORK_FIXTURE = '1';
    process.env.GUARDIAN_DETECTION_NATIVE_FIXTURE = '1';
    process.env.GUARDIAN_PHASE6_ACCEPTANCE = '1';
    await integration([collectors]);
  },
  'phase7:native': async () => {
    if (!windows || process.env.GUARDIAN_SECURITY_FIXTURE !== '1' || process.env.GUARDIAN_SECURITY_AGENT_UAC !== '1') {
      throw new Error('Requires authorized Windows Security fixture and UAC');
    }
    // Use the binaries built by phase7 before opening the temporary audit window.
    Object.assign(process.env, { GUARDIAN_PHASE6_ACCEPTANCE: '1', GUARDIAN_PHASE7_ACCEPTANCE: '1',
      GUARDIAN_CORRELATION_NATIVE_FIXTURE: '1', GUARDIAN_NETWORK_FIXTURE: '1', GUARDIAN_DETECTION_NATIVE_FIXTURE: '1' });
    await integration([collectors]);
  },
  phase7: async () => {
    await modes.phase6();
    await modes['correlation:quality']();
    console.log('Phase 7 ordinary checks passed. Native acceptance, correlation:reliability, correlation:performance and investigation:soak are separate gates.');
  },
  phase6: async () => {
    await modes.all();
    await modes['detection:quality']();
    await modes['telemetry:contracts']();
    console.log('Phase 6 ordinary checks passed. Run the separate native and performance acceptance commands.');
  },
  all: async () => {
    if (!windows) throw new Error('The general regression suite requires Windows. Use server, frontend and browser separately on Linux.');
    buildBackend(); unit(); frontendTests(); buildFrontend(); agent();
    await integration([enrollment, rest, socket, detection, detectionScheduling, correlation, correlationScheduling, investigationCases, browser]);
  },
};

Promise.resolve().then(() => {
  const action = process.argv[2] ?? 'fast';
  if (!Object.hasOwn(modes, action)) throw new Error(`Expected one of: ${Object.keys(modes).join(', ')}`);
  return modes[action]();
}).catch((error) => {
  console.error(error.message);
  process.exitCode = error.exitCode ?? 1;
});
