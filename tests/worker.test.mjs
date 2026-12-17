import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, existsSync, readFileSync, cpSync, symlinkSync, readlinkSync, appendFileSync, readdirSync, lstatSync } from 'node:fs';
import { admitJob, getJob, readJobOutput, requestCancel, touchOwner } from '../src/store.mjs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { randomUUID, createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, createConnection } from 'node:net';
import { runWorker, ensureWorker, ensureFileInWorker } from '../src/worker.mjs';
import { createRunners } from '../src/runners.mjs';
import { createJobWorkspace } from '../src/workspaces.mjs';

function fixture(jobs) {
  const items = new Map(jobs.map(j => [j.id, { status: 'queued', ownerId: 'owner', cwd: process.cwd(), projectRoot: process.cwd(), ...j, request: { runner: 'agent', prompt: j.id, lifetime: j.lifetime ?? 'independent', ...j.request } }]));
  const cancels = new Set();
  const notices = [];
  return {
    items, cancels, notices,
    store: {
      listJobs: () => [...items.values()].reverse(),
      listWorkerJobs: () => [...items.values()].reverse(),
      claimQueuedJob: (_, id, { startStatus }) => {
        const job = items.get(id);
        if (job.status !== 'queued' || cancels.has(id)) return null;
        const claimed = { ...job, status: startStatus, startedAt: new Date().toISOString() };
        items.set(id, claimed);
        return claimed;
      },
      admitJob: (_, props) => { const job = { id: randomUUID(), status: 'queued', ...props }; items.set(job.id, job); return job; },
      getJob: (_, id) => items.get(id),
      updateJob: (_, id, patch) => { const job = { ...items.get(id), ...patch }; items.set(id, job); return job; },
      isCancelRequested: (_, id) => cancels.has(id),
      ownerAlive: () => true,
      appendJobOutput: () => {},
      writeNotice: (_, notice) => notices.push(notice),
    },
  };
}

async function running(f, runners, options = {}) {
  const stop = new AbortController();
  const work = runWorker({ storeDir: '/unused', store: f?.store, runners, concurrency: 2, pollMs: 5, signal: stop.signal, ...options });
  return { stop: async () => { stop.abort(); await work; } };
}

function specialLock(dir, name) {
  const path = join(dir, name);
  assert.equal(spawnSync('mkfifo', [path]).status, 0);
  return path;
}

function boundedWorker(script, dir) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], { encoding: 'utf8', timeout: 2000 });
  assert.equal(result.error?.code, undefined, `child blocked: ${result.error}`);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /worker owner unknown/i);
}

test('special incumbent FIFO rejects ensureWorker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-incumbent-fifo-'));
  try {
    const path = specialLock(dir, 'worker.lock');
    boundedWorker(`import { ensureWorker } from ${JSON.stringify(new URL('../src/worker.mjs', import.meta.url).href)};
      import { writeFileSync } from 'node:fs';
      try { await ensureWorker(process.argv[1], { spawnWorker: () => { writeFileSync(process.argv[1] + '/launched', 'yes'); throw Error('unsafe launch'); } }); }
      catch (error) { console.log(error.message); }`, dir);
    assert.equal(lstatSync(path).isFIFO(), true);
    assert.equal(existsSync(join(dir, 'launched')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('special incumbent FIFO rejects runWorker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-incumbent-fifo-'));
  try {
    const path = specialLock(dir, 'worker.lock');
    boundedWorker(`import { runWorker } from ${JSON.stringify(new URL('../src/worker.mjs', import.meta.url).href)};
      try { await runWorker({ storeDir: process.argv[1] }); } catch (error) { console.log(error.message); }`, dir);
    assert.equal(lstatSync(path).isFIFO(), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

async function replacementChild(script, dir) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
  try {
    const [code, signal] = await once(child, 'close');
    assert.equal(signal, null, `child timed out: ${stderr}`);
    assert.equal(code, 0, stderr || stdout);
    return stdout;
  } finally { clearTimeout(timer); }
}

test('lifecycle pending FIFO refuses replacement acquisition', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-pending-lifecycle-'));
  const stop = new AbortController();
  const incumbent = runWorker({ storeDir: dir, signal: stop.signal, pollMs: 5 });
  try {
    await until(() => existsSync(join(dir, 'worker.lock')));
    const record = readFileSync(join(dir, 'worker.lock'), 'utf8');
    const fifo = specialLock(dir, 'worker.next.lock');
    const stdout = await replacementChild(`import { runWorker } from ${JSON.stringify(new URL('../src/worker.mjs', import.meta.url).href)};
      try { await runWorker({ storeDir: process.argv[1], replaces: ${JSON.stringify('TOKEN')}, pollMs: 5 }); }
      catch (error) { console.log(error.message); }`.replace('TOKEN', YAML.parse(record).token), dir);
    assert.match(stdout, /pending worker owner unknown/i);
    assert.equal(lstatSync(fifo).isFIFO(), true);
    assert.equal(readFileSync(join(dir, 'worker.lock'), 'utf8'), record);
    await ensureWorker(dir, { spawnWorker: () => { throw Error('extra scheduler'); } });
  } finally { stop.abort(); await incumbent; rmSync(dir, { recursive: true, force: true }); }
});

test('lifecycle malformed regular pending refuses replacement without special-file error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-malformed-lifecycle-'));
  const stop = new AbortController();
  const work = runWorker({ storeDir: dir, signal: stop.signal, pollMs: 5 });
  try {
    await until(() => existsSync(join(dir, 'worker.lock')));
    const owner = YAML.parse(readFileSync(join(dir, 'worker.lock'), 'utf8'));
    const path = join(dir, 'worker.next.lock');
    writeFileSync(path, 'pid: &owner 12\ncopy: *missing\n');
    utimesSync(path, new Date(0), new Date(0));
    const output = await replacementChild(`import { runWorker } from ${JSON.stringify(new URL('../src/worker.mjs', import.meta.url).href)};
      try { await runWorker({ storeDir: process.argv[1], replaces: ${JSON.stringify(owner.token)}, pollMs: 5 }); }
      catch (error) { console.log(error.message); }`, dir);
    assert.match(output, /worker owner unknown; cannot prove it is dead/);
    assert.doesNotMatch(output, /cannot inspect lock/);
    assert.equal(readFileSync(path, 'utf8'), 'pid: &owner 12\ncopy: *missing\n');
    await ensureWorker(dir, { spawnWorker: () => assert.fail('extra scheduler') });
  } finally { stop.abort(); await work; rmSync(dir, { recursive: true, force: true }); }
});

test('lifecycle shutdown FIFO releases independently', async () => {
  if (!process.env.WORKER_FIFO_CHILD) {
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=^lifecycle shutdown FIFO releases independently$', fileURLToPath(import.meta.url)],
      { timeout: 2500, encoding: 'utf8', env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT')), WORKER_FIFO_CHILD: '1' } });
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message);
    assert.match(result.stdout, /^ok 1 - lifecycle shutdown FIFO releases independently/m);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'wrk-shutdown-fifo-'));
  const stop = new AbortController();
  const work = runWorker({ storeDir: dir, pollMs: 5, signal: stop.signal });
  try {
    await until(() => existsSync(join(dir, 'worker.lock')));
    const owner = YAML.parse(readFileSync(join(dir, 'worker.lock'), 'utf8'));
    const fifo = specialLock(dir, 'worker.next.lock');
    stop.abort(); await work;
    assert.equal(existsSync(join(dir, 'worker.lock')), false);
    assert.equal(lstatSync(fifo).isFIFO(), true);
    const socket = join('/tmp', `pi-wrk-${process.getuid()}`, `${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32)}-${owner.token}.sock`);
    assert.equal(existsSync(socket), false);
  } finally { stop.abort(); await work.catch(() => {}); rmSync(dir, { recursive: true, force: true }); }
});

