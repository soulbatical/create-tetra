import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { prepareProject, projectPorts, buildEnvironment, installProjectDependencies, startProject } from '../src/first-run.js';

test('prepares the project using its checked-in commands and AI context', async () => {
  const calls = [];
  const checked = [];
  let output = '';
  await prepareProject('/tmp/fresh-app', {
    environment: { PATH: '/bin', NODE_ENV: 'production' },
    write: (text) => { output += text; },
    checkFile: async (file) => { checked.push(file); },
    run: async (program, args, options) => { calls.push({ program, args, options }); },
    scripts: { 'manifest:compile': 'tetra manifest compile manifests/ --write' },
  });
  assert.deepEqual(checked, [
    '/tmp/fresh-app/AGENTS.md',
    '/tmp/fresh-app/CLAUDE.md',
    '/tmp/fresh-app/package-lock.json',
  ]);
  assert.deepEqual(calls.map(({ program, args }) => [program, args]), [
    ['npm', ['run', 'manifest:compile']],
  ]);
  assert.equal(calls[0].options.cwd, '/tmp/fresh-app');
  assert.equal(calls[0].options.env.NODE_ENV, 'development');
  assert.match(output, /Tetra/);
});

test('missing project context prevents the setup command from running', async () => {
  await assert.rejects(prepareProject('/tmp/fresh-app', {
    checkFile: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
    run: async () => assert.fail('must not run project commands'),
    write: () => {},
    scripts: { 'manifest:compile': 'anything' },
  }), /AGENTS\.md/);
});

test('development environment omits inherited cloud and installer secrets', () => {
  assert.deepEqual(buildEnvironment({
    PATH: '/bin',
    NODE_ENV: 'production',
    PORT: '4444',
    FRONTEND_PORT: '5555',
    SUPABASE_URL: 'https://remote.example.org',
    SUPABASE_SERVICE_ROLE_KEY: 'value',
    NEXT_PUBLIC_SUPABASE_URL: 'https://remote.example.org',
    SUPABASE_ACCESS_TOKEN: 'value',
    NPM_TOKEN: 'value',
    TETRA_DATABASE_PROFILE: 'external',
    npm_config_loglevel: 'silent',
  }), { PATH: '/bin', NODE_ENV: 'development' });
});

test('application ports are different and may not bind a privileged port', () => {
  assert.deepEqual(projectPorts({ PORT: '4150', FRONTEND_PORT: '4151' }), { backend: '4150', frontend: '4151' });
  assert.throws(() => projectPorts({ PORT: '88' }), /PORT/);
  assert.throws(() => projectPorts({ PORT: '4444', FRONTEND_PORT: '4444' }), /verschillende/);
});


test('the browser opens only after the actual project API and frontend respond', async () => {
  const calls = [];
  const child = new EventEmitter();
  await startProject('/tmp/fresh-app', {
    environment: { PATH: '/bin' },
    projectName: 'fresh-app',
    timeout: 1000,
    selectPort: async (port) => port,
    run: (program, args, options) => {
      calls.push([program, args, options.cwd, options.env.PORT]);
      return child;
    },
    check: async (url, options) => {
      calls.push([url, options]);
      return true;
    },
    write: (line) => calls.push(line),
    open: (url) => {
      calls.push(['browser', url]);
      child.emit('exit', 0, null);
    },
  });
  assert.deepEqual(calls.slice(0, 3), [
    ['npm', ['run', 'dev:local'], '/tmp/fresh-app', '3000'],
    ['http://localhost:3000/api/health', { project: 'fresh-app-backend' }],
    ['http://localhost:3001', undefined],
  ]);
  assert.match(calls[3], /Tetra is klaar/);
  assert.deepEqual(calls[4], ['browser', 'http://localhost:3001']);
});

test('early dev server exit never reports a ready app', async () => {
  const child = new EventEmitter();
  await assert.rejects(startProject('/tmp/fresh-app', {
    projectName: 'fresh-app',
    selectPort: async (port) => port,
    run: () => {
      queueMicrotask(() => child.emit('exit', 1, null));
      return child;
    },
    check: async () => false,
    write: () => assert.fail('must not report ready'),
    open: () => assert.fail('must not open a browser'),
  }), /stopte tijdens de start/);
});


test('uses the health payload and route from a real Tetra backend', async (t) => {
  const endpoints = [];
  async function server(handler) {
    const listener = createServer(handler);
    await new Promise((resolve) => listener.listen(0, resolve));
    t.after(() => {
      listener.closeAllConnections();
      listener.close();
    });
    return String(listener.address().port);
  }

  const backend = await server((request, response) => {
    endpoints.push(request.url);
    if (request.url !== '/api/health') {
      response.writeHead(404).end();
      return;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ status: 'ok', project: 'fresh-app-backend' }));
  });
  const frontend = await server((_request, response) => response.end('<html>Hello Tetra</html>'));
  const child = new EventEmitter();
  await startProject('/tmp/fresh-app', {
    timeout: 1_500,
    environment: { PORT: backend, FRONTEND_PORT: frontend },
    projectName: 'fresh-app',
    selectPort: async (port) => port,
    run: () => child,
    write: () => {},
    open() { child.emit('exit', 0, null); },
  });
  assert.deepEqual(endpoints, ['/api/health']);
});


test('resume installs with explicit user config and clean npm settings', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tetra-resume-env-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await writeFile(join(root, 'package-lock.json'), '{}');
  const userConfig = join(tmpdir(), 'tetra-explicit-userconfig');
  let child;
  await installProjectDependencies(root, userConfig, {
    environment: {
      PATH: '/bin',
      npm_config_registry: 'https://registry.example.invalid/',
      Npm_Config_UserConfig: 'inherited',
    },
    write: () => {},
    run: async (program, args, options) => { child = { program, args, options }; },
  });

  assert.equal(child.program, 'npm');
  assert.deepEqual(child.args, ['ci', '--include=dev', '--include=optional']);
  assert.deepEqual(child.options.env, { PATH: '/bin', NODE_ENV: 'development', NPM_CONFIG_USERCONFIG: userConfig });
});
