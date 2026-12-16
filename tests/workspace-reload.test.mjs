import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync, symlinkSync, readFileSync, readdirSync, existsSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import YAML from 'yaml';
import { createJiti } from 'jiti';

const { loadWorkspaceModule } = await createJiti(import.meta.url).import('../extensions/index.ts');

async function until(read, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await delay(50);
  }
  throw new Error('fixture did not reach expected state before timeout');
}

function lock(dir, name = 'worker.lock') {
  const path = join(dir, name);
  try { return YAML.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function fixtureBuild(root) {
  const src = join(root, 'src');
  const files = [...readdirSync(src).filter(name => name.endsWith('.mjs')).map(name => `./${name}`), '../bin/pi-wrk.mjs', '../docs/sorted_short_words.csv'].sort();
  return createHash('sha256').update(files.map(name => `${name}\0${readFileSync(resolve(src, name)).toString('base64')}`).join('\0')).digest('hex');
}

function piHarness(root, branch) {
  const events = new Map(), commands = new Map(), notices = [];
  const context = {
    cwd: root, mode: 'tui', hasUI: true,
    ui: { notify: (message, type) => notices.push({ message, type }), setStatus: () => {}, select: async () => undefined },
    sessionManager: { getSessionId: () => 'fixture-session', getBranch: () => branch },
    isIdle: () => true, abort: () => {},
  };
  const pi = {
    on: (name, handler) => { const handlers = events.get(name) ?? []; handlers.push(handler); events.set(name, handlers); },
    getSessionName: () => 'fixture-session',
    registerCommand: (name, config) => commands.set(name, config.handler), registerTool: () => {},
    events: { on: () => {}, emit: () => {} }, sendUserMessage: () => {}, sendMessage: () => {},
    appendEntry: (customType, data) => branch.push({ id: `entry-${branch.length}`, type: 'custom', customType, data }),
  };
  return {
    pi, notices,
    event: async (name, payload) => { for (const handler of events.get(name) ?? []) await handler(payload, context); },
    command: (name, args) => commands.get(name)(args, context),
  };
}

async function stopFixtureWorker(dir, root) {
  const pids = new Set(['worker.next.lock', 'worker.lock'].map(name => lock(dir, name)?.pid).filter(Number.isSafeInteger));
  for (const pid of pids) {
    let command;
    try { command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }); }
    catch (error) { if (error.status === 1) continue; throw error; }
    if (!command.includes(join(root, 'bin/pi-wrk.mjs')) || !command.includes(dir))
      throw new Error(`refusing to signal PID ${pid}: not a fixture worker`);
    process.kill(pid, 'SIGTERM');
  }
  await until(() => [...pids].every(pid => {
    try { process.kill(pid, 0); return false; }
    catch (error) { if (error.code === 'ESRCH') return true; throw error; }
  }), 5000);
}


test('extension loads updated workspace API after a module was already cached', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-workspace-reload-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'workspaces.mjs');
  const url = pathToFileURL(path);
  writeFileSync(path, 'export const createSwarmWorkspaces = () => {};\n');
  await import(url.href);
  writeFileSync(path, 'export const createJobWorkspace = () => "ready";\n');

  assert.equal((await import(url.href)).createJobWorkspace, undefined);
  assert.equal((await loadWorkspaceModule(url)).createJobWorkspace(), 'ready');
});

