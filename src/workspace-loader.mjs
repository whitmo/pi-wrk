import { randomUUID } from 'node:crypto';

// Keep workspace imports in native ESM; Pi's TS loader may retain stale .mjs exports on reload.
export async function loadFreshWorkspace(url) {
  return import(`${url.href}?extension=${randomUUID()}`);
}
