#!/usr/bin/env node
/**
 * One disposable Patchbay instance per verification run: `up`, `doctor <run>`, `down <run>`.
 *
 * A supervisor process owns the server as its child and waits for a stop file. Cleanup therefore never looks a
 * process up by name or by a remembered PID, which another program may have been given since.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const HOME = resolve(process.env.PATCHBAY_VERIFY_DIR || join(tmpdir(), 'patchbay-verify'));
const PLAYWRIGHT = '1.66.1';
/** A forgotten instance ends by itself. */
const MAX_LIFETIME_MS = 2 * 60 * 60_000;
const SELF = fileURLToPath(import.meta.url);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const workOf = (run) => join(run, 'work');

/**
 * What the server and the build inherit. An allow-list, so Google keys, secrets or analytics settings exported in the
 * caller's shell never reach a verification instance.
 */
function cleanEnv(extra = {}) {
  const keep =
    /^(path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir|home|userprofile|localappdata|appdata|lang|lc_all)$/i;
  return { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => keep.test(k))), ...extra };
}

function exec(command, args, options = {}) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.stderr.on('data', (d) => {
      err += d;
    });
    child.on('error', fail);
    child.on('close', (code) =>
      code === 0 ? done(out) : fail(new Error(`${command} ${args.join(' ')} exited ${code}\n${out}${err}`)),
    );
  });
}

/** The commit plus every uncommitted change under the app, so an instance can be told apart from edited sources. */
async function sourceState() {
  const git = (...args) => exec('git', args, { cwd: REPO });
  const paths = ['apps', 'packages', 'showcase', 'package.json', 'pnpm-lock.yaml'];
  const [commit, diff, untracked] = await Promise.all([
    git('rev-parse', 'HEAD'),
    git('diff', 'HEAD', '--', ...paths),
    git('ls-files', '-o', '--exclude-standard', '--', ...paths),
  ]);
  const files = untracked.split('\n').filter(Boolean);
  const hash = createHash('sha256').update(diff);
  for (const file of files) hash.update(file).update(readFileSync(join(REPO, file)));
  const dirty = Boolean(diff || files.length);
  return { commit: commit.trim(), dirty, fingerprint: hash.digest('hex').slice(0, 16) };
}

function freePort() {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.on('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

const playwrightDir = () => join(HOME, 'tools', `playwright-core-${PLAYWRIGHT}`);

/** playwright-core drives an installed Chrome. It stays out of package.json and is shared by later runs. */
async function ensurePlaywright() {
  const dir = playwrightDir();
  const ready = join(dir, 'node_modules', 'playwright-core', 'package.json');
  if (existsSync(ready)) return dir;
  mkdirSync(dir, { recursive: true });
  const args = ['i', '--prefix', dir, '--no-audit', '--no-fund', '--ignore-scripts'];
  // npm is a .cmd file on Windows, which Node starts only through a shell; hence the quotes.
  const win = process.platform === 'win32';
  const list = [...args, `playwright-core@${PLAYWRIGHT}`].map((a) => (win && a.includes(' ') ? `"${a}"` : a));
  if (win) await exec(['npm', ...list].join(' '), [], { shell: true });
  else await exec('npm', list);
  return dir;
}

async function healthy(url) {
  try {
    const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(2000) });
    return res.ok && (await res.json()).ok === true;
  } catch {
    return false;
  }
}

async function up() {
  if (Number(process.versions.node.split('.')[0]) < 24)
    throw new Error(`Node 24 or newer is needed, this is ${process.version}`);
  if (!existsSync(join(REPO, 'apps/web/node_modules/vite')))
    throw new Error(`Dependencies are missing. Run "pnpm install --frozen-lockfile" in ${REPO}`);

  const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
  const run = join(HOME, `${stamp}-${randomBytes(2).toString('hex')}`);
  const work = workOf(run);
  mkdirSync(join(work, 'data'), { recursive: true });
  mkdirSync(join(run, 'evidence'), { recursive: true });
  // Recorded before the build: an edit made while it runs shows up as a stale instance, not as a fresh one.
  const source = await sourceState();

  const dist = join(work, 'dist');
  const vite = join(REPO, 'apps/web/node_modules/vite/bin/vite.js');
  try {
    await Promise.all([
      ensurePlaywright(),
      exec(process.execPath, [vite, 'build', '--outDir', dist, '--emptyOutDir'], {
        cwd: join(REPO, 'apps/web'),
        env: cleanEnv(),
      }),
    ]);
  } catch (error) {
    rmSync(run, { recursive: true, force: true });
    throw error;
  }

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const info = { run, url, port, repo: REPO, source, startedAt: new Date().toISOString() };
  writeFileSync(join(run, 'run.json'), JSON.stringify(info, null, 2));
  const log = openSync(join(work, 'supervisor.log'), 'a');
  spawn(process.execPath, [SELF, 'supervise', run], {
    cwd: REPO,
    env: cleanEnv(),
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
  }).unref();

  for (let i = 0; i < 120; i++) {
    if (existsSync(join(work, 'exited'))) break;
    if (await healthy(url)) {
      const report = await inspect(run);
      if (!report.ok) break;
      console.log(JSON.stringify({ run, url, evidence: join(run, 'evidence') }, null, 2));
      return;
    }
    await sleep(250);
  }
  const serverLog = join(work, 'server.log');
  const tail = existsSync(serverLog) ? readFileSync(serverLog, 'utf8').slice(-3000) : '(no server log)';
  await down(run).catch((e) => console.error(e.message));
  throw new Error(`The server did not become ready.\n${tail}`);
}

