import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import YAML from 'yaml';
import { admitJob, getJob } from '../src/store.mjs';
import { ensureWorker, runWorker } from '../src/worker.mjs';

async function until(ready, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('worker handoff timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function askStandby(dir, token, action) {
  const key = createHash('sha256').update(resolve(dir)).digest('hex').slice(0, 32);
  const path = join('/tmp', `pi-wrk-${process.getuid()}`, `${key}-${token}.sock`);
  return new Promise((resolveReply, reject) => {
    const socket = createConnection(path);
    let reply = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('standby socket timed out')); }, 1500);
    const finish = (error, value) => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolveReply(value);
    };
    socket.on('connect', () => { if (action) socket.write(`${JSON.stringify({ token, action })}\n`); });
    socket.on('data', chunk => {
      reply += chunk;
      if (reply.includes('\n')) finish(null, reply.trim());
    });
    socket.on('error', error => finish(error));
  });
}

test('a promoted replacement can hand off to a second replacement', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-second-handoff-'));
  const dir = join(root, 'store');
  const lock = join(dir, 'worker.lock');
  const nextLock = join(dir, 'worker.next.lock');
  const marker = join(dir, 'worker.handoff');
  const starts = join(root, 'starts');
  const entries = () => existsSync(starts) ? readFileSync(starts, 'utf8').trim().split('\n').filter(Boolean).map(line => line.split(' ')) : [];
  const identity = () => YAML.parse(readFileSync(lock, 'utf8'));
  const next = () => YAML.parse(readFileSync(nextLock, 'utf8'));
  const handoff = () => YAML.parse(readFileSync(marker, 'utf8'));
  const olderBuild = label => writeFileSync(lock, readFileSync(lock, 'utf8').replace(/buildId: .*/, `buildId: ${label}`));
  const gate = label => join(root, `${label}.release`);
  const jobs = [];
  const job = (label, held = false) => {
    const admitted = admitJob(dir, { ownerId: 'owner', projectRoot: root, cwd: root,
      request: { runner: 'shell', prompt: '', lifetime: 'independent',
        options: { command: `printf '%s %s %s\\n' ${label} "$PPID" "$$" >> '${starts}'; ${held ? `while [ ! -f '${gate(label)}' ]; do sleep 0.05; done` : ':'}` } } });
    jobs.push(admitted);
    return admitted;
  };
  const started = label => entries().some(([name]) => name === label);
  const stop = new AbortController();
  const a = job('A', true);
  const initial = runWorker({ storeDir: dir, pollMs: 5, signal: stop.signal });
  const children = [];
  const options = { timeoutMs: 4000, spawnWorker: (command, args, config) => {
    const child = spawn(command, args, config);
    children.push(child);
    return child;
  } };
  try {
    await until(() => getJob(dir, a.id).status === 'running' && started('A'));
    const first = identity();
    assert.equal(entries().find(([label]) => label === 'A')[1], String(process.pid));
    olderBuild('first-build');
    await ensureWorker(dir, options);
    await until(() => existsSync(nextLock) && handoff().next === next().token);
    const standby = next();
    const firstMarker = readFileSync(marker, 'utf8');
    assert.equal(getJob(dir, a.id).status, 'running');
    assert.equal(await askStandby(dir, standby.token), standby.token, 'standby responds to ping');
    assert.equal(await askStandby(dir, standby.token, 'handoff'), 'handoff-refused');
    assert.equal(readFileSync(marker, 'utf8'), firstMarker);
    assert.equal(identity().token, first.token);

    writeFileSync(gate('A'), 'release');
    await until(() => getJob(dir, a.id).status === 'succeeded');
    await initial;
    await until(() => existsSync(lock) && identity().token === standby.token && !existsSync(nextLock));
    const promoted = identity();
    assert.equal(promoted.replaces, first.token, 'the new incumbent was itself a replacement');

    const b = job('B', true);
    await until(() => getJob(dir, b.id).status === 'running' && started('B'));
    assert.equal(entries().find(([label]) => label === 'B')[1], String(promoted.pid));
    olderBuild('second-build');
    await ensureWorker(dir, options);
    await until(() => existsSync(nextLock) && handoff().old === promoted.token && handoff().next === next().token);
    const successor = next();
    assert.equal(getJob(dir, b.id).status, 'running');
    const c = job('C');
    await until(() => getJob(dir, c.id).status === 'succeeded');
    assert.equal(getJob(dir, b.id).status, 'running', 'incumbent drains without starting new roots');
    assert.equal(entries().find(([label]) => label === 'C')[1], String(successor.pid), 'successor admits new roots');
    writeFileSync(gate('B'), 'release');
    await until(() => getJob(dir, b.id).status === 'succeeded');
    await until(() => existsSync(lock) && identity().token === successor.token && !existsSync(nextLock));
    assert.equal(identity().replaces, promoted.token);
    for (const current of [a, b, c]) assert.equal(getJob(dir, current.id).status, 'succeeded');
    assert.deepEqual(entries().map(([label]) => label).sort(), ['A', 'B', 'C'], 'each shell starts exactly once');
  } finally {
    writeFileSync(gate('A'), 'release');
    writeFileSync(gate('B'), 'release');
    // Let every admitted fixture job settle before stopping its worker. A shell
    // claimed but not yet logged still has time to start and exit via its gate.
    let settled = false;
    try {
      await until(() => jobs.every(current => ['succeeded', 'failed', 'cancelled', 'interrupted', 'skipped'].includes(getJob(dir, current.id).status)), 5000);
      settled = true;
    } catch { /* Collect and stop fixture process groups below. */ }
    // A group can exist before the shell writes its start log. Discover direct
    // children of fixture workers before stopping those workers (which reparent shells).
    const owners = new Set([process.pid, ...children.map(child => child.pid)]);
    const groups = new Set(entries().map(([, , pid]) => Number(pid)));
    if (!settled) {
      const processes = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid='], { encoding: 'utf8' });
      for (const line of processes.split('\n')) {
        const [pid, parent, group] = line.trim().split(/\s+/).map(Number);
        if (owners.has(parent) && pid === group && pid !== process.pid) groups.add(group);
      }
    }
    stop.abort();
    await initial.catch(() => {});
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      child.ref();
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      await closed;
    }
    // The shell runner uses detached groups. Wait for them, then force-stop
    // only fixture groups if a failed assertion left a command alive.
    const alive = pid => { try { process.kill(-pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
    for (const pid of groups) {
      if (!alive(pid)) continue;
      process.kill(-pid, 'SIGTERM');
      try { await until(() => !alive(pid), 1000); }
      catch {
        if (alive(pid)) process.kill(-pid, 'SIGKILL');
        await until(() => !alive(pid), 1000);
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});
