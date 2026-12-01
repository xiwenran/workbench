import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The Electron source uses build-time .js specifiers. Resolve its single local TS dependency.
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './codex-engine-version.js' && context.parentURL?.endsWith('/echo-hook-package.ts')) {
      return nextResolve('./codex-engine-version.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
const { adapt, checksFor, ECHO_HOOK_FROZEN_SOURCES, ECHO_WORKFLOW_HOOK_SOURCES } =
  await import('../../packages/core/src/echo-hook-package.ts');
hook.deregister();

export const sourceDirectory = new URL('../../resources/echo-hook-sources/', import.meta.url);

const sensitivePaths = 'scripts/shared/pretool-sensitive-paths.sh';
const currentChecks = [
  ...checksFor(2).filter(check => check.id === 'push' || check.id === 'roadmap'),
  { id: 'cross-project', event: 'PreToolUse', script: sensitivePaths, matcher: 'Bash|apply_patch' },
];
const currentSources = {
  ...Object.fromEntries(Object.entries(ECHO_WORKFLOW_HOOK_SOURCES).filter(([name]) =>
    currentChecks.some(check => check.script === name)
    || ['scripts/shared/pretool-git-push-sanitize.sh', 'scripts/pre-push-sanitize.sh',
      'scripts/shared/lib-resolve-target-repo.sh', 'scripts/shared/lib-resolve-target-repo.py'].includes(name))),
  [sensitivePaths]: '54f70af1dec4d68f4821d7d514928ac5e2ac306fac83999a104d67fe8a18bba6',
};

export async function fixedInputs() {
  const adapted = {};
  for (const [relative, expected] of Object.entries({ ...ECHO_WORKFLOW_HOOK_SOURCES, ...currentSources })) {
    const source = await readFile(new URL(relative, sourceDirectory));
    if (createHash('sha256').update(source).digest('hex') !== expected) {
      throw new Error(`Echo 固定来源摘要不符：${relative}`);
    }
    adapted[relative] = relative === sensitivePaths ? source.toString('utf8') : adapt(relative, source.toString('utf8'));
  }
  const oldRunner = await readFile(new URL('../../packages/core/src/echo-hook-runner.py', import.meta.url), 'utf8');
  const patchShape = 'manifest.get("adapterVersion") == 2 and name == "apply_patch"';
  if (oldRunner.split(patchShape).length !== 2) throw new Error('Echo 原生补丁参数适配位置无法核对');
  const currentRunner = oldRunner.replace(patchShape, 'manifest.get("adapterVersion") in (2, 3) and name == "apply_patch"');
  return { sources: [ECHO_HOOK_FROZEN_SOURCES, ECHO_WORKFLOW_HOOK_SOURCES, currentSources],
    checks: [checksFor(1), checksFor(2), currentChecks], adapted, currentRunner };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await writeFile(process.argv[2], JSON.stringify(await fixedInputs()));
}