test('lifecycle drain FIFO preserves active runner', async () => {
  if (!process.env.WORKER_FIFO_CHILD) {
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=^lifecycle drain FIFO preserves active runner$', fileURLToPath(import.meta.url)],
      { timeout: 2500, encoding: 'utf8', env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT')), WORKER_FIFO_CHILD: '1' } });
    assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message);
    assert.match(result.stdout, /^ok 1 - lifecycle drain FIFO preserves active runner/m);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'wrk-drain-fifo-'));
  const held = admitJob(dir, { ownerId: 'owner', projectRoot: dir, cwd: dir,
    request: { runner: 'agent', prompt: 'held', lifetime: 'independent' } });
  let finish;
  const stop = new AbortController();
  const work = runWorker({ storeDir: dir, pollMs: 5, signal: stop.signal,
    runners: { agent: async (job, { signal }) => { if (job.id === held.id) await new Promise(resolve => { finish = resolve; signal.addEventListener('abort', resolve, { once: true }); }); return {}; } } });
  let server, socket;
  try {
    await until(() => getJob(dir, held.id).status === 'running');
    const lock = join(dir, 'worker.lock');
    const old = YAML.parse(readFileSync(lock, 'utf8'));
    writeFileSync(lock, YAML.stringify({ ...old, buildId: 'a'.repeat(64) }));
    const next = { ...old, token: randomUUID(), replaces: old.token };
    socket = join('/tmp', `pi-wrk-${process.getuid()}`, `${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32)}-${next.token}.sock`);
    server = createServer(connection => setTimeout(() => connection.end(`${next.token}\n`), 10));
    server.listen(socket); await once(server, 'listening');
    writeFileSync(join(dir, 'worker.next.lock'), YAML.stringify(next));
    await ensureWorker(dir, { spawnWorker: () => assert.fail('unexpected launch') });
    await until(() => existsSync(join(dir, 'worker.handoff')));
    rmSync(join(dir, 'worker.next.lock'));
    const fifo = specialLock(dir, 'worker.next.lock');
    const queued = admitJob(dir, { ownerId: 'owner', projectRoot: dir, cwd: dir,
      request: { runner: 'agent', prompt: 'new', lifetime: 'independent' } });
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(getJob(dir, held.id).status, 'running');
    assert.equal(getJob(dir, queued.id).status, 'queued');
    assert.equal(lstatSync(fifo).isFIFO(), true);
    requestCancel(dir, held.id);
    await until(() => getJob(dir, held.id).status === 'cancelled');
    assert.equal(getJob(dir, queued.id).status, 'queued');
  } finally {
    finish?.(); stop.abort(); await work.catch(() => {});
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    if (socket) rmSync(socket, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

async function promotionFixture({ unsafe = false, occupiedStage = false, pingRace = false, claimRace = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-promote-fifo-'));
  const identity = await fixtureIdentity(dir);
  const old = { ...identity, buildId: 'a'.repeat(64) };
  const lock = join(dir, 'worker.lock');
  const pending = join(dir, 'worker.next.lock');
  writeFileSync(lock, YAML.stringify(old));
  const socket = join('/tmp', `pi-wrk-${process.getuid()}`, `${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32)}-${old.token}.sock`);
  let handoffs = 0, child, server, successor, completed = false, swapOnPing, delayedJob;
  try {
    server = createServer(connection => {
      if (swapOnPing && handoffs) { const swap = swapOnPing; swapOnPing = null; swap(); }
      connection.on('data', data => {
        if (JSON.parse(data.toString()).action === 'handoff') {
          handoffs++;
          writeFileSync(join(dir, 'worker.handoff'), YAML.stringify({ old: old.token, next: YAML.parse(readFileSync(pending, 'utf8')).token }));
          connection.end('handoff-ok\n');
        }
      });
      setTimeout(() => { if (!connection.destroyed) connection.end(`${old.token}\n`); }, pingRace ? 40 : 10).unref();
    });
    server.listen(socket); await once(server, 'listening');
    const script = `import { runWorker } from ${JSON.stringify(new URL('../src/worker.mjs', import.meta.url).href)};
      const controller = new AbortController(); process.on('SIGTERM', () => controller.abort());
      runWorker({ storeDir: process.argv[1], replaces: process.argv[2], pollMs: 40, signal: controller.signal })
        .then(() => console.log('stopped'), error => { console.error(error.message); process.exitCode = 2; });`;
    child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, old.token], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    await until(() => { try { return Boolean(YAML.parse(readFileSync(pending, 'utf8'))?.token); } catch { return false; } }, 1500);
    successor = YAML.parse(readFileSync(pending, 'utf8'));
    await ensureWorker(dir, { spawnWorker: () => assert.fail('unexpected scheduler') });
    await until(() => existsSync(join(dir, 'worker.handoff')));
    assert.equal(handoffs, 1);
    const stage = join(dir, `worker.${successor.token}.stage`);
    if (pingRace) {
      swapOnPing = () => {
        rmSync(pending); specialLock(dir, 'worker.next.lock');
        delayedJob = admitJob(dir, { ownerId: 'owner', projectRoot: dir, cwd: dir,
          request: { runner: 'shell', prompt: '', lifetime: 'independent', options: { command: 'printf resumed' } } });
      };
      await until(() => delayedJob, 1500);
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(getJob(dir, delayedJob.id).status, 'queued');
      rmSync(pending);
      writeFileSync(pending, YAML.stringify(successor));
      await until(() => getJob(dir, delayedJob.id).status === 'succeeded', 1500);
    }
    if (claimRace) {
      const queued = admitJob(dir, { ownerId: 'owner', projectRoot: dir, cwd: dir,
        request: { runner: 'shell', prompt: '', lifetime: 'independent', options: { command: 'printf resumed' } } });
      const jobGate = join(dir, 'jobs', `${queued.id}.lock`);
      writeFileSync(jobGate, 'fixture', { flag: 'wx' });
      try {
        await until(() => existsSync(join(dir, 'scheduler.lock')), 1500);
        rmSync(pending); specialLock(dir, 'worker.next.lock');
      } finally { rmSync(jobGate); }
      await new Promise(resolve => setTimeout(resolve, 75));
      assert.equal(getJob(dir, queued.id).status, 'queued');
      rmSync(pending); writeFileSync(pending, YAML.stringify(successor));
      await until(() => getJob(dir, queued.id).status === 'succeeded', 1500);
    }
    if (occupiedStage) writeFileSync(stage, 'fixture-owned');
    if (unsafe) { rmSync(pending); specialLock(dir, 'worker.next.lock'); }
    if (!pingRace && !claimRace) rmSync(lock); // Only the fixture-owned incumbent lock is released.
    if (pingRace || claimRace) { /* pre-promotion admission has been checked above */ }
    else if (occupiedStage) {
      const closed = once(child, 'close');
      let forced = false;
      const timer = setTimeout(() => { forced = true; child.kill('SIGKILL'); }, 2000);
      let status;
      try { status = await closed; } finally { clearTimeout(timer); }
      assert.equal(forced, false, 'successor blocked before promotion');
      assert.deepEqual(status, [2, null], 'exclusive staging creation must fail');
      assert.match(stderr, /EEXIST/);
      assert.equal(readFileSync(stage, 'utf8'), 'fixture-owned');
      assert.equal(existsSync(lock), false);
    } else if (unsafe) {
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.equal(existsSync(lock), false, 'FIFO must not be published');
      assert.equal(lstatSync(pending).isFIFO(), true);
      assert.equal(child.exitCode, null, stderr);
      const successorSocket = join('/tmp', `pi-wrk-${process.getuid()}`, `${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32)}-${successor.token}.sock`);
      const response = await new Promise(resolveResponse => {
        const connection = createConnection(successorSocket);
        const timer = setTimeout(() => { connection.destroy(); resolveResponse(null); }, 400);
        connection.on('data', data => { clearTimeout(timer); connection.destroy(); resolveResponse(data.toString().trim()); });
        connection.on('error', () => { clearTimeout(timer); resolveResponse(null); });
      });
      assert.equal(response, successor.token, 'successor must remain responsive after FIFO substitution');
    } else {
      await until(() => existsSync(lock) && YAML.parse(readFileSync(lock, 'utf8'))?.token === successor.token, 1500);
      await until(() => !existsSync(pending), 1500);
      const fifo = specialLock(dir, 'worker.next.lock');
      const job = admitJob(dir, { ownerId: 'owner', projectRoot: dir, cwd: dir,
        request: { runner: 'shell', prompt: '', lifetime: 'independent', options: { command: 'printf served' } } });
      await until(() => getJob(dir, job.id).status === 'succeeded', 1500);
      assert.equal(lstatSync(fifo).isFIFO(), true);
    }
    completed = true;
  } finally {
    let forced = false, releaseVerified = false;
    try {
      if (child && child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close'); child.kill('SIGTERM');
        const timer = setTimeout(() => { forced = true; child.kill('SIGKILL'); }, 2000);
        try { await closed; } finally { clearTimeout(timer); }
      }
      if (completed && successor && !unsafe && !occupiedStage && !pingRace && !claimRace)
        releaseVerified = !existsSync(lock) && !existsSync(join(dir, `worker.${successor.token}.stage`)) && lstatSync(pending).isFIFO();
    } finally {
      if (server?.listening) await new Promise(resolve => server.close(resolve));
      rmSync(socket, { force: true }); rmSync(dir, { recursive: true, force: true });
    }
    if (completed) {
      assert.equal(forced, false, 'successor did not stop promptly');
      if (!unsafe && !occupiedStage && !pingRace && !claimRace) assert.equal(releaseVerified, true, 'promoted lock/stage must be released; FIFO preserved');
    }
  }
}

test('lifecycle promotion regular control succeeds', () => promotionFixture());
test('lifecycle promotion FIFO refuses untrusted source', () => promotionFixture({ unsafe: true }));
test('lifecycle promotion preserves foreign staging entry', () => promotionFixture({ occupiedStage: true }));
test('lifecycle successor rechecks pending after incumbent ping', () => promotionFixture({ pingRace: true }));
test('lifecycle successor rechecks pending inside serialized claim', () => promotionFixture({ claimRace: true }));

async function until(predicate, timeoutMs = 500) {
  for (let n = 0; n < timeoutMs / 5; n++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('worker did not reach expected state');
}

test('nested router/council children inherit exact focus snapshot across workspace changes', async () => {
  const { captureFocus } = await import('../src/focus.mjs');
  const { entry } = await import('./fixtures/focus.mjs');
  const focus = captureFocus([entry()], '/source', '/source/src');
  const f = fixture([{ id: 'router', focus, request: { runner: 'router' } }]);
  const seen = [];
  const worker = await running(f, {
    router: async (job, context) => {
      const child = context.submitChild({ runner: 'council', prompt: 'assess', options: {} });
      return { summary: (await context.getChild(child.id)).summary };
    },
    council: async (job, context) => {
      seen.push(job.focus);
      const child = context.submitChild({ runner: 'agent', prompt: 'read', options: {} });
      return { summary: (await context.getChild(child.id)).summary };
    },
    agent: async job => { seen.push(job.focus); return { summary: 'done' }; },
  });
  try {
    await until(() => f.items.get('router').status === 'succeeded');
    assert.equal(seen.length, 2);
    for (const snapshot of seen) assert.deepEqual(snapshot, focus);
  } finally { await worker.stop(); }
});

test('queue is FIFO and one at a time while other queue progresses', async () => {
  const f = fixture([{ id: 'a', request: { runner: 'agent', queue: 'serial' } }, { id: 'b', request: { runner: 'agent', queue: 'serial' } }, { id: 'c', request: { runner: 'agent' } }]);
  let release;
  const started = [];
  const worker = await running(f, { agent: async job => { started.push(job.id); if (job.id === 'a') await new Promise(resolve => { release = resolve; }); return { summary: job.id }; } });
  try {
    await until(() => started.includes('a') && started.includes('c'));
    assert.equal(started.includes('b'), false);
    release();
    await until(() => f.items.get('b').status === 'succeeded');
    assert.ok(started.indexOf('a') < started.indexOf('b'));
  } finally { release?.(); await worker.stop(); }
});

test('expired queued session and unready handoff never launch', async () => {
  const f = fixture([{ id: 'expired', lifetime: 'session' }, { id: 'handoff', handoff: { ready: false } }]);
  f.store.ownerAlive = () => false;
  let launches = 0;
  const worker = await running(f, { agent: async () => { launches++; return {}; } });
  try {
    await until(() => f.items.get('expired').status === 'cancelled');
    assert.equal(f.items.get('handoff').status, 'queued');
    assert.equal(launches, 0);
  } finally { await worker.stop(); }
});

test('cancellation arriving at launch prevents runner invocation', async () => {
  const f = fixture([{ id: 'race' }]);
  const claim = f.store.claimQueuedJob;
  f.store.claimQueuedJob = (...args) => { f.cancels.add('race'); return claim(...args); };
  let launches = 0;
  const worker = await running(f, { agent: async () => { launches++; return {}; } });
  try {
    await until(() => f.items.get('race').status === 'cancelled');
    assert.equal(launches, 0);
  } finally { await worker.stop(); }
});

test('cancel running job aborts it and records cancelled only after termination', async () => {
  const f = fixture([{ id: 'running' }]);
  let terminated = false;
  const worker = await running(f, { agent: (_, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => { setTimeout(() => { terminated = true; reject(new Error('stopped')); }, 20); }, { once: true })) });
  try {
    await until(() => f.items.get('running').status === 'running');
    f.cancels.add('running');
    await until(() => f.items.get('running').status === 'cancelled');
    assert.equal(terminated, true);
  } finally { await worker.stop(); }
});

test('post-tool failure and ambiguous Pi stream block conditional and unrelated successors', async () => {
  const started = JSON.stringify({ type: 'tool_execution_start', toolCallId: 'x', toolName: 'bash' });
  for (const output of [
    [started, JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'provider failed' } }), JSON.stringify({ type: 'agent_settled' })].join('\n'),
    started + '\n{malformed\n',
  ]) {
    const f = fixture([{ id: 'first', request: { options: { model: 'alpha/one', scopedModels: ['beta/two'] } } }]);
    let calls = 0;
    const worker = await running(f, createRunners({ availableModels: ['alpha/one', 'beta/two'], invoke: async () => { calls++; return { code: 0, output }; } }), { concurrency: 1 });
    try {
      await until(() => f.items.get('first').status === 'uncertain');
      f.items.set('dependent', { id: 'dependent', status: 'queued', ownerId: 'owner', condition: '||', predecessorId: 'first', request: { runner: 'agent', prompt: 'dependent', lifetime: 'independent' } });
      f.items.set('unrelated', { id: 'unrelated', status: 'queued', ownerId: 'owner', request: { runner: 'agent', prompt: 'unrelated', lifetime: 'independent' } });
      await until(() => f.items.get('dependent').status === 'skipped');
      assert.equal(f.items.get('unrelated').status, 'queued');
      assert.equal(calls, 1);
    } finally { await worker.stop(); }
  }
});

test('clear pre-tool provider error remains failed and permits failure successor', async () => {
  const output = [JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'provider failed' } }), JSON.stringify({ type: 'agent_settled' })].join('\n');
  const f = fixture([{ id: 'first', request: { options: { model: 'alpha/one' } } }]);
  let calls = 0;
  const worker = await running(f, createRunners({ availableModels: ['alpha/one'], invoke: async () => { calls++; return { code: 0, output }; } }), { concurrency: 1 });
  try {
    await until(() => f.items.get('first').status === 'failed');
    f.items.set('dependent', { id: 'dependent', status: 'queued', ownerId: 'owner', condition: '||', predecessorId: 'first', request: { runner: 'agent', prompt: 'dependent', options: { model: 'alpha/one' }, lifetime: 'independent' } });
    await until(() => f.items.get('dependent').status === 'failed');
    assert.equal(calls, 2);
  } finally { await worker.stop(); }
});

test('restart holds unknown active mutation and prevents newly queued work', async () => {
  const f = fixture([{ id: 'unknown', status: 'running' }]);
  let calls = 0;
  const worker = await running(f, { agent: async () => { calls++; return {}; } });
  try {
    await until(() => f.items.get('unknown').status === 'uncertain');
    f.items.set('new', { id: 'new', status: 'queued', ownerId: 'owner', request: { runner: 'agent', prompt: 'new', lifetime: 'independent' } });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(f.items.get('new').status, 'queued');
    assert.equal(calls, 0);
  } finally { await worker.stop(); }
});

test('worker leaves session-owned BTW jobs to the Pi extension', async () => {
  const f = fixture([
    { id: 'btw-live', status: 'running', request: { runner: 'btw', lifetime: 'session' } },
    { id: 'btw-orphan', status: 'queued', request: { runner: 'btw', lifetime: 'session' } },
    { id: 'normal' },
  ]);
  let calls = 0;
  const worker = await running(f, { agent: async () => { calls++; return {}; } });
  try {
    await until(() => f.items.get('normal').status === 'succeeded');
    await until(() => f.items.get('btw-orphan').status === 'failed');
    assert.equal(f.items.get('btw-live').status, 'running');
    assert.equal(calls, 1);
  } finally { await worker.stop(); }
});

test('worker fails session-owned BTW jobs when the owning Pi session expires', async () => {
  const f = fixture([{ id: 'btw-live', status: 'running', request: { runner: 'btw', lifetime: 'session' } }]);
  f.store.ownerAlive = () => false;
  const worker = await running(f, {});
  try {
    await until(() => f.items.get('btw-live').status === 'failed');
    assert.match(f.items.get('btw-live').error, /session.*ended/i);
  } finally { await worker.stop(); }
});

