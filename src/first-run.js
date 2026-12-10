import { execFile, spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { npmEnvironment } from './scaffold.js';

const exec = promisify(execFile);

// The app is the local profile. Keep registry/hosting credentials out of its
// environment even when the installer itself runs from a configured CI shell.
export function buildEnvironment(source) {
  const values = Object.entries(source).filter(([name]) =>
    !/^(?:PORT$|FRONTEND_PORT$|(?:NEXT_PUBLIC_)?SUPABASE_|TETRA_|NPM_TOKEN$|NODE_AUTH_TOKEN$|DOPPLER_|DATABASE_URL$)/i.test(name),
  );
  return npmEnvironment(Object.fromEntries(values), { NODE_ENV: 'development' });
}

export function projectPorts(environment) {
  function port(name, fallback) {
    const value = environment[name] || fallback;
    if (!/^\d{4,5}$/.test(value) || Number(value) < 1024 || Number(value) > 65535) {
      throw new Error(`${name} moet tussen 1024 en 65535 liggen.`);
    }
    return String(Number(value));
  }

  const backend = port('PORT', '3000');
  const frontend = port('FRONTEND_PORT', '3001');
  if (backend === frontend) throw new Error('Gebruik verschillende poorten voor de app en de API.');
  return { backend, frontend };
}

export async function readProject(root) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  } catch (error) {
    throw new Error('Open de map van het Tetra-project om verder te gaan.', { cause: error });
  }
  if (!manifest.devDependencies?.['@soulbatical/tetra-cli'] || typeof manifest.scripts?.['dev:local'] !== 'string') {
    throw new Error('Deze map bevat geen Tetra-project met een lokale ontwikkelomgeving.');
  }
  return manifest;
}

async function requireFile(root, name, checkFile) {
  try {
    await checkFile(join(root, name));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`Het project mist ${name}. De installatie is onvolledig.`, { cause: error });
  }
}

async function runStep(run, command, args, options, failure) {
  try {
    await run(command, args, options);
  } catch (error) {
    const code = error.killed ? 'timeout' : error.code;
    const detail = Number.isInteger(code) || /^(?:E[A-Z]+|timeout)$/.test(code ?? '') ? ` (${code})` : '';
    throw new Error(`${failure}${detail}`);
  }
}

export async function prepareProject(root, {
  environment = process.env,
  write = (value) => process.stdout.write(value),
  checkFile = access,
  run = exec,
  scripts,
} = {}) {
  const commands = scripts ?? (await readProject(root)).scripts;
  for (const name of ['AGENTS.md', 'CLAUDE.md', 'package-lock.json']) {
    await requireFile(root, name, checkFile);
  }
  const compile = typeof commands['app:generate'] === 'string' ? 'app:generate' : 'manifest:compile';
  if (typeof commands[compile] !== 'string') throw new Error('Het Tetra-manifestcommando ontbreekt.');

  write('Tetra-project en AI-context voorbereiden...\n');
  await runStep(
    run, 'npm', ['run', compile],
    { cwd: root, env: buildEnvironment(environment), timeout: 120_000 },
    'Tetra kon het appmanifest niet genereren.',
  );
}

export async function preflightLocal({ run = exec, environment = process.env } = {}) {
  projectPorts(environment);
  if (process.platform === 'win32') {
    throw new Error('Start de lokale Tetra-app vanuit WSL met Docker-integratie, of gebruik --prepare-only.');
  }
  await runStep(run, 'bash', ['--version'], { timeout: 10_000 }, 'Bash is nodig om de lokale Tetra-app te starten.');
  await runStep(run, 'docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 15_000 },
    'Start Docker of installeer Docker voor je platform. Gebruik --prepare-only als je de app hier alleen wilt voorbereiden.');
}

