import { createRequire } from 'node:module';
import path from 'node:path';
import { prepareBrowserAutomationRuntime, verifyBrowserAutomationRuntime } from '../../scripts/prepare-browser-automation-runtime.mjs';

export async function stageBrowserAutomation(sourceRoot, resourceRoot) {
  const require = createRequire(path.join(sourceRoot, 'package.json'));
  const { build } = require('esbuild');
  const component = await prepareBrowserAutomationRuntime({ sourceRoot, resourceRoot });
  await verifyBrowserAutomationRuntime({ sourceRoot, resourceRoot });
  const bridge = 'browser-automation-bridge.cjs';
  await build({
    entryPoints: [path.join(sourceRoot, 'apps/desktop-rust/browser-automation-bridge.ts')],
    outfile: path.join(resourceRoot, 'browser-automation', bridge),
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
  });
  return { ...component, bridge: 'browser-automation/' + bridge };
}
