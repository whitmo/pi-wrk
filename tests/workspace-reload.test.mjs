import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createJiti } from 'jiti';

const { loadWorkspaceModule } = await createJiti(import.meta.url).import('../extensions/index.ts');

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

test('fresh extension workspace API creates and cleans a job worktree', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wrk-workspace-api-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'base');

  const workspaces = await loadWorkspaceModule();
  const workspace = workspaces.createJobWorkspace(root, git('rev-parse', 'HEAD'));
  assert.equal(workspace.kind, 'source');
  assert.ok(git('worktree', 'list', '--porcelain').includes(`worktree ${workspace.projectRoot}`));
  assert.equal(workspaces.cleanupJobWorkspace(workspace), true);
  assert.ok(!git('worktree', 'list', '--porcelain').includes(`worktree ${workspace.projectRoot}`));
});