test('parent may wait on child without occupying the last scheduler slot', async () => {
  const f = fixture([{ id: 'parent', request: { runner: 'council', prompt: 'assess' } }]);
  const worker = await running(f, {
    council: async (_, { submitChild, getChild }) => {
      const child = submitChild({ runner: 'agent', prompt: 'assess independently' });
      const result = await getChild(child.id);
      return { summary: result.summary };
    },
    agent: async () => ({ summary: 'reviewed' }),
  }, { concurrency: 1 });
  try {
    await until(() => f.items.get('parent').status === 'succeeded');
    assert.equal(f.items.get('parent').summary, 'reviewed');
    const child = [...f.items.values()].find(j => j.parentId === 'parent');
    assert.equal(child.status, 'succeeded');
    assert.equal(child.ownerId, 'owner');
  } finally { await worker.stop(); }
});

test('waiting parents release a slot without letting children exceed concurrency', async () => {
  const f = fixture([{ id: 'parent', request: { runner: 'council', prompt: 'assess' } }]);
  let live = 0, peak = 0;
  const worker = await running(f, {
    council: async (_, { submitChild, getChild }) => {
      const children = ['first', 'second'].map(prompt => submitChild({ runner: 'agent', prompt }));
      const results = await Promise.all(children.map(child => getChild(child.id)));
      return { summary: results.map(result => result.summary).join(',') };
    },
    agent: async () => {
      peak = Math.max(peak, ++live);
      await new Promise(resolve => setTimeout(resolve, 20));
      live--;
      return { summary: 'reviewed' };
    },
  }, { concurrency: 1 });
  try {
    await until(() => f.items.get('parent').status === 'succeeded');
    assert.equal(peak, 1);
  } finally { await worker.stop(); }
});

test('CLI rejects relative worker store and invalid job ids', () => {
  const bin = new URL('../bin/pi-wrk.mjs', import.meta.url).pathname;
  const relative = spawnSync(process.execPath, [bin, 'worker', '--store', 'relative'], { encoding: 'utf8' });
  assert.notEqual(relative.status, 0);
  assert.match(relative.stderr, /absolute/);
  const invalid = spawnSync(process.execPath, [bin, 'status', '../escape', '--store', '/tmp/wrk-no-store'], { encoding: 'utf8' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /invalid job reference/);
});

test('CLI lists labels with UUIDs, keeps legacy UUIDs, and resolves active labels', t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-cli-names-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'wrk');
  const input = { ownerId: 'owner', projectRoot: root, cwd: root, request: { runner: 'agent', prompt: 'work', lifetime: 'independent' } };
  const named = admitJob(dir, { ...input, name: 'act.rock.2' });
  const legacy = admitJob(dir, input);
  const bin = new URL('../bin/pi-wrk.mjs', import.meta.url).pathname;
  const cli = (...args) => spawnSync(process.execPath, [bin, ...args, '--store', dir], { encoding: 'utf8' });
  const listed = cli('jobs');
  assert.equal(listed.status, 0);
  assert.match(listed.stdout, new RegExp(`act\\.rock\\.2 ${named.id}`));
  assert.match(listed.stdout, new RegExp(`^${legacy.id} `, 'm'));
  assert.equal(cli('status', named.name).status, 0);
  assert.equal(cli('output', named.name).status, 0);
  assert.equal(cli('cancel', named.name).status, 0);
  assert.equal(cli('status', legacy.id).status, 0);
});

test('CLI refuses cancellation of a running BTW query without creating a cancel marker', t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-cli-btw-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'wrk');
  const job = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root, initialStatus: 'running',
    name: 'act.rock.3', request: { runner: 'btw', prompt: 'question', lifetime: 'session' } });
  const bin = new URL('../bin/pi-wrk.mjs', import.meta.url).pathname;
  for (const ref of [job.id, job.name]) {
    const cancelled = spawnSync(process.execPath, [bin, 'cancel', ref, '--store', dir], { encoding: 'utf8' });
    assert.notEqual(cancelled.status, 0);
    assert.match(cancelled.stderr, /cannot cancel in-flight BTW/i);
    assert.equal(existsSync(join(dir, 'cancels', `${job.id}.yaml`)), false);
  }
});

test('real store shell job records output, exit and cancellation', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'wrk-real-'));
  const dir = join(temp, 'wrk');
  const ownerId = 'owner';
  touchOwner(dir, ownerId);
  const first = admitJob(dir, { ownerId, projectRoot: dir, cwd: dir, request: { runner: 'shell', prompt: '', options: { command: 'printf done' }, lifetime: 'independent', queue: null } });
  const second = admitJob(dir, { ownerId, projectRoot: dir, cwd: dir, request: { runner: 'shell', prompt: '', options: { command: 'sleep 30' }, lifetime: 'independent', queue: null } });
  const controller = new AbortController();
  const running = runWorker({ storeDir: dir, pollMs: 5, signal: controller.signal, concurrency: 1 });
  try {
    await until(() => getJob(dir, first.id).status === 'succeeded');
    assert.equal(readJobOutput(dir, first.id), 'done');
    await until(() => getJob(dir, second.id).status === 'running');
    requestCancel(dir, second.id);
    await until(() => getJob(dir, second.id).status === 'uncertain');
    assert.match(getJob(dir, second.id).error, /termination unverified/);
    const pending = admitJob(dir, { ownerId, projectRoot: dir, cwd: dir, request: { runner: 'shell', prompt: '', options: { command: 'printf unsafe' }, lifetime: 'independent', queue: null } });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(getJob(dir, pending.id).status, 'queued');
    assert.equal(getJob(dir, first.id).summary, 'shell exited 0');
  } finally { controller.abort(); await running; rmSync(temp, { recursive: true, force: true }); }
});

test('escaped descendant retaining pipes makes cancellation uncertain and blocks new work', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'wrk-escape-'));
  const dir = join(temp, 'wrk');
  const pidPath = join(temp, 'escaped.pid');
  const script = `const {spawn}=require("node:child_process");const c=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{detached:true,stdio:"inherit"});require("node:fs").writeFileSync(${JSON.stringify(pidPath)},String(c.pid));c.unref();setInterval(()=>{},1000)`;
  const request = { runner: 'shell', prompt: '', options: { command: `${process.execPath} -e ${JSON.stringify(script)}` }, lifetime: 'independent', queue: null };
  const job = admitJob(dir, { ownerId: 'owner', projectRoot: temp, cwd: temp, request });
  const controller = new AbortController();
  const work = runWorker({ storeDir: dir, pollMs: 5, signal: controller.signal, concurrency: 1 });
  let escaped;
  try {
    await until(() => existsSync(pidPath));
    escaped = Number(readFileSync(pidPath, 'utf8'));
    requestCancel(dir, job.id);
    await until(() => getJob(dir, job.id).status === 'uncertain', 2500);
    assert.doesNotThrow(() => process.kill(escaped, 0));
    const next = admitJob(dir, { ownerId: 'owner', projectRoot: temp, cwd: temp,
      request: { ...request, options: { command: 'printf must-not-run' } } });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(getJob(dir, next.id).status, 'queued');
  } finally {
    if (!escaped && existsSync(pidPath)) escaped = Number(readFileSync(pidPath, 'utf8'));
    if (escaped) { try { process.kill(escaped, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    controller.abort(); await work; rmSync(temp, { recursive: true, force: true });
  }
});

test('successful runner returning no summary succeeds in real YAML store', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'wrk-empty-'));
  const dir = join(temp, 'wrk');
  const job = admitJob(dir, { ownerId: 'owner', projectRoot: temp, cwd: temp,
    request: { runner: 'agent', prompt: 'read-only', options: {}, lifetime: 'independent', queue: null } });
  const controller = new AbortController();
  const work = runWorker({ storeDir: dir, pollMs: 5, signal: controller.signal, runners: { agent: async () => ({}) } });
  try {
    await until(() => ['succeeded', 'failed'].includes(getJob(dir, job.id).status));
    assert.equal(getJob(dir, job.id).status, 'succeeded');
  } finally { controller.abort(); await work; rmSync(temp, { recursive: true, force: true }); }
});

test('real store admits bounded child and releases parent slot', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'wrk-child-'));
  const dir = join(temp, 'wrk');
  touchOwner(dir, 'owner');
  const parent = admitJob(dir, { ownerId: 'owner', projectRoot: temp, cwd: temp, request: { runner: 'router', prompt: 'review', options: {}, lifetime: 'session', queue: null } });
  const controller = new AbortController();
  const running = runWorker({ storeDir: dir, pollMs: 5, concurrency: 1, signal: controller.signal, runners: {
    router: async (_, { submitChild, getChild }) => { const child = submitChild({ runner: 'agent', prompt: 'review', options: {} }); return { summary: (await getChild(child.id)).summary }; },
    agent: async () => ({ summary: 'child finished' }),
  } });
  try {
    await until(() => getJob(dir, parent.id).status === 'succeeded');
    assert.equal(getJob(dir, parent.id).summary, 'child finished');
  } finally { controller.abort(); await running; rmSync(temp, { recursive: true, force: true }); }
});

test('swarm child jobs retain their own cwd, projectRoot and branch; arbitrary workspace rejected', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'wrk-workspaces-'));
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: temp, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
  writeFileSync(join(temp, '.gitignore'), '.agents/\n'); git('add', '.gitignore'); git('commit', '-qm', 'base');
  const dir = join(temp, '.agents', 'wrk');
  const { captureFocus } = await import('../src/focus.mjs');
  const { entry } = await import('./fixtures/focus.mjs');
  const focus = captureFocus([entry()], temp, temp);
  const parent = admitJob(dir, { ownerId: 'owner', projectRoot: temp, cwd: temp, focus,
    request: { runner: 'swarm', prompt: 'work', options: {}, lifetime: 'independent', queue: null } });
  const controller = new AbortController();
  const running = runWorker({ storeDir: dir, pollMs: 5, concurrency: 1, signal: controller.signal, runners: {
    swarm: async (_, { createWorkspaces, submitChild, getChild }) => {
      assert.throws(() => submitChild({ runner: 'agent', prompt: 'unsafe' }, { projectRoot: '/tmp', cwd: '/tmp' }), /unregistered/);
      const spaces = createWorkspaces();
      const children = spaces.children.map((workspace, n) => submitChild({ runner: 'agent', prompt: `part ${n}` }, workspace));
      await Promise.all(children.map(child => getChild(child.id)));
      return { summary: 'ready' };
    },
    agent: async job => {
      assert.notEqual(job.projectRoot, temp);
      assert.match(job.workspace.branch, /^wrk\/child-/);
      assert.equal(job.cwd, job.projectRoot);
      assert.equal(job.workspace.path, job.projectRoot);
      assert.deepEqual(job.focus, focus);
      assert.equal(job.focus.sourceRoot, temp);
      return { summary: 'part complete' };
    },
  } });
  try {
    await until(() => ['succeeded', 'failed'].includes(getJob(dir, parent.id).status));
    assert.equal(getJob(dir, parent.id).status, 'succeeded');
  } finally { controller.abort(); await running; rmSync(temp, { recursive: true, force: true }); }
});

test('detached worker executes durable admission and reconnects without duplicate launch', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'wrk-detached-'));
  const dir = join(temp, 'wrk');
  const children = [];
  const options = {
    workerCommand: '/pi-wrk-test-captured-node',
    spawnWorker: (_command, args, config) => {
      const child = spawn(process.execPath, args, config);
      children.push(child);
      return child;
    },
  };
  const job = admitJob(dir, { ownerId: 'test-owner', projectRoot: temp, cwd: temp,
    request: { runner: 'shell', prompt: '', options: { command: 'printf detached-ok' }, lifetime: 'independent', queue: null } });
  try {
    await ensureWorker(dir, options);
    await Promise.all([ensureWorker(dir, options), ensureWorker(dir, options)]);
    assert.equal(children.length, 1);
    const lock = join(dir, 'worker.lock');
    const healthy = readFileSync(lock, 'utf8');
    for (const incompatible of [healthy.replace(/protocolVersion:.*\n/, ''), healthy.replace(/protocolVersion:.*\n/, 'protocolVersion: 0\n')]) {
      writeFileSync(lock, incompatible);
      await assert.rejects(ensureWorker(dir, options), /restart.*drain|drain.*restart/i);
      assert.equal(children.length, 1, 'incompatible live worker must not be terminated or replaced');
    }
    writeFileSync(lock, healthy);
    await ensureWorker(dir, options);
    await until(() => getJob(dir, job.id).status === 'succeeded');
    assert.equal(readJobOutput(dir, job.id), 'detached-ok');
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.ref();
        const closed = once(child, 'close');
        child.kill('SIGTERM');
        await closed;
      }
    }
    rmSync(temp, { recursive: true, force: true });
  }
});

