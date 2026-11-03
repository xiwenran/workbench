import { createHash } from 'node:crypto';
import path from 'node:path';
import { RUNTIME_COMPONENT_IDS, type RuntimeComponentCatalog, type RuntimeComponentEntry, type RuntimeComponentFileEntry, type RuntimeComponentId, type RuntimeComponentPayloadManifest } from './runtime-component-types.js';
export class RuntimeComponentError extends Error {
  constructor(public readonly code: string, message: string, public readonly retryable = false) { super(message); }
}
export function componentFailure(code: string, message = '组件文件校验失败'): never { throw new RuntimeComponentError(code, message); }
export function sha256(bytes: Uint8Array): string { return createHash('sha256').update(bytes).digest('hex'); }
export function safeRelative(value: unknown): string {
  if (typeof value !== 'string' || !value || value.includes('\\') || /[\x00-\x1f\x7f]/.test(value) || value.includes(':') || value.startsWith('/') || value.split('/').some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) componentFailure('UNSAFE_PATH');
  return value;
}
export function inMount(name: string, mounts: string[]): boolean { return mounts.some(m => name === m || name.startsWith(`${m}/`)); }
export function validateFiles(raw: unknown, mounts?: string[], target?: string): asserts raw is Record<string, RuntimeComponentFileEntry> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) componentFailure('INVALID_MANIFEST');
  const names = Object.keys(raw); const folded = new Set<string>(); const spellings = new Map<string, string>();
  for (const name of names) {
    safeRelative(name); if (mounts && !inMount(name, mounts)) componentFailure('OUTSIDE_MOUNT');
    const fold = name.normalize('NFD').toLowerCase(); if (folded.has(fold)) componentFailure('PATH_COLLISION'); folded.add(fold);
    const parts = name.split('/');
    for (let i = 1; i <= parts.length; i++) { const prefix = parts.slice(0, i).join('/'); const key = prefix.normalize('NFD').toLowerCase(); const previous = spellings.get(key); if (previous && previous !== prefix) componentFailure('PATH_COLLISION'); spellings.set(key, prefix); }
    const entry = (raw as Record<string, RuntimeComponentFileEntry>)[name];
    if (entry?.kind === 'file') {
      if (!/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || !Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777) componentFailure('INVALID_MANIFEST');
    } else if (entry?.kind === 'symlink') {
      if (target === 'win32-x64' || typeof entry.target !== 'string' || !entry.target || entry.target.startsWith('/') || entry.target.includes('\\') || entry.target.includes(':') || entry.target.includes('\0')) componentFailure('UNSAFE_LINK');
      let resolved = path.posix.normalize(path.posix.join(path.posix.dirname(name), entry.target));
      const visited = new Set<string>();
      while (true) {
        safeRelative(resolved); if (mounts && !inMount(resolved, mounts)) componentFailure('UNSAFE_LINK');
        if (visited.has(resolved) || visited.size > names.length) componentFailure('UNSAFE_LINK'); visited.add(resolved);
        const parts = resolved.split('/'); let changed = false;
        for (let i = 1; i <= parts.length; i++) {
          const prefix = parts.slice(0, i).join('/'); const alias = Object.hasOwn(raw, prefix) ? (raw as Record<string, RuntimeComponentFileEntry>)[prefix] : undefined;
          if (alias?.kind !== 'symlink') continue;
          if (typeof alias.target !== 'string' || !alias.target || alias.target.startsWith('/') || alias.target.includes('\\') || alias.target.includes(':') || alias.target.includes('\0')) componentFailure('UNSAFE_LINK');
          resolved = path.posix.normalize(path.posix.join(path.posix.dirname(prefix), alias.target, ...parts.slice(i))); changed = true; break;
        }
        if (!changed) break;
      }
      if (!names.some(n => n === resolved || n.startsWith(`${resolved}/`))) componentFailure('UNSAFE_LINK');
    } else componentFailure('INVALID_MANIFEST');
  }
  const allNames = new Set(names);
  for (const name of names) { const parts = name.split('/'); for (let i = 1; i < parts.length; i++) if (allNames.has(parts.slice(0, i).join('/'))) componentFailure('PATH_COLLISION'); }
}
export function parseRuntimeComponentManifest(bytes: Uint8Array, catalog: RuntimeComponentCatalog, component: RuntimeComponentEntry): RuntimeComponentPayloadManifest {
  if (sha256(bytes) !== component.manifestSha256) componentFailure('MANIFEST_HASH');
  let manifest: RuntimeComponentPayloadManifest;
  try { manifest = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { return componentFailure('INVALID_MANIFEST'); }
  if (!manifest || typeof manifest !== 'object' || manifest.schemaVersion !== 1 || manifest.id !== component.id || manifest.target !== catalog.target || manifest.sourceCommit !== catalog.sourceCommit) componentFailure('MANIFEST_IDENTITY');
  validateFiles(manifest.files, component.mounts, catalog.target);
  for (const mount of component.mounts) if (!Object.keys(manifest.files).some(n => inMount(n, [mount]))) componentFailure('EMPTY_MOUNT');
  return manifest;
}
export function parseRuntimeComponentCatalog(bytes: Uint8Array, expectedSha256: string): RuntimeComponentCatalog {
  if (!/^[a-f0-9]{64}$/.test(expectedSha256) || sha256(bytes) !== expectedSha256) componentFailure('CATALOG_HASH');
  let c: RuntimeComponentCatalog; try { c = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { return componentFailure('INVALID_CATALOG'); }
  if (!c || typeof c !== 'object' || c.schemaVersion !== 1 || !['darwin-arm64', 'win32-x64'].includes(c.target) || !/^[a-f0-9]{40}$/.test(c.sourceCommit) || typeof c.release !== 'string' || !Array.isArray(c.components)) componentFailure('INVALID_CATALOG');
  validateFiles(c.baseFiles, undefined, c.target);
  const ids = new Set<RuntimeComponentId>(); const mounts: string[] = [];
  const permitted: Record<RuntimeComponentId, string[]> = { codex: [`vendor/codex/${c.target}`], 'echo-runtime': [`echo/runtime/${c.target}`], 'windows-git': ['git-runtime/win32-x64'], rongjing: [`rongjing/${c.target}`], video: ['scripts/video', 'vendor/video', 'tools/handdraw-production/assets', 'skills/ip-handdraw-video', 'video', 'bin', 'node_modules/@napi-rs'], 'computer-use': [`computer-use/${c.target}`], 'social-research': c.target === 'darwin-arm64' ? [`social-research/runtime/${c.target}`] : [] };
  for (const e of c.components) {
    if (!e || typeof e !== 'object' || !RUNTIME_COMPONENT_IDS.includes(e.id) || ids.has(e.id) || (e.id === 'windows-git' && c.target !== 'win32-x64') || typeof e.label !== 'string' || typeof e.version !== 'string' || !e.version || !Array.isArray(e.requires) || !Array.isArray(e.mounts) || !e.mounts.length || !e.archive || !/^[a-f0-9]{64}$/.test(e.archive.sha256) || !/^[a-f0-9]{64}$/.test(e.manifestSha256) || !Number.isSafeInteger(e.archive.bytes) || e.archive.bytes <= 0 || (e.bindings !== undefined && (!e.bindings || typeof e.bindings !== 'object' || Array.isArray(e.bindings)))) componentFailure('INVALID_CATALOG');
    let url: URL; try { url = new URL(e.archive.url); } catch { return componentFailure('INVALID_SOURCE'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) componentFailure('INVALID_SOURCE');
    ids.add(e.id);
    for (const mount of e.mounts) { safeRelative(mount); if (!permitted[e.id].includes(mount) || mounts.some(m => inMount(mount, [m]) || inMount(m, [mount]))) componentFailure('MOUNT_CONFLICT'); mounts.push(mount); }
    for (const binding of Object.values(e.bindings ?? {})) { safeRelative(binding); if (!inMount(binding, e.mounts)) componentFailure('OUTSIDE_MOUNT'); }
  }
  if (Object.keys(c.baseFiles).some(n => mounts.some(m => inMount(n, [m]) || inMount(m, [n])))) componentFailure('MOUNT_CONFLICT');
  const visiting = new Set<string>(); const done = new Set<string>();
  function visit(id: RuntimeComponentId): void { if (visiting.has(id)) componentFailure('DEPENDENCY_CYCLE'); if (done.has(id)) return; const e = c.components.find(x => x.id === id); if (!e) componentFailure('DEPENDENCY_MISSING'); visiting.add(id); for (const dep of e.requires) visit(dep); visiting.delete(id); done.add(id); }
  for (const id of ids) visit(id);
  function freeze(value: unknown): void { if (value && typeof value === 'object' && !Object.isFrozen(value)) { for (const child of Object.values(value)) freeze(child); Object.freeze(value); } }
  freeze(c); return c;
}