test('Pi reload uses current fixture worker build and preserves each admission', async t => {
  const enclosing = mkdtempSync(join(tmpdir(), 'wrk-extension-enclosing-'));
  const root = join(enclosing, 'fixture');
  const dir = join(root, '.agents', 'wrk');
  let active;
  t.after(async () => {
    try {
      try { if (active) await active.event('session_shutdown', { reason: 'quit' }); }
      finally { await stopFixtureWorker(dir, root); }
    } finally { rmSync(enclosing, { recursive: true, force: true }); }
  });
  mkdirSync(join(enclosing, '.git'));
  mkdirSync(join(root, '.git'), { recursive: true });
  const source = new URL('../', import.meta.url);
  for (const path of ['src', 'bin', 'extensions']) cpSync(new URL(path, source), join(root, path), { recursive: true });
  cpSync(new URL('../docs/sorted_short_words.csv', import.meta.url), join(root, 'docs/sorted_short_words.csv'), { recursive: true });
  cpSync(new URL('../package.json', import.meta.url), join(root, 'package.json'));
  // Delay only this fixture worker after publishing its lock, before listening.
  const workerPath = join(root, 'src/worker.mjs');
  writeFileSync(workerPath, readFileSync(workerPath, 'utf8').replace('      closeSync(fd);\n      break;', '      closeSync(fd);\n      await delay(3600);\n      break;'));
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  const { default: extension } = await createJiti(import.meta.url).import(join(root, 'extensions/index.ts'));
  const { listJobs } = await import(pathToFileURL(join(root, 'src/store.mjs')).href);
  const { ensureFileInWorker } = await import(pathToFileURL(join(root, 'src/worker.mjs')).href);
  const branch = [];
  const load = async reason => {
    const h = piHarness(root, branch);
    await extension(h.pi);
    await h.event('session_start', { reason });
    active = h;
    const owner = await until(() => lock(dir));
    if (reason === 'start') {
      const deadline = Date.now() + 15000;
      let ready = false, lastError;
      while (Date.now() < deadline && !ready) {
        if (lock(dir)?.token !== owner.token) throw new Error('fixture worker ownership changed during startup');
        try {
          await ensureFileInWorker(dir, { spawnWorker: () => { throw new Error('fixture probe must not spawn'); }, retries: 0 });
          ready = true;
        } catch (error) { lastError = error; await delay(50); }
      }
      if (!ready) throw new Error('fixture worker did not become ready', { cause: lastError });
    }
    if (reason === 'start') assert.equal(owner.buildId, fixtureBuild(root));
    assert.equal(h.notices.some(note => note.type === 'error'), false, JSON.stringify(h.notices));
    return h;
  };
  const submit = async (h, letter) => {
    const shell = `printf '${letter}\\n' >> ./executions`;
    await h.command('bg', `sh:{command: ${JSON.stringify(shell)}}`);
    try { return await until(() => listJobs(dir).find(job => job.request?.options?.command === shell && job.status === 'succeeded')); }
    catch (error) { throw new Error(`${error.message}; notices=${JSON.stringify(h.notices)} jobs=${JSON.stringify(listJobs(dir))} log=${existsSync(join(dir, 'worker.log')) ? readFileSync(join(dir, 'worker.log'), 'utf8') : ''}`); }
  };
  let h = await load('start');
  const a = await submit(h, 'A');
  const first = await until(() => lock(dir));
  assert.equal(first.buildId, fixtureBuild(root));
  appendFileSync(join(root, 'src/worker.mjs'), '\n// fixture build B\n');
  await h.event('session_shutdown', { reason: 'reload' });
  h = await load('reload');
  assert.equal(lock(dir).token, first.token);
  const b = await submit(h, 'B');
  const next = await until(() => { const owner = lock(dir); return owner?.token !== first.token && owner; });
  assert.equal(next.replaces, first.token);
  assert.notEqual(next.buildId, first.buildId);
  assert.equal(next.buildId, fixtureBuild(root));
  await until(() => !lock(dir, 'worker.next.lock'));
  const c = await submit(h, 'C');
  assert.equal(lock(dir).token, next.token);
  assert.equal(lock(dir, 'worker.next.lock'), null);
  assert.equal(new Set([a.id, b.id, c.id]).size, 3);
  assert.equal(listJobs(dir).length, 3);
  assert.deepEqual(readFileSync(join(root, 'executions'), 'utf8').trim().split('\n').sort(), ['A', 'B', 'C']);
  for (const name of ['request.mjs', 'store.mjs']) {
    const path = join(root, 'src', name);
    const content = readFileSync(path);
    try {
      rmSync(path);
      await assert.rejects(extension(piHarness(root, branch).pi), /ERR_MODULE_NOT_FOUND|Cannot find module/);
    } finally { writeFileSync(path, content); }
  }
});

test('fresh extension workspace API creates and cleans a job worktree', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-workspace-api-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'base');

  const workspaces = await loadWorkspaceModule();
  const workspace = workspaces.createJobWorkspace(root, git('rev-parse', 'HEAD'));
  assert.equal(workspace.kind, 'source');
  assert.ok(git('worktree', 'list', '--porcelain').includes(`worktree ${workspace.projectRoot}`));
  assert.equal(workspaces.cleanupJobWorkspace(workspace), true);
  assert.ok(!git('worktree', 'list', '--porcelain').includes(`worktree ${workspace.projectRoot}`));
});