test('rolling readiness transfers new roots while old jobs drain without replay', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-rolling-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'store');
  const request = (runner, prompt, queue = null) => ({ runner, prompt, lifetime: 'independent', queue, options: runner === 'shell' ? { command: 'printf new-generation' } : {} });
  const oldJob = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root, request: request('agent', 'old', 'serial') });
  let releaseOld, oldRuns = 0;
  const old = runWorker({ storeDir: dir, pollMs: 5, runners: { agent: async () => { oldRuns++; await new Promise(resolve => { releaseOld = resolve; }); return { summary: 'old completed' }; } } });
  let child;
  try {
    await until(() => getJob(dir, oldJob.id).status === 'running');
    const lock = join(dir, 'worker.lock');
    writeFileSync(lock, readFileSync(lock, 'utf8').replace(/buildId: .*/, 'buildId: older-compatible-build'));
    await ensureWorker(dir, { spawnWorker: (command, args, options) => { child = spawn(command, args, options); return child; }, timeoutMs: 4000 });
    assert.equal(getJob(dir, oldJob.id).status, 'running');
    const newJob = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root, request: request('shell', 'new') });
    const blocked = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root, request: request('shell', 'queued', 'serial') });
    await until(() => getJob(dir, newJob.id).status === 'succeeded', 3000);
    assert.equal(getJob(dir, blocked.id).status, 'queued', 'cross-generation queue exclusion');
    assert.equal(getJob(dir, oldJob.id).status, 'running');
    releaseOld();
    await old;
    await until(() => getJob(dir, blocked.id).status === 'succeeded', 3000);
    await until(() => existsSync(join(dir, 'worker.lock')) && !existsSync(join(dir, 'worker.next.lock')), 3000);
    assert.equal(oldRuns, 1);
    assert.equal(getJob(dir, oldJob.id).status, 'succeeded');
  } finally {
    releaseOld?.();
    await old.catch(() => {});
    if (child?.exitCode === null && child.signalCode === null) { child.ref(); const closed = once(child, 'close'); child.kill('SIGTERM'); await closed; }
  }
});

test('replacement cannot exceed shared concurrency until an old slot drains', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-rolling-slots-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'store');
  const held = Array.from({ length: 3 }, (_, i) => admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root,
    request: { runner: 'agent', prompt: `held ${i}`, lifetime: 'independent' } }));
  const releases = [];
  const stop = new AbortController();
  const old = runWorker({ storeDir: dir, pollMs: 5, signal: stop.signal, concurrency: 3,
    runners: { agent: async () => { await new Promise(resolve => { releases.push(resolve); }); return {}; } } });
  let replacement;
  try {
    await until(() => held.every(j => getJob(dir, j.id).status === 'running'));
    const lock = join(dir, 'worker.lock');
    writeFileSync(lock, readFileSync(lock, 'utf8').replace(/buildId: .*/, 'buildId: older-build'));
    await ensureWorker(dir, { timeoutMs: 4000, spawnWorker: (command, args, options) => {
      replacement = spawn(command, args, options); return replacement;
    } });
    const next = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root,
      request: { runner: 'shell', prompt: '', lifetime: 'independent', options: { command: 'printf capacity' } } });
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(getJob(dir, next.id).status, 'queued');
    releases.shift()();
    await until(() => getJob(dir, next.id).status === 'succeeded', 3000);
  } finally {
    for (const release of releases) release();
    stop.abort(); await old.catch(() => {});
    if (replacement?.exitCode === null && replacement.signalCode === null) {
      replacement.ref(); const closed = once(replacement, 'close'); replacement.kill('SIGTERM'); await closed;
    }
  }
});

test('concurrent upgrade requests converge on one live replacement', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-concurrent-upgrade-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'store');
  const first = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root,
    request: { runner: 'agent', prompt: 'hold', lifetime: 'independent' } });
  let release;
  const stop = new AbortController();
  const old = runWorker({ storeDir: dir, pollMs: 5, signal: stop.signal,
    runners: { agent: async () => { await new Promise(resolve => { release = resolve; }); return {}; } } });
  const children = [];
  try {
    await until(() => getJob(dir, first.id).status === 'running');
    const lock = join(dir, 'worker.lock');
    writeFileSync(lock, readFileSync(lock, 'utf8').replace(/buildId: .*/, 'buildId: older-build'));
    const options = { timeoutMs: 4000, spawnWorker: (command, args, config) => {
      const child = spawn(command, args, config); children.push(child); return child;
    } };
    await Promise.all([ensureWorker(dir, options), ensureWorker(dir, options)]);
    assert.equal(getJob(dir, first.id).status, 'running');
    assert.ok(existsSync(join(dir, 'worker.next.lock')));
    const replacement = await import('yaml');
    const next = replacement.default.parse(readFileSync(join(dir, 'worker.next.lock'), 'utf8'));
    assert.equal(children.filter(c => c.pid === next.pid).length, 1);
  } finally {
    release?.(); await old.catch(() => {}); stop.abort();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      child.ref(); const closed = once(child, 'close'); child.kill('SIGTERM'); await closed;
    }
  }
});

test('replacement lost during drain makes old resume without aborting its active job', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-lost-replacement-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'store');
  const request = prompt => ({ runner: 'agent', prompt, lifetime: 'independent' });
  const held = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root, request: request('held') });
  let release, calls = 0;
  const stop = new AbortController();
  const old = runWorker({ storeDir: dir, pollMs: 5, signal: stop.signal, runners: {
    agent: async job => { calls++; if (job.id === held.id) await new Promise(resolve => { release = resolve; }); return {}; },
  } });
  let replacement;
  try {
    await until(() => getJob(dir, held.id).status === 'running');
    const lock = join(dir, 'worker.lock');
    writeFileSync(lock, readFileSync(lock, 'utf8').replace(/buildId: .*/, 'buildId: older-build'));
    await ensureWorker(dir, { spawnWorker: (command, args, config) => { replacement = spawn(command, args, config); return replacement; }, timeoutMs: 4000 });
    replacement.ref();
    const closed = once(replacement, 'close');
    replacement.kill('SIGKILL');
    await closed;
    await until(() => !existsSync(join(dir, 'worker.handoff')), 3000);
    const next = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root, request: request('old resumed') });
    await until(() => getJob(dir, next.id).status === 'succeeded');
    assert.equal(getJob(dir, held.id).status, 'running');
    assert.equal(calls, 2);
  } finally { release?.(); stop.abort(); await old.catch(() => {}); }
});

test('failed replacement retries only dead candidates and leaves old scheduler serving', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-retry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'store');
  const request = prompt => ({ runner: 'agent', prompt, lifetime: 'independent' });
  const first = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root, request: request('held') });
  let release;
  const stop = new AbortController();
  const old = runWorker({ storeDir: dir, pollMs: 5, signal: stop.signal, runners: { agent: async job => {
    if (job.id === first.id) await new Promise(resolve => { release = resolve; });
    return { summary: 'served by old' };
  } } });
  try {
    await until(() => getJob(dir, first.id).status === 'running');
    const lock = join(dir, 'worker.lock');
    writeFileSync(lock, readFileSync(lock, 'utf8').replace(/buildId: .*/, 'buildId: old-build'));
    let attempts = 0;
    await assert.rejects(ensureWorker(dir, { retries: 1, timeoutMs: 1500, spawnWorker: () => {
      attempts++;
      return spawn(process.execPath, ['-e', 'process.exit(17)'], { stdio: 'ignore' });
    } }), /after 2 attempts.*exited.*worker.log/);
    assert.equal(attempts, 2);
    const second = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root, request: request('still served') });
    await until(() => getJob(dir, second.id).status === 'succeeded');
    assert.equal(getJob(dir, first.id).status, 'running');
    assert.equal(existsSync(join(dir, 'worker.next.lock')), false);
  } finally { release?.(); stop.abort(); await old; }
});

test('old workflow children continue after handoff and replacement owns new roots', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-rolling-child-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'store');
  const request = (runner, prompt) => ({ runner, prompt, lifetime: 'independent', options: runner === 'shell' ? { command: 'printf ready' } : {} });
  const parent = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root, request: request('router', 'parent') });
  let releaseParent, childRuns = 0;
  const stop = new AbortController();
  const old = runWorker({ storeDir: dir, pollMs: 5, concurrency: 3, signal: stop.signal, runners: {
    router: async (_, { submitChild, getChild }) => {
      await new Promise(resolve => { releaseParent = resolve; });
      const child = submitChild(request('agent', 'child'));
      return { summary: (await getChild(child.id)).summary };
    },
    agent: async () => { childRuns++; return { summary: 'old child' }; },
  } });
  let replacement;
  try {
    await until(() => getJob(dir, parent.id).status === 'routing');
    const lock = join(dir, 'worker.lock');
    writeFileSync(lock, readFileSync(lock, 'utf8').replace(/buildId: .*/, 'buildId: old-build'));
    await ensureWorker(dir, { spawnWorker: (command, args, options) => { replacement = spawn(command, args, options); return replacement; }, timeoutMs: 4000 });
    const newRoot = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root, request: request('shell', 'new root') });
    await until(() => getJob(dir, newRoot.id).status === 'succeeded', 3000);
    releaseParent();
    await until(() => getJob(dir, parent.id).status === 'succeeded', 3000);
    await old;
    assert.equal(childRuns, 1);
    assert.equal(getJob(dir, parent.id).summary, 'old child');
  } finally {
    releaseParent?.(); stop.abort(); await old.catch(() => {});
    if (replacement?.exitCode === null && replacement.signalCode === null) { replacement.ref(); const closed = once(replacement, 'close'); replacement.kill('SIGTERM'); await closed; }
  }
});

test('notice failure cannot overwrite successful runner outcome', async () => {
  const f = fixture([{ id: 'job' }]);
  f.store.writeNotice = () => { throw new Error('notice unavailable'); };
  const worker = await running(f, { agent: async () => ({ summary: 'completed' }) });
  try {
    await until(() => f.items.get('job').status === 'succeeded');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(f.items.get('job').summary, 'completed');
  } finally { await worker.stop(); }
});

test('corrupt worker inventory stops recovery before launching anything', async () => {
  const f = fixture([{ id: 'queued' }]);
  f.store.listWorkerJobs = () => { throw new Error('corrupt running job'); };
  let launches = 0;
  await assert.rejects(runWorker({ storeDir: '/ignored', store: f.store, signal: AbortSignal.abort(),
    runners: { agent: async () => { launches++; } } }), /corrupt running job/);
  assert.equal(launches, 0);
});

test('corrupt inventory aborts and awaits an active runner before stopping the worker', async () => {
  const f = fixture([{ id: 'running' }]);
  let aborted = false;
  const stop = new AbortController();
  const work = runWorker({ storeDir: '/unused', store: f.store, pollMs: 5, signal: stop.signal,
    runners: { agent: async (_, { signal }) => {
      await new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true }));
    } } });
  try {
    await until(() => f.items.get('running').status === 'running');
    f.store.listWorkerJobs = () => { throw new Error('corrupt running job'); };
    await assert.rejects(work, /corrupt running job/);
    assert.equal(aborted, true);
    assert.equal(f.items.get('running').status, 'cancelled');
  } finally { stop.abort(); await work.catch(() => {}); }
});

test('unresponsive live worker lock cannot be replaced or stolen', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-live-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = join(dir, 'worker.lock');
  writeFileSync(lock, `pid: ${process.pid}\ntoken: blocked-socket\nprotocolVersion: 2\n`);
  const old = new Date(Date.now() - 20000);
  utimesSync(lock, old, old);
  let launches = 0;
  await assert.rejects(ensureWorker(dir, { timeoutMs: 200, spawnWorker: () => { launches++; throw new Error('spawned duplicate'); } }), /unresponsive|alive|owner/i);
  assert.equal(launches, 0);
  await assert.rejects(runWorker({ storeDir: dir, signal: AbortSignal.abort() }), /already running|unresponsive|alive|owner/i);
  assert.equal(existsSync(lock), true);
});