export async function installProjectDependencies(root, userConfig, {
  run = exec,
  environment = process.env,
  write = (value) => process.stdout.write(value),
} = {}) {
  const existingLock = await access(join(root, 'package-lock.json')).then(
    () => true,
    (error) => { if (error.code === 'ENOENT') return false; throw error; },
  );
  const env = {
    ...buildEnvironment(environment),
    NPM_CONFIG_USERCONFIG: userConfig,
  };
  write('Dependencies installeren, dit duurt even...\n');
  await runStep(
    run, 'npm', [existingLock ? 'ci' : 'install', '--include=dev', '--include=optional'],
    { cwd: root, env, timeout: 15 * 60_000, maxBuffer: 8 * 1024 * 1024 },
    'De pakketten konden niet worden geïnstalleerd. Controleer je registrytoegang en probeer --resume opnieuw.',
  );
}

async function availablePort(preferred, excluded = []) {
  function bind(port) {
    return new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(Number(port), () => {
        const { port: bound } = probe.address();
        probe.close(() => resolve(String(bound)));
      });
    });
  }

  if (!excluded.includes(preferred)) {
    try {
      return await bind(preferred);
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  let port;
  do {
    port = await bind(0);
  } while (excluded.includes(port));
  return port;
}

export async function probe(url, { project } = {}) {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(2_000) });
    if (project) {
      if (!response.ok) return false;
      const body = await response.json();
      return body.status === 'ok' && body.project === project;
    }
    await response.body?.cancel();
    return response.ok || (response.status >= 300 && response.status < 400);
  } catch {
    return false;
  }
}

async function waitForApp({ backendUrl, frontendUrl, project, timeout, signal, check }) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const [backend, frontend] = await Promise.all([
      check(backendUrl, { project }),
      check(frontendUrl),
    ]);
    if (backend && frontend) return;
    await delay(500, undefined, { signal });
  }
  throw new Error('De app reageerde niet op tijd. Bekijk de uitvoer van de app en probeer --resume opnieuw.');
}

export async function startProject(root, {
  environment = process.env,
  write = (value) => process.stdout.write(value),
  run = spawn,
  check = probe,
  timeout = 8 * 60_000,
  open,
  projectName,
  selectPort = availablePort,
} = {}) {
  const requested = projectPorts(environment);
  const backend = await selectPort(requested.backend);
  const frontend = await selectPort(requested.frontend, [backend]);
  const frontendUrl = `http://localhost:${frontend}`;
  const backendUrl = `http://localhost:${backend}/api/health`;
  const child = run('npm', ['run', 'dev:local'], {
    cwd: root,
    env: { ...buildEnvironment(environment), PORT: backend, FRONTEND_PORT: frontend },
    stdio: 'inherit',
    detached: true,
  });
  const outcome = new Promise((resolve) => {
    child.once('error', () => resolve({ code: 1 }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const stop = (signal) => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };
  let stopping = false;
  const shutdown = (signal) => {
    stopping = true;
    stop(signal);
  };
  const interrupt = () => shutdown('SIGINT');
  const terminate = () => shutdown('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);

  const controller = new AbortController();
  try {
    const ready = await Promise.race([
      waitForApp({ backendUrl, frontendUrl, project: `${projectName}-backend`, timeout, signal: controller.signal, check })
        .then(() => true),
      outcome.then(() => false),
    ]);
    if (stopping) return;
    if (!ready) {
      throw new Error('De lokale app stopte tijdens de start. Bekijk de uitvoer en probeer --resume opnieuw.');
    }
    write(`\nTetra is klaar. Open ${frontendUrl}\nOpen je AI-assistent in deze projectmap om te bouwen.\n\n`);
    open?.(frontendUrl);
    const result = await outcome;
    if (!stopping && result.code !== 0 && result.signal !== 'SIGINT' && result.signal !== 'SIGTERM') {
      throw new Error('De lokale app is onverwacht gestopt.');
    }
  } catch (error) {
    stop('SIGTERM');
    throw error;
  } finally {
    controller.abort();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}
