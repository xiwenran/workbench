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

export async function fixedInputs() {
  const adapted = {};
  for (const [relative, expected] of Object.entries(ECHO_WORKFLOW_HOOK_SOURCES)) {
    const source = await readFile(new URL(relative, sourceDirectory));
    if (createHash('sha256').update(source).digest('hex') !== expected) {
      throw new Error(`Echo 固定来源摘要不符：${relative}`);
    }
    adapted[relative] = adapt(relative, source.toString('utf8'));
  }
  return { sources: [ECHO_HOOK_FROZEN_SOURCES, ECHO_WORKFLOW_HOOK_SOURCES], checks: [checksFor(1), checksFor(2)], adapted };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await writeFile(process.argv[2], JSON.stringify(await fixedInputs()));
}