test('detached worker waits out a recent unverifiable lock and becomes ready', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'wrk-restart-'));
  const storeDir = join(temp, 'store');
  mkdirSync(storeDir);
  const lock = join(storeDir, 'worker.lock');
  writeFileSync(lock, 'pid: 999999\ntoken: old-unverified\nstartedAt: 1\n');
  const old = new Date(Date.now() - 9600);
  utimesSync(lock, old, old);
  let child;
  try {
    await ensureWorker(storeDir, { timeoutMs: 4500, spawnWorker: (command, args, options) => {
      child = spawn(command, args, options);
      return child;
    } });
    assert.ok(child?.pid);
  } finally {
    if (child?.exitCode === null && child.signalCode === null) {
      child.ref();
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      await closed;
    }
    rmSync(temp, { recursive: true, force: true });
  }
});

test('non-replacement startup build rejects competing owners without touching them', async () => {
  for (const [label, observedBuild, spawnError] of [
    ['different', 'a'.repeat(64), false],
    ['missing', undefined, false],
    ['malformed', 'unsafe\nvalue', false],
    ['failed launch', 'a'.repeat(64), true],
    ['failed launch transient ping', 'a'.repeat(64), true],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'wrk-start-build-'));
    const lock = join(dir, 'worker.lock');
    let child, server, socket;
    try {
      const expected = (await fixtureIdentity(dir)).buildId;
      assert.notEqual(observedBuild, expected);
      const token = randomUUID();
      socket = join('/tmp', `pi-wrk-${process.getuid()}`, `${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32)}-${token}.sock`);
      let handoffs = 0, launches = 0, pings = 0, lockBytes;
      server = createServer(connection => {
        connection.on('data', () => { handoffs++; connection.end('handoff-ok\n'); });
        if (label === 'failed launch transient ping' && ++pings === 1) connection.end();
        else setTimeout(() => { if (!connection.destroyed) connection.end(`${token}\n`); }, 5);
      });
      await assert.rejects(ensureWorker(dir, { timeoutMs: 2000, retries: 2, spawnWorker: () => {
        assert.equal(++launches, 1, 'do not retry against a competing owner');
        child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        server.listen(socket, () => {
          lockBytes = YAML.stringify({ pid: child.pid, token, protocolVersion: 3, ...(observedBuild === undefined ? {} : { buildId: observedBuild }) });
          writeFileSync(lock, lockBytes);
          if (spawnError) child.emit('error', new Error('simulated launch failure'));
        });
        return child;
      } }), error => {
        if (label === 'failed launch transient ping') assert.match(error.message, /owner unverified/);
        else assert.match(error.message, new RegExp(`caller expected build=${expected}; observed build=${observedBuild && /^[0-9a-f]{64}$/i.test(observedBuild) ? observedBuild : 'unknown'}`));
        assert.doesNotMatch(error.message, /unsafe|value|replacement/);
        return true;
      }, label);
      assert.equal(launches, 1, label);
      assert.equal(readFileSync(lock, 'utf8'), lockBytes, label);
      assert.equal(child.exitCode, null, label);
      assert.equal(child.signalCode, null, label);
      assert.equal(child.killed, false, label);
      assert.doesNotThrow(() => process.kill(child.pid, 0), label);
      assert.equal(handoffs, 0, label);
      assert.equal(existsSync(socket), true, label);
      assert.equal(await new Promise((resolvePing, reject) => {
        const connection = createConnection(socket);
        connection.on('data', data => resolvePing(data.toString().trim()));
        connection.on('error', reject);
      }), token, label);
    } finally {
      if (child?.exitCode === null && child.signalCode === null) {
        child.ref(); const closed = once(child, 'close'); child.kill('SIGTERM'); await closed;
      }
      if (server?.listening) await new Promise(resolveClosed => server.close(resolveClosed));
      if (socket) rmSync(socket, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('non-replacement startup build accepts a real same-build worker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-start-healthy-'));
  let child;
  try {
    const expected = (await fixtureIdentity(dir)).buildId;
    await ensureWorker(dir, { timeoutMs: 4000, spawnWorker: (command, args, options) => {
      child = spawn(command, args, options); return child;
    } });
    assert.equal(YAML.parse(readFileSync(join(dir, 'worker.lock'), 'utf8')).buildId, expected);
    assert.ok(child?.pid);
  } finally {
    if (child?.exitCode === null && child.signalCode === null) {
      child.ref(); const closed = once(child, 'close'); child.kill('SIGTERM'); await closed;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureWorker rejects an incompatible worker appearing during startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-old-start-'));
  const sock = join('/tmp', `pi-wrk-${process.getuid()}`, `${createHash('sha256').update(dir).digest('hex').slice(0, 32)}.sock`);
  const script = `const fs = require('node:fs'); const net = require('node:net');
    fs.mkdirSync(require('node:path').dirname(${JSON.stringify(sock)}), { recursive: true, mode: 0o700 });
    try { fs.unlinkSync(${JSON.stringify(sock)}); } catch {}
    const server = net.createServer(connection => connection.end('old-token\\n'));
    server.listen(${JSON.stringify(sock)}, () => fs.writeFileSync(${JSON.stringify(join(dir, 'worker.lock'))}, 'token: old-token\\nstartedAt: 1\\n'));`;
  let child;
  try {
    await assert.rejects(ensureWorker(dir, { timeoutMs: 3000, spawnWorker: () => {
      child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
      return child;
    } }), /restart.*drain|drain.*restart/i);
    assert.equal(child.exitCode, null);
  } finally {
    if (child?.exitCode === null && child.signalCode === null) {
      child.ref(); const closed = once(child, 'close'); child.kill('SIGTERM'); await closed;
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(sock, { force: true });
  }
});

test('ensureWorker reports a startup error rather than accepting dead worker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-start-'));
  try { await assert.rejects(ensureWorker(dir, { workerCommand: '/no/such/node', timeoutMs: 200 }), /worker|spawn|ENOENT/i); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});


test('conditional jobs wait, skip mismatches, and survive a worker restart in real YAML', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-condition-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'wrk');
  const request = prompt => ({ runner: 'agent', prompt, options: {}, lifetime: 'independent' });
  const first = admitJob(dir, { ownerId: 'one', projectRoot: root, cwd: root, request: request('first') });
  const second = admitJob(dir, { ownerId: 'one', projectRoot: root, cwd: root, request: request('second'), condition: '~&&', predecessorId: first.id });
  const third = admitJob(dir, { ownerId: 'one', projectRoot: root, cwd: root, request: request('third'), condition: '||', predecessorId: second.id });
  const other = admitJob(dir, { ownerId: 'two', projectRoot: root, cwd: root, request: request('other') });
  let resolveFirst;
  const seen = [];
  const runners = { agent: async job => {
    seen.push(job.request.prompt);
    if (job.id === first.id) await new Promise(resolve => { resolveFirst = resolve; });
    return { summary: 'ordinary text is not a semantic verdict' };
  } };
  const worker = await running(null, runners, { store: undefined, storeDir: dir });
  try {
    await until(() => getJob(dir, first.id).status === 'running' && getJob(dir, other.id).status === 'succeeded');
    assert.equal(getJob(dir, second.id).status, 'queued');
    resolveFirst();
    await until(() => getJob(dir, first.id).status === 'succeeded');
  } finally { resolveFirst?.(); await worker.stop(); }
  const restarted = await running(null, runners, { store: undefined, storeDir: dir });
  try {
    await until(() => getJob(dir, second.id).status === 'skipped' && getJob(dir, third.id).status === 'skipped');
    assert.deepEqual(seen.sort(), ['first', 'other']);
    assert.match(getJob(dir, second.id).error, /predecessor|verdict/i);
    assert.equal(getJob(dir, third.id).status, 'skipped');
  } finally { await restarted.stop(); }
});

test('worker applies status and explicit semantic edges; cancellation never satisfies OR', async () => {
  const f = fixture([
    { id: 'ok', status: 'succeeded', verdict: 'failure' },
    { id: 'bad', status: 'failed' },
    { id: 'bad-with-verdict', status: 'failed', verdict: 'failure' },
    { id: 'cancel', status: 'cancelled' },
    ...[['and', '&&', 'ok'], ['or', '||', 'bad'], ['semantic-fail', '~||', 'ok'],
      ['semantic-miss', '~&&', 'bad'], ['semantic-failed-run', '~||', 'bad-with-verdict'], ['cancel-or', '||', 'cancel']].map(([id, condition, predecessorId]) => ({ id, condition, predecessorId })),
  ]);
  const seen = [];
  const worker = await running(f, { agent: async job => { seen.push(job.id); return {}; } });
  try {
    await until(() => ['and', 'or', 'semantic-fail', 'semantic-miss', 'semantic-failed-run', 'cancel-or'].every(id => ['succeeded', 'skipped'].includes(f.items.get(id).status)));
    assert.deepEqual(seen.sort(), ['and', 'or', 'semantic-fail', 'semantic-failed-run']);
    assert.equal(f.items.get('cancel-or').status, 'skipped');
  } finally { await worker.stop(); }
});

test('real-store worker release retains explicit verdict across owner writes and restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-verdict-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'wrk');
  const request = prompt => ({ runner: 'agent', prompt, lifetime: 'independent', options: {} });
  const parent = admitJob(dir, { ownerId: 'session-a', projectRoot: root, cwd: root, request: request('parent') });
  const child = admitJob(dir, { ownerId: 'session-a', projectRoot: root, cwd: root, request: request('child'), condition: '~&&', predecessorId: parent.id });
  const other = admitJob(dir, { ownerId: 'session-b', projectRoot: root, cwd: root, request: request('other') });
  let release;
  const seen = [];
  const runners = { agent: async job => {
    seen.push(job.id);
    if (job.id === parent.id) await new Promise(resolve => { release = resolve; });
    return { summary: 'ordinary text says failure' };
  } };
  const worker = await running(null, runners, { store: undefined, storeDir: dir });
  try {
    await until(() => getJob(dir, parent.id).status === 'running' && getJob(dir, other.id).status === 'succeeded');
    assert.equal(getJob(dir, child.id).status, 'queued');
    const { recordVerdict, updateJob } = await import('../src/store.mjs');
    recordVerdict(dir, parent.id, 'success');
    updateJob(dir, parent.id, { summary: 'owner acknowledged' });
    assert.equal(getJob(dir, parent.id).verdict, 'success');
    const script = `import { updateJob } from ${JSON.stringify(new URL('../src/store.mjs', import.meta.url).href)};
      for (let i = 0; i < 40; i++) {
        updateJob(process.argv[1], process.argv[2], { summary: 'owner ' + i });
        if (i === 0) process.stdout.write('ready\\n');
        await new Promise(resolve => setTimeout(resolve, 1));
      }`;
    const writer = spawn(process.execPath, ['--input-type=module', '-e', script, dir, parent.id], { stdio: ['ignore', 'pipe', 'inherit'] });
    await once(writer.stdout, 'data');
    release();
    const [code] = await once(writer, 'close');
    assert.equal(code, 0);
    await until(() => getJob(dir, parent.id).status === 'succeeded');
  } finally { release?.(); await worker.stop(); }
  const restarted = await running(null, runners, { store: undefined, storeDir: dir });
  try {
    await until(() => getJob(dir, child.id).status === 'succeeded');
    assert.equal(getJob(dir, parent.id).verdict, 'success');
    assert.equal(seen.filter(id => id === child.id).length, 1);
  } finally { await restarted.stop(); }
});

test('uncertain predecessor visibly skips conditional successor without starting unrelated work', async () => {
  const f = fixture([{ id: 'unknown', status: 'running', verdict: 'failure' },
    { id: 'dependent', condition: '~||', predecessorId: 'unknown' }, { id: 'unrelated' }]);
  let launches = 0;
  const worker = await running(f, { agent: async () => { launches++; return {}; } });
  try {
    await until(() => f.items.get('unknown').status === 'uncertain' && f.items.get('dependent').status === 'skipped');
    assert.match(f.items.get('dependent').error, /uncertain/);
    assert.equal(f.items.get('unrelated').status, 'queued');
    assert.equal(launches, 0);
  } finally { await worker.stop(); }
});

test('detached worker gives each routed child a different name and carries it into agent metadata', async () => {
  const f = fixture([{ id: 'route', name: 'act.rock.0', request: { runner: 'router' } }]);
  const seen = [];
  const worker = await running(f, {
    router: async (_job, context) => {
      const one = context.submitChild({ runner: 'agent', prompt: 'one', options: {} });
      const two = context.submitChild({ runner: 'agent', prompt: 'two', options: {} });
      await Promise.all([context.getChild(one.id), context.getChild(two.id)]);
      return { summary: 'done' };
    },
    agent: async job => { seen.push(job); return { summary: 'done' }; },
  });
  try {
    await until(() => f.items.get('route').status === 'succeeded');
    assert.equal(seen.length, 2);
    assert.match(seen[0].name, /^[a-z]+\.[a-z]+\.[0-9]$/);
    assert.notEqual(seen[0].name, seen[1].name);
    assert.equal(seen[0].request.options.name, undefined);
  } finally { await worker.stop(); }
});

