import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createAt7Workspace, cleanupAt7Workspace, createJobWorkspace, cleanupJobWorkspace, createSwarmWorkspaces, integrateSwarm, cleanupSwarmWorkspaces } from '../src/workspaces.mjs';

const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  if (result.status) throw new Error(`${args.join(' ')}: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
};
function repo(t) {
  const root = mkdtempSync(join(tmpdir(), 'wrk-swarm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'Test');
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, 'add', 'base.txt'); git(root, 'commit', '-qm', 'base');
  return root;
}
function commit(workspace, name, content) {
  writeFileSync(join(workspace.projectRoot, name), content);
  git(workspace.projectRoot, 'add', name);
  git(workspace.projectRoot, 'commit', '-qm', name);
}

test('@@7 triage gets its own worktree while the owner retains dirty files', t => {
  const root = repo(t);
  writeFileSync(join(root, 'base.txt'), 'dirty owner\n');
  const space = createAt7Workspace(root, root);
  assert.notEqual(space.projectRoot, root);
  assert.match(space.branch, /^wrk\/at7-/);
  assert.equal(readFileSync(join(space.projectRoot, 'base.txt'), 'utf8'), 'base\n');
  commit(space, 'triage.txt', 'independent\n');
  assert.equal(readFileSync(join(root, 'base.txt'), 'utf8'), 'dirty owner\n');
  assert.equal(git(root, 'branch', '--show-current'), 'main');
});

test('terminal @@7 worktree removal keeps its commit branch and never edits shared exclude', t => {
  const root = repo(t);
  const exclude = git(root, 'rev-parse', '--git-path', 'info/exclude');
  const before = readFileSync(join(root, exclude), 'utf8');
  const space = createAt7Workspace(root, root);
  assert.equal(readFileSync(join(root, exclude), 'utf8'), before);
  commit(space, 'triage.txt', 'independent\n');
  const head = git(space.projectRoot, 'rev-parse', 'HEAD');
  assert.equal(cleanupAt7Workspace(root, space.projectRoot), true);
  assert.equal(existsSync(space.projectRoot), false);
  assert.equal(git(root, 'rev-parse', space.branch), head);
});

test('clean zero-commit @@7 cleanup removes both worktree and idle branch', t => {
  const root = repo(t);
  const space = createAt7Workspace(root, root);
  assert.equal(cleanupAt7Workspace(root, space.projectRoot), true);
  assert.equal(existsSync(space.projectRoot), false);
  assert.equal(git(root, 'branch', '--list', space.branch), '');
});

test('zero-commit @@7 branch is removed even after owner advances', t => {
  const root = repo(t);
  const space = createAt7Workspace(root, root);
  writeFileSync(join(root, 'owner.txt'), 'new owner work\n');
  git(root, 'add', 'owner.txt'); git(root, 'commit', '-qm', 'owner work');
  assert.equal(cleanupAt7Workspace(root, space.projectRoot, space.baseCommit), true);
  assert.equal(git(root, 'branch', '--list', space.branch), '');
});

test('@@7 cleanup refuses dirty worktrees and preserves their files', t => {
  const root = repo(t);
  const space = createAt7Workspace(root, root);
  writeFileSync(join(space.projectRoot, 'dirty.txt'), 'do not delete');
  assert.equal(cleanupAt7Workspace(root, space.projectRoot), false);
  assert.equal(readFileSync(join(space.projectRoot, 'dirty.txt'), 'utf8'), 'do not delete');
});

test('@@7 triage remains runnable when the owner works in an untracked subdirectory', t => {
  const root = repo(t);
  const subdir = join(root, 'new-dir');
  mkdirSync(subdir);
  writeFileSync(join(subdir, 'message.txt'), '# @@7 ask');
  const space = createAt7Workspace(root, subdir);
  assert.equal(space.cwd, space.projectRoot);
});

test('independent child commits combine in retained integration branch without changing original checkout', t => {
  const root = repo(t);
  const base = git(root, 'rev-parse', 'HEAD');
  const spaces = createSwarmWorkspaces({ projectRoot: root, cwd: root, id: 'job' });
  assert.equal(spaces.children.length, 2);
  assert.notEqual(spaces.children[0].projectRoot, spaces.children[1].projectRoot);
  assert.notEqual(spaces.integration.projectRoot, root);
  for (const [n, child] of spaces.children.entries()) commit(child, `child${n}.txt`, `own${n}\n`);
  const report = integrateSwarm(spaces);
  assert.match(report, /integrat/i);
  assert.match(report, /commits: 2/);
  assert.equal(readFileSync(join(spaces.integration.projectRoot, 'child0.txt'), 'utf8'), 'own0\n');
  assert.equal(readFileSync(join(spaces.integration.projectRoot, 'child1.txt'), 'utf8'), 'own1\n');
  assert.equal(git(root, 'rev-parse', 'HEAD'), base);
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(git(root, 'branch', '--show-current'), 'main');
});

test('dirty and non-git roots are refused rather than shared with children', t => {
  const root = repo(t);
  writeFileSync(join(root, 'untracked'), 'dirty');
  assert.throws(() => createSwarmWorkspaces({ projectRoot: root, cwd: root }), /clean|dirty/i);
  const outside = mkdtempSync(join(tmpdir(), 'wrk-no-git-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  assert.throws(() => createSwarmWorkspaces({ projectRoot: outside, cwd: outside }), /git/i);
});

test('child without commits reports no changes and conflicting commits retain unresolved worktree', t => {
  const root = repo(t);
  const spaces = createSwarmWorkspaces({ projectRoot: root, cwd: root });
  assert.match(integrateSwarm(spaces), /commits: 0/);
  const other = createSwarmWorkspaces({ projectRoot: root, cwd: root });
  commit(other.children[0], 'base.txt', 'first\n');
  commit(other.children[1], 'base.txt', 'second\n');
  assert.throws(() => integrateSwarm(other), error => {
    assert.match(error.message, /conflict/i);
    assert.match(error.message, /wrk\/integration-/);
    assert.match(error.message, /\.agents\/worktrees/);
    return true;
  });
  assert.equal(readFileSync(join(root, 'base.txt'), 'utf8'), 'base\n');
  assert.equal(git(root, 'branch', '--show-current'), 'main');
  assert.match(git(other.integration.projectRoot, 'status', '--porcelain'), /^UU base.txt/m);
});

test('source workspace cleanup deletes idle branch without touching dirty owner', t => {
  const root = repo(t);
  writeFileSync(join(root, 'base.txt'), 'dirty owner');
  const space = createJobWorkspace(root, git(root, 'rev-parse', 'HEAD'));
  assert.match(space.projectRoot, /\.agents\/worktrees\/wrk-source-/);
  assert.equal(cleanupJobWorkspace(space), true);
  assert.equal(existsSync(space.projectRoot), false);
  assert.equal(git(root, 'branch', '--list', space.branch), '');
  assert.equal(readFileSync(join(root, 'base.txt'), 'utf8'), 'dirty owner');
});

test('source workspace cleanup keeps committed results and refuses dirty worktrees', t => {
  const root = repo(t);
  const changed = createJobWorkspace(root, git(root, 'rev-parse', 'HEAD'));
  commit(changed, 'result.txt', 'keep commit');
  const head = git(changed.projectRoot, 'rev-parse', 'HEAD');
  assert.equal(cleanupJobWorkspace(changed), true);
  assert.equal(git(root, 'rev-parse', changed.branch), head);
  const dirty = createJobWorkspace(root, git(root, 'rev-parse', 'HEAD'));
  writeFileSync(join(dirty.projectRoot, 'uncommitted.txt'), 'keep');
  assert.equal(cleanupJobWorkspace(dirty), false);
  assert.equal(readFileSync(join(dirty.projectRoot, 'uncommitted.txt'), 'utf8'), 'keep');
});

test('cleanup retains ignored outputs inside job-owned worktree', t => {
  const root = repo(t);
  writeFileSync(join(root, '.gitignore'), 'build/\n'); git(root, 'add', '.gitignore'); git(root, 'commit', '-qm', 'ignore outputs');
  const space = createJobWorkspace(root, git(root, 'rev-parse', 'HEAD'));
  mkdirSync(join(space.projectRoot, 'build'));
  writeFileSync(join(space.projectRoot, 'build', 'output'), 'do not delete');
  assert.equal(cleanupJobWorkspace(space), false);
  assert.equal(readFileSync(join(space.projectRoot, 'build', 'output'), 'utf8'), 'do not delete');
});

test('cleanup can finish after a crash between worktree removal and job update', t => {
  const root = repo(t);
  const space = createJobWorkspace(root, git(root, 'rev-parse', 'HEAD'));
  git(root, 'worktree', 'remove', '--', space.projectRoot);
  assert.equal(cleanupJobWorkspace(space), true);
  assert.equal(git(root, 'branch', '--list', space.branch), '');
});

test('swarm children from a disposable source live outside that source and clean safely', t => {
  const root = repo(t);
  const source = createJobWorkspace(root, git(root, 'rev-parse', 'HEAD'));
  const spaces = createSwarmWorkspaces({ projectRoot: source.projectRoot, cwd: source.cwd });
  for (const worktree of [spaces.integration, ...spaces.children]) {
    assert.equal(worktree.projectRoot.startsWith(`${source.projectRoot}/`), false);
    assert.ok(worktree.projectRoot.startsWith(join(realpathSync(root), '.agents', 'worktrees')));
  }
  for (const [n, child] of spaces.children.entries()) commit(child, `part${n}.txt`, `part${n}`);
  integrateSwarm(spaces);
  const retained = cleanupSwarmWorkspaces(spaces);
  assert.deepEqual(retained, []);
  assert.equal(cleanupJobWorkspace(source), true);
});

test('source cleanup refuses registered nested worktrees even if ignored', t => {
  const root = repo(t);
  const source = createJobWorkspace(root, git(root, 'rev-parse', 'HEAD'));
  const nested = join(source.projectRoot, '.agents', 'worktrees', 'wrk-child-nested');
  mkdirSync(join(source.projectRoot, '.agents', 'worktrees'), { recursive: true });
  git(source.projectRoot, 'worktree', 'add', '-qb', 'wrk/child-nested', nested);
  writeFileSync(join(nested, 'uncommitted'), 'must survive');
  assert.equal(cleanupJobWorkspace(source), false);
  assert.equal(readFileSync(join(nested, 'uncommitted'), 'utf8'), 'must survive');
});

test('cleanup safely handles swarm worktrees nested by older launcher', t => {
  const root = repo(t);
  const source = createJobWorkspace(root, git(root, 'rev-parse', 'HEAD'));
  const base = git(root, 'rev-parse', 'HEAD');
  const create = (role, suffix) => {
    const branch = `wrk/${role}-${suffix}`;
    const path = join(source.projectRoot, '.agents', 'worktrees', `wrk-${role}-${suffix}`);
    mkdirSync(join(source.projectRoot, '.agents', 'worktrees'), { recursive: true });
    git(source.projectRoot, 'worktree', 'add', '-b', branch, path, base);
    return { projectRoot: path, cwd: path, branch };
  };
  const spaces = { base, integration: create('integration', '00000000-0000-4000-8000-000000000001'), children: [
    create('child', '00000000-0000-4000-8000-000000000002'), create('child', '00000000-0000-4000-8000-000000000003'),
  ] };
  assert.equal(cleanupJobWorkspace(source), false);
  for (const [n, child] of spaces.children.entries()) commit(child, `part${n}.txt`, `part${n}`);
  integrateSwarm(spaces);
  assert.deepEqual(cleanupSwarmWorkspaces(spaces), []);
  assert.equal(cleanupJobWorkspace(source), true);
});
