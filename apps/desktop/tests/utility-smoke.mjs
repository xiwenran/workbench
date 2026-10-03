import { app, utilityProcess } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = process.env.TUYAN_SMOKE_PACKAGE_ROOT ?? path.resolve(here, '../dist/package');
const runRoot = process.env.TUYAN_SMOKE_RUN_ROOT;
if (!runRoot) throw new Error('TUYAN_SMOKE_RUN_ROOT required: smoke must use isolated data');
app.setPath('userData', path.join(runRoot, 'electron-user-data'));
let child;
let failure = true;
const timer = setTimeout(() => { console.error('SMOKE_TIMEOUT'); child?.kill(); app.exit(1); }, 30000);
async function run() {
await app.whenReady();
child = utilityProcess.fork(path.join(here, 'sqlite-fixture.mjs'), [], { stdio: 'pipe' });
await new Promise((resolve, reject) => {
  child.once('message', (message) => { console.log('SQLITE_PROBE', JSON.stringify(message)); if (message.value === 'sqlite-ok') resolve(); else reject(new Error('SQLite failed')); });
  child.once('exit', (code) => { if (code) reject(new Error(`SQLite child exit ${code}`)); });
});
await new Promise((resolve) => { child.once('exit', resolve); child.postMessage({ type: 'stop' }); });
const resourceRoot = path.join(packageRoot, 'resources');
child = utilityProcess.fork(path.join(packageRoot, 'dist/server.mjs'), [], { stdio: 'pipe', env: {
  ...process.env, CONTENT_WORKBENCH_DESKTOP: '1', CONTENT_WORKBENCH_PACKAGED: '1', CONTENT_WORKBENCH_NODE_PATH: process.execPath,
  PORT: '0', NO_OPEN: '1',
  CONTENT_WORKBENCH_APP_DATA_DIR: path.join(runRoot, 'app-data'), CONTENT_WORKBENCH_PROJECTS_ROOT: path.join(runRoot, 'projects'),
  CONTENT_WORKBENCH_WORKSPACE_ROOT: resourceRoot, CONTENT_WORKBENCH_WEB_ROOT: path.join(resourceRoot, 'web/dist'),
} });
child.stdout?.on('data', (chunk) => console.log(String(chunk).trimEnd()));
child.stderr?.on('data', (chunk) => console.error(String(chunk).trimEnd()));
child.once('exit', () => { if (failure) { clearTimeout(timer); app.exit(1); } });
child.once('message', async (message) => {
  try {
    if (message.type !== 'ready') throw new Error(JSON.stringify(message));
    const headers = { 'x-tuyan-session': message.sessionToken };
    const health = await fetch(message.origin + '/health');
    const bootstrap = await fetch(message.origin + '/api/bootstrap', { headers });
    const denied = await fetch(message.origin + '/api/bootstrap');
    const web = await fetch(message.origin + '/');
    if (!health.ok || !bootstrap.ok || !web.ok) throw new Error(`Status ${health.status}/${bootstrap.status}/${denied.status}/${web.status}`);
    console.log('SERVICE_PROBE', JSON.stringify({ origin: message.origin, health: health.status, bootstrap: bootstrap.status, withoutNonce: denied.status, web: web.status }));
    failure = false;
    child.on('message', (value) => { if (value.type === 'stopped') console.log('SERVICE_STOP_MESSAGE', JSON.stringify(value)); });
    await new Promise((resolve) => { child.once('exit', resolve); child.postMessage({ type: 'stop' }); });
    let closed = false; try { await fetch(message.origin + '/health'); } catch { closed = true; }
    if (!closed) throw new Error('Service listener remains after stop');
    console.log('SERVICE_STOP_PROBE', JSON.stringify({ listenerClosed: closed, database: (await fs.stat(path.join(runRoot, 'app-data/state/content-workbench.sqlite'))).size > 0 }));
    clearTimeout(timer); app.exit(0);
  } catch (error) { console.error(error); child.kill(); clearTimeout(timer); app.exit(1); }
});
}
void run().catch((error) => { console.error(error); child?.kill(); clearTimeout(timer); app.exit(1); });
