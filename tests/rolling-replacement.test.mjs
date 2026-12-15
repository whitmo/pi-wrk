import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import YAML from 'yaml';
import { ensureWorker, runWorker } from '../src/worker.mjs';

async function until(ready, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('worker handoff timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('a promoted replacement can hand off to a second replacement', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-second-handoff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'store');
  const lock = join(dir, 'worker.lock');
  const identity = () => YAML.parse(readFileSync(lock, 'utf8'));
  const olderBuild = label => writeFileSync(lock, readFileSync(lock, 'utf8').replace(/buildId: .*/, `buildId: ${label}`));
  const stop = new AbortController();
  const initial = runWorker({ storeDir: dir, pollMs: 5, signal: stop.signal });
  const children = [];
  const options = { timeoutMs: 4000, spawnWorker: (command, args, config) => {
    const child = spawn(command, args, config);
    children.push(child);
    return child;
  } };
  try {
    await until(() => existsSync(lock));
    const firstToken = identity().token;
    olderBuild('first-build');
    await ensureWorker(dir, options);
    await initial;
    await until(() => existsSync(lock) && identity().token !== firstToken && !existsSync(join(dir, 'worker.next.lock')));
    const promoted = identity();
    assert.equal(promoted.replaces, firstToken, 'the new incumbent was itself a replacement');

    olderBuild('second-build');
    await ensureWorker(dir, options);
    await until(() => existsSync(lock) && identity().token !== promoted.token && !existsSync(join(dir, 'worker.next.lock')));
    assert.equal(identity().replaces, promoted.token);
  } finally {
    stop.abort();
    await initial.catch(() => {});
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      child.ref();
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      await closed;
    }
  }
});
