import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { selectCheckout } from '../src/checkout-selection.mjs';

const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  if (result.status) throw new Error(result.stderr);
  return result.stdout.trim();
};
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'wrk-select-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  writeFileSync(join(root, 'README'), 'base');
  git(root, 'add', 'README');
  git(root, 'commit', '-qm', 'base');
  return root;
}
const focused = root => ({ sourceRoot: root, active: { focus: { id: 'feature-box-ng', refs: ['tii-infra/README'], constraints: 'Work on tii-infra in a tii-infra/.agents/worktrees/ worktree.' }, subfocus: null } });

test('selects unique focus-linked clean worktree in nested repo despite dirty enclosing checkout', t => {
  const root = fixture(t);
  const repo = join(root, 'tii-infra');
  mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  writeFileSync(join(repo, 'README'), 'nested');
  git(repo, 'add', 'README');
  git(repo, 'commit', '-qm', 'nested');
  const candidate = join(repo, '.agents/worktrees/feature-box-ng-design');
  mkdirSync(join(repo, '.agents/worktrees'), { recursive: true });
  git(repo, 'worktree', 'add', '-qb', 'docs/feature-box-ng-design', candidate);
  writeFileSync(join(root, 'README'), 'dirty');
  assert.deepEqual(selectCheckout({ sourceRoot: root, sourceCwd: root, focus: focused(root), runner: 'swarm' }), { projectRoot: realpathSync(candidate), cwd: realpathSync(candidate) });
});

test('does not guess between two focus-linked worktrees', t => {
  const root = fixture(t);
  for (const name of ['feature-box-ng-a', 'feature-box-ng-b']) {
    const path = join(root, name);
    git(root, 'worktree', 'add', '-qb', `docs/${name}`, path);
  }
  const focus = { sourceRoot: root, active: { focus: { id: 'feature-box-ng', refs: [] }, subfocus: null } };
  assert.equal(selectCheckout({ sourceRoot: root, sourceCwd: root, focus, runner: 'swarm' }).choices.length, 2);
});

test('dirty source with no candidate asks rather than dropping changes', t => {
  const root = fixture(t);
  writeFileSync(join(root, 'README'), 'dirty');
  assert.match(selectCheckout({ sourceRoot: root, sourceCwd: root, runner: 'swarm' }).question, /uncommitted/i);
});

test('focus spanning two repositories presents both choices', t => {
  const root = fixture(t);
  const nested = join(root, 'nested'); mkdirSync(nested);
  git(nested, 'init', '-q'); git(nested, 'config', 'user.email', 'test@example.com'); git(nested, 'config', 'user.name', 'Test');
  writeFileSync(join(nested, 'README'), 'nested'); git(nested, 'add', 'README'); git(nested, 'commit', '-qm', 'nested');
  const focus = { sourceRoot: root, active: { focus: { id: 'multi-repo', refs: ['README', 'nested/README'] }, subfocus: null } };
  const result = selectCheckout({ sourceRoot: root, sourceCwd: root, focus, runner: 'swarm' });
  assert.match(result.question, /multiple repositories/i);
  assert.equal(result.choices.length, 2);
});

test('background agent reuses its current clean linked worktree', t => {
  const root = fixture(t);
  const own = join(root, 'own-worktree');
  git(root, 'worktree', 'add', '-qb', 'work/own', own);
  const result = selectCheckout({ sourceRoot: realpathSync(own), sourceCwd: realpathSync(own), runner: 'agent' });
  assert.deepEqual(result, { projectRoot: realpathSync(own), cwd: realpathSync(own) });
});

test('default router isolates mutating work from a clean primary checkout', t => {
  const root = fixture(t);
  const result = selectCheckout({ sourceRoot: realpathSync(root), sourceCwd: realpathSync(root), runner: 'router' });
  assert.equal(result.create.root, realpathSync(root));
  assert.equal(result.create.baseCommit, git(root, 'rev-parse', 'HEAD'));
});

test('current linked checkout wins over another focus-named worktree in same repo', t => {
  const root = fixture(t);
  const current = join(root, 'current');
  const other = join(root, 'feature-box-ng-other');
  git(root, 'worktree', 'add', '-qb', 'docs/current', current);
  git(root, 'worktree', 'add', '-qb', 'docs/feature-box-ng-other', other);
  const focus = { sourceRoot: root, active: { focus: { id: 'feature-box-ng', refs: ['README'] }, subfocus: null } };
  assert.deepEqual(selectCheckout({ sourceRoot: realpathSync(current), sourceCwd: realpathSync(current), focus, runner: 'swarm' }),
    { projectRoot: realpathSync(current), cwd: realpathSync(current) });
});

test('focus relative parent ref cannot redirect selection to enclosing Git repo', t => {
  const parent = fixture(t);
  const nested = join(parent, 'nested'); mkdirSync(nested);
  git(nested, 'init', '-q'); git(nested, 'config', 'user.email', 'test@example.com'); git(nested, 'config', 'user.name', 'Test');
  writeFileSync(join(nested, 'README'), 'nested'); git(nested, 'add', 'README'); git(nested, 'commit', '-qm', 'nested');
  const focus = { sourceRoot: nested, active: { focus: { id: 'nested', refs: ['..'] }, subfocus: null } };
  const result = selectCheckout({ sourceRoot: realpathSync(nested), sourceCwd: realpathSync(nested), focus, runner: 'agent' });
  assert.equal(result.create.root, realpathSync(nested));
});

test('focus relative symlink outside source cannot redirect checkout', t => {
  const parent = fixture(t);
  const nested = join(parent, 'nested'); mkdirSync(nested);
  git(nested, 'init', '-q'); git(nested, 'config', 'user.email', 'test@example.com'); git(nested, 'config', 'user.name', 'Test');
  writeFileSync(join(nested, 'README'), 'nested'); git(nested, 'add', 'README'); git(nested, 'commit', '-qm', 'nested');
  symlinkSync(join(parent, 'README'), join(nested, 'outside-link'));
  git(nested, 'add', 'outside-link'); git(nested, 'commit', '-qm', 'link');
  const focus = { sourceRoot: nested, active: { focus: { id: 'nested', refs: ['outside-link'] }, subfocus: null } };
  const result = selectCheckout({ sourceRoot: realpathSync(nested), sourceCwd: realpathSync(nested), focus, runner: 'agent' });
  assert.equal(result.create.root, realpathSync(nested));
});