test('worker removes owned clean source worktree on success and retains result branch', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-owned-worker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => { const result = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com');
  writeFileSync(join(root, 'README'), 'base'); git('add', 'README'); git('commit', '-qm', 'base');
  const space = createJobWorkspace(root, git('rev-parse', 'HEAD'));
  const f = fixture([{ id: 'owned', workspace: space, projectRoot: space.projectRoot, cwd: space.cwd }]);
  const worker = await running(f, { agent: async () => {
    const result = spawnSync('git', ['-c', 'commit.gpgsign=false', '-C', space.projectRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'result']);
    assert.equal(result.status, 0);
    return { summary: 'done' };
  } });
  try {
    await until(() => !existsSync(space.projectRoot));
    assert.equal(f.items.get('owned').status, 'succeeded');
    assert.equal(git('branch', '--list', space.branch).includes('source-'), true);
  } finally { await worker.stop(); }
});

test('worker retains and reports a dirty source worktree instead of deleting it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-owned-dirty-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => { const result = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com');
  writeFileSync(join(root, 'README'), 'base'); git('add', 'README'); git('commit', '-qm', 'base');
  const space = createJobWorkspace(root, git('rev-parse', 'HEAD'));
  const f = fixture([{ id: 'dirty-owned', workspace: space, projectRoot: space.projectRoot, cwd: space.cwd }]);
  const worker = await running(f, { agent: async () => { writeFileSync(join(space.projectRoot, 'dirty.txt'), 'keep'); return { summary: 'done' }; } });
  try {
    await until(() => f.items.get('dirty-owned').workspace?.cleaned === false);
    assert.equal(readFileSync(join(space.projectRoot, 'dirty.txt'), 'utf8'), 'keep');
    assert.match(f.items.get('dirty-owned').summary, /retained dirty source worktree/);
    assert.match(f.items.get('dirty-owned').summary, /wrk-source-/);
  } finally { await worker.stop(); }
});

test('queued cancellation cleans a source worktree without launching the runner', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-owned-cancel-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => { const result = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com');
  writeFileSync(join(root, 'README'), 'base'); git('add', 'README'); git('commit', '-qm', 'base');
  const space = createJobWorkspace(root, git('rev-parse', 'HEAD'));
  const f = fixture([{ id: 'cancel-owned', workspace: space, projectRoot: space.projectRoot, cwd: space.cwd, lifetime: 'session' }]);
  f.store.ownerAlive = () => false;
  const worker = await running(f, { agent: async () => { assert.fail('cancelled job launched'); } });
  try {
    await until(() => f.items.get('cancel-owned').status === 'cancelled' && !existsSync(space.projectRoot));
    assert.equal(f.items.get('cancel-owned').workspace.cleaned, true);
  } finally { await worker.stop(); }
});

test('skipped conditional job cleans its owned source worktree', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-owned-skipped-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => { const result = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com');
  writeFileSync(join(root, 'README'), 'base'); git('add', 'README'); git('commit', '-qm', 'base');
  const space = createJobWorkspace(root, git('rev-parse', 'HEAD'));
  const f = fixture([{ id: 'previous', status: 'failed' }, { id: 'skipped-owned', predecessorId: 'previous', condition: '&&', workspace: space, projectRoot: space.projectRoot, cwd: space.cwd }]);
  const worker = await running(f, { agent: async () => { assert.fail('unsatisfied conditional job launched'); } });
  try {
    await until(() => f.items.get('skipped-owned').status === 'skipped');
    assert.equal(existsSync(space.projectRoot), false);
    assert.equal(f.items.get('skipped-owned').workspace.cleaned, true);
  } finally { await worker.stop(); }
});

test('worker restart reconciles terminal owned worktree left before cleanup', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-owned-restart-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => { const result = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.com');
  writeFileSync(join(root, 'README'), 'base'); git('add', 'README'); git('commit', '-qm', 'base');
  const space = createJobWorkspace(root, git('rev-parse', 'HEAD'));
  const f = fixture([{ id: 'completed-before-crash', status: 'succeeded', workspace: space, projectRoot: space.projectRoot, cwd: space.cwd }]);
  const worker = await running(f, { agent: async () => { assert.fail('terminal job relaunched'); } });
  try {
    await until(() => !existsSync(space.projectRoot));
    assert.equal(f.items.get('completed-before-crash').status, 'succeeded');
    assert.equal(f.items.get('completed-before-crash').workspace.cleaned, true);
  } finally { await worker.stop(); }
});

test('file-in reuses responsive compatible owner despite a build change', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-file-in-owner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'store');
  const stop = new AbortController();
  const old = runWorker({ storeDir: dir, pollMs: 5, signal: stop.signal });
  try {
    await until(() => existsSync(join(dir, 'worker.lock')));
    const lock = join(dir, 'worker.lock');
    writeFileSync(lock, readFileSync(lock, 'utf8').replace(/buildId: .*/, 'buildId: older-compatible-build'));
    await ensureFileInWorker(dir, { spawnWorker: () => { assert.fail('file-in started a replacement'); } });
    assert.equal(existsSync(join(dir, 'worker.next.lock')), false);
  } finally { stop.abort(); await old; }
});

test('stale caller reports replacement identity without disturbing live jobs', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-stale-caller-'));
  const fixtureRoot = join(root, 'checkout');
  const dir = join(root, 'store');
  mkdirSync(fixtureRoot);
  for (const name of ['src', 'bin']) cpSync(new URL(`../${name}`, import.meta.url), join(fixtureRoot, name), { recursive: true });
  cpSync(new URL('../docs/sorted_short_words.csv', import.meta.url), join(fixtureRoot, 'docs/sorted_short_words.csv'), { recursive: true });
  symlinkSync(resolve('node_modules'), join(fixtureRoot, 'node_modules'), 'dir');
  const workerPath = join(fixtureRoot, 'src/worker.mjs');
  const words = join(fixtureRoot, 'docs/sorted_short_words.csv');
  const build = () => {
    const files = [...readdirSync(join(fixtureRoot, 'src')).filter(name => name.endsWith('.mjs')).map(name => `./${name}`), '../bin/pi-wrk.mjs', '../docs/sorted_short_words.csv'].sort();
    return createHash('sha256').update(files.map(name => `${name}\0${readFileSync(resolve(fixtureRoot, 'src', name)).toString('base64')}`).join('\0')).digest('hex');
  };
  const load = async label => import(`${pathToFileURL(workerPath).href}?${label}`);
  const originalBuild = build();
  const incumbent = await load('incumbent');
  const job = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root,
    request: { runner: 'agent', prompt: 'hold', lifetime: 'independent' } });
  let release, runs = 0, next;
  const children = [];
  const stop = new AbortController();
  const old = incumbent.runWorker({ storeDir: dir, pollMs: 5, signal: stop.signal, runners: {
    agent: async () => { runs++; await new Promise(resolve => { release = resolve; }); return { summary: 'done' }; },
  } });
  const lock = name => YAML.parse(readFileSync(join(dir, name), 'utf8'));
  const launched = (command, args, config) => {
    next = spawn(command, [join(fixtureRoot, 'bin/pi-wrk.mjs'), ...args.slice(1)], config);
    children.push(next);
    return next;
  };
  try {
    await until(() => getJob(dir, job.id).status === 'running', 4000);
    assert.equal(lock('worker.lock').buildId, originalBuild);
    appendFileSync(words, '\ncaller-a');
    const buildA = build();
    const callerA = await load('caller-a');
    appendFileSync(words, '\nworker-b');
    const buildB = build();
    assert.equal(new Set([originalBuild, buildA, buildB]).size, 3);
    let first;
    await assert.rejects(callerA.ensureWorker(dir, { spawnWorker: launched, timeoutMs: 4000 }), error => { first = error; return /build/.test(error.message); });
    assert.match(first.message, new RegExp(buildA));
    assert.match(first.message, new RegExp(buildB));
    await until(() => existsSync(join(dir, 'worker.next.lock')), 4000);
    assert.equal(children.length, 1);
    assert.equal(existsSync(join(dir, 'worker.handoff')), false, 'first refusal cannot hand off');
    const oldLock = readFileSync(join(dir, 'worker.lock'), 'utf8');
    const nextLock = readFileSync(join(dir, 'worker.next.lock'), 'utf8');
    const oldToken = lock('worker.lock').token;
    const successorToken = lock('worker.next.lock').token;
    assert.equal(lock('worker.next.lock').replaces, oldToken);
    let second;
    await assert.rejects(callerA.ensureWorker(dir, { spawnWorker: () => assert.fail('extra launch') }), error => { second = error; return /build/.test(error.message); });
    assert.match(second.message, new RegExp(`incumbent token=${oldToken}`));
    assert.match(second.message, new RegExp(`successor replaces=${oldToken}`));
    assert.match(second.message, new RegExp(`caller expected build=${buildA}`));
    assert.match(second.message, new RegExp(`successor observed build=${buildB}`));
    assert.match(second.message, /mismatch: build;/);
    assert.doesNotMatch(second.message, /old worker remains serving/);
    assert.equal(readFileSync(join(dir, 'worker.lock'), 'utf8'), oldLock);
    assert.equal(readFileSync(join(dir, 'worker.next.lock'), 'utf8'), nextLock);
    assert.equal(getJob(dir, job.id).status, 'running');
    assert.equal(runs, 1);
    assert.equal(next.exitCode, null);
    assert.equal(next.signalCode, null);
    assert.equal(YAML.parse(readFileSync(join(dir, 'worker.handoff'), 'utf8')).old, oldToken);
    const callerB = await load('caller-b');
    await callerB.ensureWorker(dir, { spawnWorker: () => assert.fail('extra launch') });
    release();
    await until(() => !existsSync(join(dir, 'worker.next.lock')) &&
      lock('worker.lock').token === successorToken && lock('worker.lock').buildId === buildB, 4000);
    let timer;
    try {
      await Promise.race([old, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('incumbent did not drain')), 4000); })]);
    } finally { clearTimeout(timer); }
    assert.equal(getJob(dir, job.id).status, 'succeeded');
    assert.equal(runs, 1);
  } finally {
    release?.(); stop.abort(); await old.catch(() => {});
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      child.ref(); const closed = once(child, 'close'); child.kill('SIGTERM'); await closed;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('responsive successors with wrong ownership, protocol, or unsafe fields are refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-identity-'));
  const stop = new AbortController();
  const old = runWorker({ storeDir: dir, signal: stop.signal, pollMs: 5 });
  const nextPath = join(dir, 'worker.next.lock');
  const servers = [];
  try {
    await until(() => existsSync(join(dir, 'worker.lock')));
    const incumbent = YAML.parse(readFileSync(join(dir, 'worker.lock'), 'utf8'));
    writeFileSync(join(dir, 'worker.lock'), YAML.stringify({ ...incumbent, buildId: 'a'.repeat(64) }));
    const token = randomUUID();
    const prefix = createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32);
    const base = join('/tmp', `pi-wrk-${process.getuid()}`);
    for (const [label, protocolVersion, replaces, expected] of [
      ['ownership', 3, randomUUID(), 'ownership'],
      ['protocol', 2, incumbent.token, 'protocol'],
      ['unsafe', 3, '../\nprivate-path', 'ownership'],
      ['long', 3, 'x'.repeat(10000), 'ownership'],
      ['missing', 3, undefined, 'ownership'],
    ]) {
      const socket = join(base, `${prefix}${protocolVersion === 3 ? `-${token}` : ''}.sock`);
      const server = createServer(connection => connection.end(`${token}\n`));
      servers.push({ server, socket });
      server.listen(socket); await once(server, 'listening');
      writeFileSync(nextPath, YAML.stringify({ pid: process.pid, token, replaces, protocolVersion, buildId: incumbent.buildId }));
      let error;
      await assert.rejects(ensureWorker(dir, { spawnWorker: () => assert.fail('unsafe launch') }), cause => { error = cause; return true; });
      assert.match(error.message, new RegExp(`mismatch:.*${expected}`), label);
      assert.match(error.message, new RegExp(`incumbent token=${incumbent.token}`));
      assert.match(error.message, new RegExp(`caller expected build=${incumbent.buildId}; successor observed build=${incumbent.buildId}`));
      assert.match(error.message, new RegExp(`mismatch: ${expected};`));
      if (label === 'ownership') assert.match(error.message, new RegExp(`successor replaces=${replaces}`));
      if (label === 'protocol') assert.match(error.message, /caller expected protocol=3; successor observed protocol=2/);
      if (['unsafe', 'long', 'missing'].includes(label)) {
        assert.match(error.message, /successor replaces=unknown/);
        assert.doesNotMatch(error.message, /private-path|\n|x{100}/);
        assert.ok(error.message.length < 500);
      }
      assert.equal(existsSync(join(dir, 'worker.handoff')), false);
      assert.equal(existsSync(nextPath), true);
      await new Promise(resolve => server.close(resolve));
      servers.pop();
      rmSync(socket, { force: true });
      rmSync(nextPath);
    }
  } finally {
    stop.abort(); await old.catch(() => {});
    for (const { server, socket } of servers) { await new Promise(resolve => server.close(resolve)); rmSync(socket, { force: true }); }
    rmSync(dir, { recursive: true, force: true });
  }
});

