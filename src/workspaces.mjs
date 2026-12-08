import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, realpathSync, existsSync, readFileSync, appendFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, dirname, basename, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr?.trim() || result.stdout?.trim() || result.error?.message}`);
  return result.stdout.trim();
}

export function createAt7Workspace(projectRoot, workingDirectory) {
  const root = realpathSync(projectRoot);
  const cwd = realpathSync(workingDirectory);
  const inside = relative(root, cwd);
  if (inside === '..' || inside.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) || isAbsolute(inside))
    throw new Error('@@7 cwd must be inside its owner checkout');
  if (git(root, ['rev-parse', '--show-toplevel']) !== root) throw new Error('@@7 requires a Git checkout root');
  const branch = `wrk/at7-${randomUUID()}`;
  const baseCommit = git(root, ['rev-parse', 'HEAD']);
  const path = mkdtempSync(join(tmpdir(), 'wrk-at7-'));
  try { git(root, ['worktree', 'add', '-b', branch, path, 'HEAD']); }
  catch (error) { rmSync(path, { recursive: true, force: true }); throw error; }
  const target = join(path, inside);
  return { projectRoot: path, cwd: existsSync(target) ? target : path, branch, baseCommit };
}

/** Never force-remove dirty worktrees; retain branches with triage commits. */
export function cleanupAt7Workspace(projectRoot, workspace, baseCommit = git(projectRoot, ['rev-parse', 'HEAD'])) {
  const root = realpathSync(projectRoot);
  const path = realpathSync(workspace);
  if (!path.startsWith(realpathSync(tmpdir()) + sep) || !/^wrk-at7-[\w-]+$/.test(basename(path)))
    throw new Error('@@7 cleanup refused an unrecognized worktree');
  if (git(root, ['rev-parse', '--show-toplevel']) !== root ||
      !git(root, ['worktree', 'list', '--porcelain']).split('\n').includes(`worktree ${path}`))
    throw new Error('@@7 cleanup refused a foreign worktree');
  if (git(path, ['status', '--porcelain', '--ignored'])) return false;
  const branch = git(path, ['branch', '--show-current']);
  const unchanged = git(path, ['rev-parse', 'HEAD']) === baseCommit;
  git(root, ['worktree', 'remove', '--', path]);
  if (unchanged && /^wrk\/at7-[a-f0-9-]+$/.test(branch))
    git(root, ['update-ref', '-d', `refs/heads/${branch}`, baseCommit]);
  return true;
}

/** A source checkout owned by one job; its branch outlives cleanup if it has commits. */
export function createJobWorkspace(projectRoot, baseCommit) {
  const root = realpathSync(projectRoot);
  if (git(root, ['rev-parse', '--show-toplevel']) !== root) throw new Error('source must be a Git checkout root');
  if (git(root, ['rev-parse', baseCommit]) !== baseCommit) throw new Error('invalid source commit');
  const exclude = resolve(root, git(root, ['rev-parse', '--git-path', 'info/exclude']));
  const pattern = '/.agents/worktrees/wrk-*/';
  mkdirSync(dirname(exclude), { recursive: true });
  if (!existsSync(exclude) || !readFileSync(exclude, 'utf8').split('\n').includes(pattern))
    appendFileSync(exclude, `\n${pattern}\n`);
  const branch = `wrk/source-${randomUUID()}`;
  const path = join(root, '.agents', 'worktrees', `wrk-source-${branch.slice(11)}`);
  mkdirSync(dirname(path), { recursive: true });
  git(root, ['worktree', 'add', '-b', branch, path, baseCommit]);
  return { projectRoot: path, cwd: path, branch, baseRoot: root, baseCommit, kind: 'source' };
}

/** Only remove this job's recognized clean linked worktree; never force. */
export function cleanupJobWorkspace(space) {
  if (space?.kind !== 'source' || typeof space.baseRoot !== 'string' || typeof space.projectRoot !== 'string' ||
      typeof space.branch !== 'string' || typeof space.baseCommit !== 'string') throw new Error('invalid owned workspace');
  const root = realpathSync(space.baseRoot);
  const path = resolve(space.projectRoot);
  if (git(root, ['rev-parse', '--show-toplevel']) !== root ||
      !/^wrk\/source-[a-f0-9-]{36}$/.test(space.branch) ||
      path !== join(root, '.agents', 'worktrees', `wrk-source-${space.branch.slice(11)}`) ||
      realpathSync(dirname(path)) !== join(root, '.agents', 'worktrees'))
    throw new Error('cleanup refused foreign worktree');
  const listing = git(root, ['worktree', 'list', '--porcelain']).split('\n');
  if (listing.some(line => line.startsWith(`worktree ${path}${sep}`))) return false;
  if (!existsSync(path)) {
    if (listing.includes(`worktree ${path}`)) throw new Error('cleanup refused missing registered worktree');
    let head;
    try { head = git(root, ['rev-parse', '--verify', `refs/heads/${space.branch}`]); } catch { /* already removed */ }
    if (head === space.baseCommit && !listing.includes(`branch refs/heads/${space.branch}`))
      git(root, ['update-ref', '-d', `refs/heads/${space.branch}`, space.baseCommit]);
    return true;
  }
  if (realpathSync(path) !== path || !listing.includes(`worktree ${path}`) ||
      git(path, ['branch', '--show-current']) !== space.branch)
    throw new Error('cleanup refused foreign or switched worktree');
  if (git(path, ['status', '--porcelain', '--ignored'])) return false;
  const unchanged = git(path, ['rev-parse', 'HEAD']) === space.baseCommit;
  git(root, ['worktree', 'remove', '--', path]);
  if (unchanged) git(root, ['update-ref', '-d', `refs/heads/${space.branch}`, space.baseCommit]);
  return true;
}

export function createSwarmWorkspaces(job) {
  if (!isAbsolute(job.projectRoot) || !isAbsolute(job.cwd)) throw new Error('swarm requires absolute checkout paths');
  const root = realpathSync(job.projectRoot);
  const cwd = realpathSync(job.cwd);
  const inside = relative(root, cwd);
  if (inside === '..' || inside.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(inside))
    throw new Error('swarm requires a checkout cwd inside project root');
  let checkout;
  try { checkout = git(root, ['rev-parse', '--show-toplevel']); }
  catch { throw new Error('swarm requires a git checkout'); }
  if (checkout !== root) throw new Error('swarm project root must be git checkout root');
  if (git(root, ['status', '--porcelain'])) throw new Error('swarm requires a clean git checkout (dirty root refused)');
  const base = git(root, ['rev-parse', 'HEAD']);
  // Local runtime worktrees must not dirty the submitting checkout or
  // require a tracked .gitignore edit.
  const exclude = resolve(root, git(root, ['rev-parse', '--git-path', 'info/exclude']));
  const pattern = '/.agents/worktrees/wrk-*/';
  mkdirSync(dirname(exclude), { recursive: true });
  if (!existsSync(exclude) || !readFileSync(exclude, 'utf8').split('\n').includes(pattern))
    appendFileSync(exclude, `\n${pattern}\n`);
  // A disposable source may itself be a linked worktree. Keep swarm children
  // alongside it, never inside it, so source cleanup cannot delete them.
  const common = resolve(root, git(root, ['rev-parse', '--git-common-dir']), '..');
  const directory = join(realpathSync(common), '.agents', 'worktrees');
  mkdirSync(directory, { recursive: true });
  const create = role => {
    const id = randomUUID();
    const branch = `wrk/${role}-${id}`;
    const path = join(directory, `wrk-${role}-${id}`);
    git(root, ['worktree', 'add', '-b', branch, path, base]);
    return { projectRoot: path, cwd: join(path, relative(root, cwd)), branch };
  };
  const integration = create('integration');
  const children = [create('child'), create('child')];
  return { base, integration, children };
}

export function integrateSwarm(workspaces) {
  const { base, integration, children } = workspaces;
  let count = 0;
  for (const child of children) {
    if (git(child.projectRoot, ['branch', '--show-current']) !== child.branch ||
        git(child.projectRoot, ['status', '--porcelain']))
      throw new Error(`swarm child has uncommitted changes or switched branch; retained ${child.branch} at ${child.projectRoot}`);
    git(child.projectRoot, ['merge-base', '--is-ancestor', base, child.branch]);
    const commits = git(child.projectRoot, ['rev-list', '--reverse', `${base}..${child.branch}`]).split('\n').filter(Boolean);
    for (const commit of commits) {
      try { git(integration.projectRoot, ['cherry-pick', commit]); }
      catch (error) {
        throw new Error(`swarm integration conflict; retained ${integration.branch} at ${integration.projectRoot}; child ${child.branch} at ${child.projectRoot}: ${error.message}`);
      }
      count++;
    }
  }
  return `integration branch ${integration.branch} at ${integration.projectRoot}; commits: ${count}; children: ${children.map(child => `${child.branch} at ${child.projectRoot}`).join(', ')}`;
}

/** Remove clean swarm worktrees after successful synthesis; preserve every commit branch. */
export function cleanupSwarmWorkspaces(spaces) {
  const root = realpathSync(spaces.integration.projectRoot);
  const common = git(root, ['rev-parse', '--git-common-dir']);
  const base = realpathSync(resolve(root, common, '..'));
  const parent = realpathSync(resolve(root, '..', '..', '..'));
  const registry = git(base, ['worktree', 'list', '--porcelain']).split('\n');
  if (parent !== base && (!registry.includes(`worktree ${parent}`) ||
      git(parent, ['rev-parse', '--show-toplevel']) !== parent ||
      realpathSync(resolve(parent, git(parent, ['rev-parse', '--git-common-dir']), '..')) !== base))
    throw new Error('swarm cleanup refused a foreign parent checkout');
  const retained = [];
  for (const [role, workspace] of [...spaces.children.map(child => ['child', child]), ['integration', spaces.integration]]) {
    const path = realpathSync(workspace.projectRoot);
    const match = /^wrk\/(child|integration)-([a-f0-9-]{36})$/.exec(workspace.branch);
    if (!match || match[1] !== role || path !== join(parent, '.agents', 'worktrees', `wrk-${role}-${match[2]}`) ||
        !git(base, ['worktree', 'list', '--porcelain']).split('\n').includes(`worktree ${path}`) ||
        git(path, ['branch', '--show-current']) !== workspace.branch)
      throw new Error('swarm cleanup refused a foreign or switched worktree');
    if (git(path, ['status', '--porcelain', '--ignored'])) { retained.push(path); continue; }
    const unchanged = git(path, ['rev-parse', 'HEAD']) === spaces.base;
    git(base, ['worktree', 'remove', '--', path]);
    if (unchanged) git(base, ['update-ref', '-d', `refs/heads/${workspace.branch}`, spaces.base]);
  }
  return retained;
}
