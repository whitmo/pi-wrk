import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr?.trim() || result.error?.message}`);
  return result.stdout.trim();
}
function checkout(path) {
  for (let current = resolve(path); ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) return realpathSync(current);
    if (dirname(current) === current) return null;
  }
}
function isClean(root) { return !git(root, 'status', '--porcelain'); }
function linked(root) {
  return git(root, 'worktree', 'list', '--porcelain').split(/\n\n+/).map(block => {
    const path = block.match(/^worktree (.+)$/m)?.[1];
    const branch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1];
    return { path, branch };
  }).filter(item => item.path && item.branch && existsSync(item.path));
}
function focusRepo(focus) {
  if (!focus?.active?.focus) return null;
  const refs = [focus.active.focus, focus.active.subfocus].filter(Boolean).flatMap(item => item.refs ?? []);
  const roots = new Set();
  for (const ref of refs) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) continue;
    const path = isAbsolute(ref) ? ref : resolve(focus.sourceRoot, ref);
    if (!isAbsolute(ref)) {
      const rel = relative(focus.sourceRoot, path);
      if (rel === '..' || rel.startsWith('..' + sep)) continue;
    }
    if (!existsSync(path)) continue;
    if (!isAbsolute(ref)) {
      const rel = relative(realpathSync(focus.sourceRoot), realpathSync(path));
      if (rel === '..' || rel.startsWith('..' + sep)) continue;
    }
    const root = checkout(statSync(path).isDirectory() ? path : dirname(path));
    if (root) roots.add(root);
  }
  return roots.size === 1 ? [...roots][0] : roots.size > 1 ? [...roots] : null;
}

/** Select a checkout without changing files. Return choices when user input is required. */
export function selectCheckout({ sourceRoot, sourceCwd, focus, runner }) {
  const referenced = focusRepo(focus);
  if (Array.isArray(referenced)) return { question: 'Focus points to multiple repositories; which checkout should this job use?',
    choices: referenced.map(root => isClean(root)
      ? { label: root, projectRoot: root, cwd: root }
      : { label: `Fresh at ${root} (omit uncommitted)`, create: { root, baseCommit: git(root, 'rev-parse', 'HEAD') } }),
  };
  const root = referenced ?? checkout(sourceRoot);
  if (!root) return { projectRoot: sourceRoot, cwd: sourceCwd }; // Non-Git jobs keep their existing behavior.
  const current = checkout(sourceRoot);
  if (current && current !== root && linked(root).some(item => item.path === current) && isClean(current))
    return { projectRoot: current, cwd: sourceCwd };
  const id = focus?.active?.subfocus?.id ?? focus?.active?.focus?.id;
  const candidates = id ? linked(root).filter(item => item.path !== root && (item.branch.split('/').pop().includes(id) || item.path.split(sep).pop().includes(id)) && isClean(item.path)) : [];
  if (candidates.length > 1) return {
    question: 'More than one clean worktree matches this focus. Which should this job use?',
    choices: candidates.map(item => ({ label: `${item.branch} — ${item.path}`, projectRoot: item.path, cwd: item.path })),
  };
  if (candidates.length === 1) return { projectRoot: candidates[0].path, cwd: candidates[0].path };
  if (!isClean(root)) return { question: 'The source checkout has uncommitted changes. Use a fresh worktree from HEAD without those changes?',
    choices: [{ label: 'Fresh worktree (omit uncommitted changes)', create: { root, baseCommit: git(root, 'rev-parse', 'HEAD') } }] };
  if ((['agent', 'router'].includes(runner) && !statSync(join(root, '.git')).isFile()) || (referenced && realpathSync(sourceRoot) !== root))
    return { create: { root, baseCommit: git(root, 'rev-parse', 'HEAD') } };
  return { projectRoot: root, cwd: root === sourceRoot ? sourceCwd : root };
}