/** Runs detached. Ends with the server, on the stop file, or after the maximum lifetime. */
function supervise(run) {
  const work = workOf(run);
  const { url, port } = readJson(join(run, 'run.json'));
  const log = openSync(join(work, 'server.log'), 'a');
  const child = spawn(process.execPath, ['apps/server/src/main.ts'], {
    cwd: REPO,
    windowsHide: true,
    stdio: ['ignore', log, log],
    env: cleanEnv({
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_URL: url,
      DATA_DIR: join(work, 'data'),
      WEB_DIST: join(work, 'dist'),
      OFFLINE: '1',
      DEV_LOGIN: '1',
    }),
  });
  const started = Date.now();
  const timer = setInterval(() => {
    if (existsSync(join(work, 'stop')) || Date.now() - started > MAX_LIFETIME_MS) child.kill();
  }, 200);
  child.on('error', (e) => console.error(e));
  child.on('close', (code, signal) => {
    clearInterval(timer);
    writeFileSync(join(work, 'exited'), JSON.stringify({ code, signal, at: new Date().toISOString() }));
  });
}

/** Read-only: is this instance worth driving? */
export async function inspect(run) {
  const checks = [];
  const check = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail });
  if (!existsSync(join(run, 'run.json'))) {
    check('run folder', false, `${run} has no run.json`);
    return { ok: false, checks };
  }
  const info = readJson(join(run, 'run.json'));
  const work = workOf(run);
  check('same repository', info.repo === REPO, info.repo);
  check(
    'not stopped',
    existsSync(work) && !existsSync(join(work, 'exited')) && !existsSync(join(work, 'stop')),
  );
  const up = await healthy(info.url);
  check('server answers', up, info.url);
  if (up) {
    // The page must load the script built for this run: it proves the port is ours and the build is the one served.
    const entry = /assets\/index-[\w-]+\.js/;
    const built = existsSync(join(work, 'dist/index.html'))
      ? readFileSync(join(work, 'dist/index.html'), 'utf8').match(entry)?.[0]
      : undefined;
    const served = (await (await fetch(info.url)).text()).match(entry)?.[0];
    check('serves the build of this run', built && built === served, served ?? 'no entry script');
    const auth = await (await fetch(`${info.url}/auth/config`)).json();
    check('development sign-in only', auth.devLogin === true && !auth.google);
  }
  const now = await sourceState();
  check(
    'sources unchanged since launch',
    now.commit === info.source.commit && now.fingerprint === info.source.fingerprint,
    `${now.commit.slice(0, 7)}${now.dirty ? ' with local changes' : ''}`,
  );
  return { ok: checks.every((c) => c.ok), checks, info };
}

async function doctor(run) {
  const report = await inspect(run);
  for (const c of report.checks)
    console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.detail ? `: ${c.detail}` : ''}`);
  if (!report.ok) process.exitCode = 1;
}

async function down(run) {
  const info = readJson(join(run, 'run.json'));
  const work = workOf(run);
  if (!existsSync(work)) {
    console.log(`Already cleaned up. Evidence: ${join(run, 'evidence')}`);
    return;
  }
  writeFileSync(join(work, 'stop'), '');
  for (let i = 0; i < 50 && !existsSync(join(work, 'exited')); i++) await sleep(200);
  if (!existsSync(join(work, 'exited')) && (await healthy(info.url)))
    throw new Error(
      `The supervisor is gone but ${info.url} still answers. Nothing was killed or deleted: find out what listens on port ${info.port} first.`,
    );
  if (existsSync(join(work, 'server.log')))
    cpSync(join(work, 'server.log'), join(run, 'evidence', 'server.log'));
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  const kept = readdirSync(join(run, 'evidence'), { recursive: true }).length;
  console.log(`Stopped, data deleted. Evidence kept (${kept} entries): ${join(run, 'evidence')}`);
}

export async function loadPlaywright() {
  const entry = join(await ensurePlaywright(), 'node_modules/playwright-core/index.mjs');
  return import(pathToFileURL(entry).href);
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  const [command, arg] = process.argv.slice(2);
  const run = arg ? resolve(arg) : undefined;
  try {
    if (command === 'up') await up();
    else if (command === 'doctor' && run) await doctor(run);
    else if (command === 'down' && run) await down(run);
    else if (command === 'supervise' && run) supervise(run);
    else {
      console.error('Usage: run.mjs up | doctor <run folder> | down <run folder>');
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