async function fixtureIdentity(dir) {
  const stop = new AbortController();
  const worker = runWorker({ storeDir: dir, pollMs: 5, signal: stop.signal });
  try {
    await until(() => existsSync(join(dir, 'worker.lock')));
    return YAML.parse(readFileSync(join(dir, 'worker.lock'), 'utf8'));
  } finally { stop.abort(); await worker.catch(() => {}); }
}

const pendingProbe = `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureWorker } from ${JSON.stringify(new URL('../src/worker.mjs', import.meta.url).href)};
try {
  await ensureWorker(process.argv[1], { spawnWorker: () => {
    writeFileSync(join(process.argv[1], 'launched'), 'yes');
    throw new Error('unsafe launch');
  } });
  console.log('ready');
} catch (error) {
  console.log('rejected: ' + error.message);
}
`;

test('special pending FIFO refuses startup without blocking', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-special-pending-'));
  const path = join(dir, 'worker.next.lock');
  try {
    const fifo = spawnSync('mkfifo', [path], { encoding: 'utf8' });
    assert.equal(fifo.status, 0, fifo.stderr);
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', pendingProbe, dir], { timeout: 2000, encoding: 'utf8' });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.signal, null);
    assert.match(result.stdout, /rejected: pending.*(unknown|unreadable)/i);
    assert.equal(existsSync(join(dir, 'launched')), false);
    assert.equal(lstatSync(path).isFIFO(), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('special pending FIFO leaves compatible incumbent usable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-special-serving-'));
  const stop = new AbortController();
  const worker = runWorker({ storeDir: dir, pollMs: 5, signal: stop.signal });
  const path = join(dir, 'worker.next.lock');
  try {
    await until(() => existsSync(join(dir, 'worker.lock')));
    const lock = readFileSync(join(dir, 'worker.lock'), 'utf8');
    const fifo = spawnSync('mkfifo', [path], { encoding: 'utf8' });
    assert.equal(fifo.status, 0, fifo.stderr);
    const probe = spawn(process.execPath, ['--input-type=module', '-e', pendingProbe, dir], {
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 2000, killSignal: 'SIGKILL',
    });
    let stdout = '', stderr = '';
    probe.stdout.on('data', chunk => { stdout += chunk; });
    probe.stderr.on('data', chunk => { stderr += chunk; });
    const [code, signal] = await once(probe, 'close');
    assert.equal(code, 0, stderr);
    assert.equal(signal, null, 'incumbent probe timed out');
    assert.match(stdout, /ready/);
    assert.equal(existsSync(join(dir, 'launched')), false);
    assert.equal(lstatSync(path).isFIFO(), true);
    assert.equal(readFileSync(join(dir, 'worker.lock'), 'utf8'), lock);
  } finally {
    stop.abort(); await worker.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('empty regular pending record refuses startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-empty-pending-'));
  const path = join(dir, 'worker.next.lock');
  try {
    writeFileSync(path, '');
    await assert.rejects(ensureWorker(dir, { spawnWorker: () => assert.fail('unsafe launch') }), /pending.*unknown/i);
    assert.equal(readFileSync(path, 'utf8'), '');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unreadable pending lock refuses startup without incumbent or with dead incumbent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-unreadable-pending-'));
  const path = join(dir, 'worker.next.lock');
  const invalid = 'pending: [not valid yaml';
  let launches = 0;
  try {
    const original = await fixtureIdentity(dir);
    writeFileSync(path, invalid);
    for (const incumbent of [null, { ...original, pid: spawnSync(process.execPath, ['-e', '']).pid }]) {
      if (incumbent) {
        assert.throws(() => process.kill(incumbent.pid, 0), { code: 'ESRCH' });
        writeFileSync(join(dir, 'worker.lock'), YAML.stringify(incumbent));
      }
      await assert.rejects(ensureWorker(dir, { spawnWorker: () => { launches++; throw new Error('unsafe launch'); } }), /pending.*unknown|pending.*unreadable/i);
      assert.equal(readFileSync(path, 'utf8'), invalid);
      assert.equal(launches, 0);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unreadable pending dangling link refuses startup and remains intact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-unreadable-link-'));
  const path = join(dir, 'worker.next.lock');
  try {
    symlinkSync('missing-target', path);
    await assert.rejects(ensureWorker(dir, { spawnWorker: () => assert.fail('unsafe launch') }), /pending.*unknown|pending.*unreadable/i);
    assert.equal(readlinkSync(path), 'missing-target');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unreadable pending does not displace a compatible serving incumbent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-unreadable-serving-'));
  const stop = new AbortController();
  const worker = runWorker({ storeDir: dir, pollMs: 5, signal: stop.signal });
  const path = join(dir, 'worker.next.lock');
  try {
    await until(() => existsSync(join(dir, 'worker.lock')));
    const old = readFileSync(join(dir, 'worker.lock'), 'utf8');
    const invalid = 'pending: [not valid yaml';
    writeFileSync(path, invalid);
    await ensureWorker(dir, { spawnWorker: () => assert.fail('unneeded launch') });
    assert.equal(readFileSync(path, 'utf8'), invalid);
    assert.equal(readFileSync(join(dir, 'worker.lock'), 'utf8'), old);
  } finally { stop.abort(); await worker.catch(() => {}); rmSync(dir, { recursive: true, force: true }); }
});

test('unreadable pending arriving on final prelaunch ping refuses launch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-unreadable-race-'));
  const path = join(dir, 'worker.next.lock');
  const original = await fixtureIdentity(dir);
  const incumbent = { ...original, buildId: 'a'.repeat(64) };
  const lock = YAML.stringify(incumbent);
  const socket = join('/tmp', `pi-wrk-${process.getuid()}`, `${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32)}-${incumbent.token}.sock`);
  let pings = 0, launches = 0;
  const invalid = 'pending: [not valid yaml';
  const server = createServer(connection => {
    if (++pings === 2) writeFileSync(path, invalid);
    connection.end(`${incumbent.token}\n`);
  });
  try {
    writeFileSync(join(dir, 'worker.lock'), lock);
    server.listen(socket); await once(server, 'listening');
    await assert.rejects(ensureWorker(dir, { spawnWorker: () => { launches++; throw new Error('unsafe launch'); } }), /pending.*unknown|pending.*unreadable/i);
    assert.equal(pings, 2);
    assert.equal(launches, 0);
    assert.equal(readFileSync(path, 'utf8'), invalid);
    assert.equal(readFileSync(join(dir, 'worker.lock'), 'utf8'), lock);
  } finally {
    if (server.listening) await new Promise(resolveClosed => server.close(resolveClosed));
    rmSync(socket, { force: true }); rmSync(dir, { recursive: true, force: true });
  }
});

test('readable pending arriving on final prelaunch ping refuses launch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-readable-race-'));
  const path = join(dir, 'worker.next.lock');
  let server, socket;
  try {
    const original = await fixtureIdentity(dir);
    const incumbent = { ...original, buildId: 'a'.repeat(64) };
    const lock = YAML.stringify(incumbent);
    const pending = YAML.stringify({ ...original, pid: process.pid, token: randomUUID(), replaces: incumbent.token });
    socket = join('/tmp', `pi-wrk-${process.getuid()}`, `${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32)}-${incumbent.token}.sock`);
    let pings = 0, launches = 0;
    server = createServer(connection => {
      if (++pings === 2) writeFileSync(path, pending);
      connection.end(`${incumbent.token}\n`);
    });
    writeFileSync(join(dir, 'worker.lock'), lock);
    server.listen(socket); await once(server, 'listening');
    await assert.rejects(ensureWorker(dir, { retries: 0, spawnWorker: () => { launches++; throw new Error('unsafe launch'); } }), /pending.*owner.*unknown|pending.*changed/i);
    assert.equal(pings, 2);
    assert.equal(launches, 0);
    assert.equal(readFileSync(path, 'utf8'), pending);
    assert.equal(readFileSync(join(dir, 'worker.lock'), 'utf8'), lock);
    assert.equal(existsSync(join(dir, 'worker.handoff')), false);
  } finally {
    if (server?.listening) await new Promise(resolveClosed => server.close(resolveClosed));
    if (socket) rmSync(socket, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unresponsive compatible incumbent is probed once before refusing ownership', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-unresponsive-compatible-'));
  let server, socket;
  try {
    const owner = await fixtureIdentity(dir);
    writeFileSync(join(dir, 'worker.lock'), YAML.stringify(owner));
    socket = join('/tmp', `pi-wrk-${process.getuid()}`, `${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32)}-${owner.token}.sock`);
    let connections = 0, launches = 0;
    server = createServer(() => { connections++; });
    server.listen(socket); await once(server, 'listening');
    await assert.rejects(ensureWorker(dir, { spawnWorker: () => { launches++; throw new Error('unsafe launch'); } }), /cannot prove owner dead/);
    assert.equal(connections, 1);
    assert.equal(launches, 0);
  } finally {
    if (server?.listening) await new Promise(resolveClosed => server.close(resolveClosed));
    if (socket) rmSync(socket, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('malformed incumbent tokens cannot prove ownership', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-malformed-owner-'));
  const socketDir = join('/tmp', `pi-wrk-${process.getuid()}`);
  const socket = join(socketDir, `${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32)}-harmless.sock`);
  let connections = 0, launches = 0;
  const server = createServer(connection => { connections++; connection.end('harmless\n'); });
  try {
    const original = await fixtureIdentity(dir);
    server.listen(socket); await once(server, 'listening');
    for (const token of [null, undefined, '', 42, '../unsafe', 'harmless']) {
      const lock = YAML.stringify({ ...original, token });
      writeFileSync(join(dir, 'worker.lock'), lock);
      const options = { spawnWorker: () => { launches++; throw new Error('unsafe launch'); } };
      await assert.rejects(ensureWorker(dir, options), /cannot prove owner dead/);
      await assert.rejects(ensureFileInWorker(dir, options), /cannot prove owner dead/);
      assert.equal(readFileSync(join(dir, 'worker.lock'), 'utf8'), lock);
      assert.equal(launches, 0);
    }
    assert.equal(connections, 0);
  } finally {
    if (server.listening) await new Promise(resolveClosed => server.close(resolveClosed));
    rmSync(socket, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('malformed pending token cannot stand in for a live successor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-malformed-pending-'));
  try {
    const original = await fixtureIdentity(dir);
    for (const protocolVersion of [3, 2]) {
      const lock = YAML.stringify({ ...original, token: null, protocolVersion });
      writeFileSync(join(dir, 'worker.next.lock'), lock);
      await assert.rejects(ensureWorker(dir, { spawnWorker: () => assert.fail('third scheduler') }), /replacement owner unresponsive/);
      assert.equal(readFileSync(join(dir, 'worker.next.lock'), 'utf8'), lock);
      assert.equal(existsSync(join(dir, 'worker.lock')), false);
    }
    const legacy = YAML.stringify({ ...original, token: null, protocolVersion: 2 });
    writeFileSync(join(dir, 'worker.lock'), legacy);
    rmSync(join(dir, 'worker.next.lock'));
    await assert.rejects(ensureWorker(dir, { spawnWorker: () => assert.fail('third scheduler') }), /cannot prove owner dead/);
    assert.equal(readFileSync(join(dir, 'worker.lock'), 'utf8'), legacy);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('present incumbent with null token refuses unverified ownership', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-null-incumbent-'));
  const token = randomUUID();
  const socketDir = join('/tmp', `pi-wrk-${process.getuid()}`);
  mkdirSync(socketDir, { recursive: true });
  const socket = join(socketDir, `${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32)}-${token}.sock`);
  const server = createServer(connection => connection.end(`${token}\n`));
  try {
    server.listen(socket); await once(server, 'listening');
    // Discover caller build from a disposable worker, not from an exported test seam.
    const stop = new AbortController();
    const owner = runWorker({ storeDir: dir, signal: stop.signal, pollMs: 5 });
    try {
      await until(() => existsSync(join(dir, 'worker.lock')));
      const original = YAML.parse(readFileSync(join(dir, 'worker.lock'), 'utf8'));
      writeFileSync(join(dir, 'worker.lock'), YAML.stringify({ ...original, token: null, buildId: 'a'.repeat(64) }));
      writeFileSync(join(dir, 'worker.next.lock'), YAML.stringify({ pid: process.pid, token, replaces: randomUUID(), protocolVersion: 3, buildId: original.buildId }));
      const oldLock = readFileSync(join(dir, 'worker.lock'), 'utf8');
      const nextLock = readFileSync(join(dir, 'worker.next.lock'), 'utf8');
      await assert.rejects(ensureWorker(dir, { spawnWorker: () => assert.fail('unexpected launch') }), /cannot prove owner dead/);
      assert.equal(readFileSync(join(dir, 'worker.lock'), 'utf8'), oldLock);
      assert.equal(readFileSync(join(dir, 'worker.next.lock'), 'utf8'), nextLock);
      assert.equal(existsSync(join(dir, 'worker.handoff')), false);
    } finally { stop.abort(); await owner.catch(() => {}); }
  } finally {
    await new Promise(resolveClosed => server.close(resolveClosed));
    rmSync(socket, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('responsive pending without incumbent is not verified service even with matching build', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-pending-unpromoted-'));
  const original = await fixtureIdentity(dir);
  const prefix = join('/tmp', `pi-wrk-${process.getuid()}`, createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32));
  try {
    for (const protocolVersion of [2, 3]) {
      const token = protocolVersion === 2 ? 'legacy-pending' : randomUUID();
      const socket = `${prefix}${protocolVersion === 3 ? `-${token}` : ''}.sock`;
      const server = createServer(connection => connection.end(`${token}\n`));
      try {
        server.listen(socket); await once(server, 'listening');
        const lock = YAML.stringify({ ...original, pid: process.pid, token, replaces: randomUUID(), protocolVersion });
        writeFileSync(join(dir, 'worker.next.lock'), lock);
        let launches = 0;
        await assert.rejects(ensureWorker(dir, { spawnWorker: () => { launches++; throw new Error('third scheduler'); } }),
          protocolVersion === 2 ? /mismatch: protocol;/ : /serving.*unverified|serving.*unknown/i);
        assert.equal(launches, 0);
        assert.equal(readFileSync(join(dir, 'worker.next.lock'), 'utf8'), lock);
        assert.equal(existsSync(join(dir, 'worker.lock')), false);
      } finally {
        if (server.listening) await new Promise(resolveClosed => server.close(resolveClosed));
        rmSync(socket, { force: true });
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('responsive pending successor without incumbent reports unknown ownership, not service', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-pending-no-incumbent-'));
  const token = randomUUID();
  const socketDir = join('/tmp', `pi-wrk-${process.getuid()}`);
  mkdirSync(socketDir, { recursive: true });
  const socket = join(socketDir, `${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32)}-${token}.sock`);
  const server = createServer(connection => connection.end(`${token}\n`));
  try {
    server.listen(socket); await once(server, 'listening');
    writeFileSync(join(dir, 'worker.next.lock'), YAML.stringify({ pid: process.pid, token, replaces: randomUUID(), protocolVersion: 3, buildId: 'a'.repeat(64) }));
    let error;
    await assert.rejects(ensureWorker(dir, { spawnWorker: () => assert.fail('third worker') }), cause => { error = cause; return true; });
    assert.match(error.message, /mismatch: build; incumbent token=unknown/);
    assert.doesNotMatch(error.message, /old worker remains serving|mismatch: ownership/);
    assert.equal(existsSync(join(dir, 'worker.next.lock')), true);
  } finally {
    await new Promise(resolveClosed => server.close(resolveClosed));
    rmSync(socket, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

async function delayedSuccessorFixture(protocolVersion, publishPending = true) {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-delayed-successor-'));
  let original;
  try { original = await fixtureIdentity(dir); }
  catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
  const incumbent = { ...original, buildId: 'a'.repeat(64) };
  const successor = { ...original, token: protocolVersion === 3 ? randomUUID() : 'legacy-token', replaces: incumbent.token, protocolVersion };
  const base = join('/tmp', `pi-wrk-${process.getuid()}`, createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32));
  const oldSocket = `${base}-${incumbent.token}.sock`;
  const nextSocket = `${base}${protocolVersion === 3 ? `-${successor.token}` : ''}.sock`;
  let handoffs = 0, pings = 0;
  const oldServer = createServer(connection => {
    connection.on('data', data => {
      if (JSON.parse(data.toString()).action === 'handoff') {
        handoffs++;
        writeFileSync(join(dir, 'worker.handoff'), YAML.stringify({ old: incumbent.token, next: successor.token }));
        connection.end('handoff-ok\n');
      }
    });
    setTimeout(() => { if (!connection.destroyed) connection.end(`${incumbent.token}\n`); }, 10).unref();
  });
  const nextServer = createServer(connection => {
    const wait = ++pings === 1 ? 500 : 10;
    setTimeout(() => { if (!connection.destroyed) connection.end(`${successor.token}\n`); }, wait).unref();
  });
  const close = async () => {
    for (const server of [oldServer, nextServer]) {
      if (server.listening) await new Promise(resolveClosed => server.close(resolveClosed));
    }
    rmSync(oldSocket, { force: true }); rmSync(nextSocket, { force: true });
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    oldServer.listen(oldSocket); await once(oldServer, 'listening');
    nextServer.listen(nextSocket); await once(nextServer, 'listening');
    writeFileSync(join(dir, 'worker.lock'), YAML.stringify(incumbent));
    if (publishPending) writeFileSync(join(dir, 'worker.next.lock'), YAML.stringify(successor));
    const locks = publishPending ? ['worker.lock', 'worker.next.lock'].map(name => readFileSync(join(dir, name), 'utf8')) : null;
    return {
      dir, incumbent, successor, locks,
      get handoffs() { return handoffs; }, get pings() { return pings; },
      close,
    };
  } catch (error) { await close(); throw error; }
}

test('delayed incompatible pending successor cannot receive handoff', async () => {
  const f = await delayedSuccessorFixture(2);
  let launches = 0;
  try {
    await assert.rejects(ensureWorker(f.dir, { timeoutMs: 2500, spawnWorker: () => { launches++; throw new Error('extra launch'); } }), /mismatch: protocol;/);
    assert.ok(f.pings >= 2);
    assert.equal(f.handoffs, 0);
    assert.equal(launches, 0);
    assert.equal(existsSync(join(f.dir, 'worker.handoff')), false);
    assert.deepEqual(['worker.lock', 'worker.next.lock'].map(name => readFileSync(join(f.dir, name), 'utf8')), f.locks);
  } finally { await f.close(); }
});

test('delayed compatible pending successor receives handoff', async () => {
  const f = await delayedSuccessorFixture(3);
  try {
    await ensureWorker(f.dir, { timeoutMs: 2500, spawnWorker: () => assert.fail('extra launch') });
    assert.ok(f.pings >= 2);
    assert.equal(f.handoffs, 1);
    assert.equal(YAML.parse(readFileSync(join(f.dir, 'worker.handoff'), 'utf8')).old, f.incumbent.token);
    assert.deepEqual(['worker.lock', 'worker.next.lock'].map(name => readFileSync(join(f.dir, name), 'utf8')), f.locks);
  } finally { await f.close(); }
});

test('incomplete regular pending record during replacement polling is retried', async () => {
  const f = await delayedSuccessorFixture(3, false);
  const path = join(f.dir, 'worker.next.lock');
  let timer, launches = 0;
  try {
    await ensureWorker(f.dir, { timeoutMs: 1500, spawnWorker: () => {
      launches++;
      writeFileSync(path, 'pid: &owner 123\ncopy: *ow');
      timer = setTimeout(() => writeFileSync(path, YAML.stringify(f.successor)), 120);
      return { unref() {}, once() {}, exitCode: null, signalCode: null };
    } });
    assert.equal(launches, 1);
    assert.equal(f.handoffs, 1);
  } finally { clearTimeout(timer); await f.close(); }
});

test('newly launched responsive legacy successor reports protocol mismatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrk-launched-legacy-'));
  const stop = new AbortController();
  const old = runWorker({ storeDir: dir, signal: stop.signal, pollMs: 5 });
  let child, server, socket, launches = 0;
  const children = [];
  try {
    await until(() => existsSync(join(dir, 'worker.lock')));
    const incumbent = YAML.parse(readFileSync(join(dir, 'worker.lock'), 'utf8'));
    writeFileSync(join(dir, 'worker.lock'), YAML.stringify({ ...incumbent, buildId: 'a'.repeat(64) }));
    const token = randomUUID();
    socket = join('/tmp', `pi-wrk-${process.getuid()}`, `${createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32)}.sock`);
    server = createServer(connection => connection.end(`${token}\n`));
    await new Promise((resolveListening, reject) => { server.once('error', reject); server.listen(socket, resolveListening); });
    let error;
    await assert.rejects(ensureWorker(dir, { timeoutMs: 1500, spawnWorker: () => {
      assert.equal(++launches, 1, 'do not retry with a live successor');
      child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      children.push(child);
      writeFileSync(join(dir, 'worker.next.lock'), YAML.stringify({ pid: child.pid, token, replaces: incumbent.token, protocolVersion: 2, buildId: incumbent.buildId }));
      return child;
    } }), cause => { error = cause; return true; });
    assert.equal(launches, 1);
    assert.match(error.message, /mismatch: protocol;/);
    assert.match(error.message, /caller expected protocol=3; successor observed protocol=2/);
    assert.equal(existsSync(join(dir, 'worker.handoff')), false);
    assert.equal(existsSync(join(dir, 'worker.lock')), true);
  } finally {
    stop.abort(); await old.catch(() => {});
    for (const launched of children) if (launched.exitCode === null && launched.signalCode === null) {
      launched.ref(); const closed = once(launched, 'close'); launched.kill('SIGTERM'); await closed;
    }
    if (server) await new Promise(resolveClosed => server.close(resolveClosed));
    if (socket) rmSync(socket, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('live older replacement is handed off safely without killing an active old job', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-live-older-next-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'store');
  const job = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root,
    request: { runner: 'agent', prompt: 'hold', lifetime: 'independent' } });
  let release;
  const stop = new AbortController();
  const old = runWorker({ storeDir: dir, pollMs: 5, signal: stop.signal, runners: {
    agent: async () => { await new Promise(resolve => { release = resolve; }); return {}; },
  } });
  let next;
  try {
    await until(() => getJob(dir, job.id).status === 'running');
    const lock = join(dir, 'worker.lock');
    writeFileSync(lock, readFileSync(lock, 'utf8').replace(/buildId: .*/, 'buildId: older-owner-build'));
    await ensureWorker(dir, { timeoutMs: 4000, spawnWorker: (command, args, options) => {
      next = spawn(command, args, options); return next;
    } });
    const nextLock = join(dir, 'worker.next.lock');
    const actual = readFileSync(nextLock, 'utf8');
    writeFileSync(nextLock, actual.replace(/buildId: .*/, 'buildId: older-next-build'));
    // Simulate a new caller after another code upgrade; existing pending worker
    // must receive handoff before the caller can request a newer generation.
    await assert.rejects(ensureWorker(dir, { spawnWorker: () => { assert.fail('third worker spawned'); } }), /replacement identity mismatch: build/);
    assert.equal(getJob(dir, job.id).status, 'running');
    const marker = readFileSync(join(dir, 'worker.handoff'), 'utf8');
    assert.match(marker, /old:/);
    writeFileSync(nextLock, actual);
    release();
    await old;
    await until(() => !existsSync(nextLock), 3000);
    assert.equal(getJob(dir, job.id).status, 'succeeded');
  } finally {
    release?.(); stop.abort(); await old.catch(() => {});
    if (next?.exitCode === null && next.signalCode === null) {
      next.ref(); const closed = once(next, 'close'); next.kill('SIGTERM'); await closed;
    }
  }
});

test('file-in refuses an unresponsive live owner without replacing it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-file-in-unresponsive-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'store'); mkdirSync(dir);
  const lock = join(dir, 'worker.lock');
  writeFileSync(lock, `pid: ${process.pid}\ntoken: live-but-unresponsive\nprotocolVersion: 3\nbuildId: older-build\n`);
  await assert.rejects(ensureFileInWorker(dir, { spawnWorker: () => { assert.fail('forced takeover'); } }), /cannot prove owner dead/);
  assert.equal(existsSync(join(dir, 'worker.next.lock')), false);
  assert.match(readFileSync(lock, 'utf8'), /live-but-unresponsive/);
});
