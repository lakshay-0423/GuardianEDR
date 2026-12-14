const { spawnSync } = require('node:child_process');
const { readdirSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const windows = process.platform === 'win32';
const backend = path.join(root, 'backend');
const frontend = path.join(root, 'frontend');

const run = (label, executable, args, cwd = root, extra = {}) => {
  console.log(`\n[${label}]`);
  const start = Date.now();
  const result = spawnSync(executable, args, { cwd, stdio: 'inherit', env: { ...process.env, ...extra }, timeout: 240000 });
  const status = result.status ?? 1;
  console.log(`[${label}] exit ${status} in ${Date.now() - start}ms`);
  if (status) throw new Error(`${label} failed`);
};
const node = (label, args, cwd, env) => run(label, process.execPath, args, cwd, env);
const npm = (label, args, cwd, env) => windows
  ? node(label, [path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args], cwd, env)
  : run(label, 'npm', args, cwd, env);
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
const agent = () => {
  if (!windows) throw new Error('Windows is required for the real DPAPI checks');
  const project = 'agent.tests/Guardian.Agent.EnrollmentTests.csproj';
  run('Agent restore', 'dotnet', ['restore', project]);
  run('Agent build', 'dotnet', ['build', project, '--no-restore']);
  run('Agent tests (Windows DPAPI)', 'dotnet', ['run', '--project', project, '--no-build']);
};
const integration = async (commands) => {
  const { provisionFixtures } = require('../backend/test/provisionFixtures');
  for (const [label, script, variables] of commands) {
    await provisionFixtures(variables, (environment) => npm(label, ['run', script], backend, environment));
    if (process.exitCode) throw new Error('Fixture cleanup failed');
  }
};
const enrollment = ['Enrollment and historical upgrade', 'test:integration', ['GUARDIAN_ENROLLMENT_TEST_DATABASE_URL', 'GUARDIAN_ENROLLMENT_UPGRADE_DATABASE_URL']];
const rest = ['REST authorization', 'test:authorization', ['GUARDIAN_AUTHORIZATION_TEST_DATABASE_URL']];
const socket = ['WebSockets and populated session upgrade', 'test:websocket', ['GUARDIAN_SOCKET_TEST_DATABASE_URL', 'GUARDIAN_SOCKET_UPGRADE_DATABASE_URL']];
const browser = ['Real Chromium dashboard', 'test:browser', ['GUARDIAN_BROWSER_TEST_DATABASE_URL']];
const connectivity = ['Windows agent end-to-end', 'test:connectivity', ['GUARDIAN_CONNECTIVITY_TEST_DATABASE_URL']];
const modes = {
  fast: () => { unit(); frontendTests(); },
  unit,
  frontend: () => { frontendTests(); buildFrontend(); },
  agent,
  build: () => { buildBackend(); buildFrontend(); },
  integration: async () => { buildBackend(); await integration([enrollment, rest, socket]); },
  migrations: async () => { buildBackend(); await integration([enrollment, socket]); },
  browser: async () => { buildBackend(); buildFrontend(); await integration([browser]); },
  connectivity: async () => {
    if (!windows) throw new Error('Connectivity verification requires Windows and DPAPI');
    buildBackend(); buildFrontend(); agent();
    await integration([connectivity]);
  },
  server: async () => { buildBackend(); unit(); await integration([enrollment, rest, socket]); },
  all: async () => {
    if (!windows) throw new Error('Complete verification requires Windows. Use server, frontend and browser separately on Linux.');
    buildBackend(); unit(); frontendTests(); buildFrontend(); agent();
    await integration([enrollment, rest, socket, browser]);
  },
};

Promise.resolve().then(() => {
  const action = process.argv[2] ?? 'fast';
  if (!Object.hasOwn(modes, action)) throw new Error(`Expected one of: ${Object.keys(modes).join(', ')}`);
  return modes[action]();
}).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
