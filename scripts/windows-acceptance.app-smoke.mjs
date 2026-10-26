import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
if (process.platform !== 'win32') throw new Error('工作台启动验收必须在真实 Windows 执行');
const output = path.resolve('.tmp/windows-acceptance');
await fs.mkdir(output, { recursive: true });

async function packagedExecutable() {
  const root = path.resolve('dist/electron'), found = [];
  for (const run of await fs.readdir(root, { withFileTypes: true })) {
    if (!run.isDirectory() || run.isSymbolicLink()) continue;
    const folder = path.join(root, run.name);
    for (const packaged of await fs.readdir(folder, { withFileTypes: true })) {
      if (!packaged.isDirectory() || packaged.isSymbolicLink() || !packaged.name.endsWith('-win32-x64')) continue;
      const executable = path.join(folder, packaged.name, 'Tuyan.exe');
      const stat = await fs.lstat(executable);
      if (!stat.isFile() || stat.isSymbolicLink() || await fs.realpath(executable) !== executable) throw new Error('打包工作台入口发生重定向');
      found.push(executable);
    }
  }
  assert.equal(found.length, 1, '须且仅须存在本轮打包的工作台 Tuyan.exe');
  return found[0];
}

async function assertComputerUseConfigured() {
  assert.ok(process.env.APPDATA && path.isAbsolute(process.env.APPDATA), 'Windows APPDATA 目录缺失');
  // Production DesktopProfile uses app.getPath('appData')/content-workbench.
  // Read only the runner's generated config; never read or print auth files.
  const config = path.join(process.env.APPDATA, 'content-workbench/codex/config.toml');
  const info = await fs.lstat(config);
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= 2_000_000, '工作台电脑操作配置文件无效');
  let selected = false, sections = 0;
  const values = [];
  for (const line of (await fs.readFile(config, 'utf8')).split(/\r?\n/)) {
    const section = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (section) {
      selected = section[1].trim() === 'mcp_servers.workbench_computer_use';
      if (selected) sections++;
    } else if (selected) values.push(line);
  }
  assert.equal(sections, 1, '工作台电脑操作未登记到生产配置');
  const enabled = values.map(line => line.match(/^\s*enabled\s*=\s*(true|false)\s*(?:#.*)?$/)).filter(Boolean);
  assert.ok(enabled.length === 1 && enabled[0][1] === 'true', '工作台电脑操作未在生产配置启用');
  assert.equal(values.filter(line => /^\s*enabled_tools\s*=\s*\[/.test(line)).length, 1, '工作台电脑操作可调用工具清单缺失');
}

const executable = await packagedExecutable();
const receipt = { executable: path.relative(process.cwd(), executable), startedAt: new Date().toISOString(), pid: undefined, health: undefined, cleanup: undefined, exit: undefined, error: undefined };
let log = '', exited = false, launchError, shuttingDown = false, unexpectedExit = false;
const deadline = Date.now() + 90_000;
const env = { ...process.env, CUA_DRIVER_RS_TELEMETRY_ENABLED: 'false', CUA_TELEMETRY_ENABLED: 'false', CUA_DRIVER_RS_UPDATE_CHECK: 'false' };
// Exercise the packaged application's production entry, without Node mode.
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(executable, [], { cwd: path.dirname(executable), env, stdio: ['ignore', 'pipe', 'pipe'] });
receipt.pid = child.pid;
let resolveClosed;
const closed = new Promise(resolve => { resolveClosed = resolve; });
child.once('error', error => { launchError = error; });
child.once('exit', (code, signal) => { exited = true; unexpectedExit = !shuttingDown; receipt.exit = { code, signal }; resolveClosed(); });
child.once('close', () => { if (launchError && !child.pid) { exited = true; resolveClosed(); } });
const append = (stream, chunk) => {
  log += `[${stream}] ${chunk.toString('utf8')}`;
  if (Buffer.byteLength(log) > 2_000_000) {
    launchError = new Error('工作台启动日志超过 2 MB');
    log = log.slice(0, 1_000_000);
  }
};
let stdout = '';
child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); append('stdout', chunk); });
child.stderr.on('data', chunk => append('stderr', chunk));

async function delay(ms) { await new Promise(resolve => setTimeout(resolve, ms)); }
async function stopTestTree() {
  if (exited || !child.pid) return { alreadyExited: true };
  shuttingDown = true;
  const attempts = [];
  const taskkill = async force => {
    const args = ['/PID', String(child.pid), '/T', ...(force ? ['/F'] : [])];
    try {
      const result = await execute('taskkill.exe', args, { timeout: 10_000, windowsHide: true });
      attempts.push({ force, code: 0, stdout: result.stdout, stderr: result.stderr });
    } catch (error) {
      attempts.push({ force, code: error.code, stdout: error.stdout, stderr: error.stderr, message: error.message });
    }
  };
  await taskkill(false);
  await Promise.race([closed, delay(5000)]);
  if (!exited) {
    await taskkill(true);
    await Promise.race([closed, delay(5000)]);
  }
  if (!exited) throw new Error('无法确认本轮工作台测试进程树已停止：' + JSON.stringify(attempts));
  return { attempts, stopped: true };
}

const errors = [];
try {
  let origin;
  while (Date.now() < deadline) {
    if (launchError) throw launchError;
    if (exited) throw new Error('工作台在就绪前退出：' + JSON.stringify(receipt.exit));
    const match = stdout.match(/TUYAN_DESKTOP_READY\s+(http:\/\/127\.0\.0\.1:\d+)(?=\s|$)/);
    if (match) { origin = match[1]; break; }
    await delay(100);
  }
  if (!origin) throw new Error('90 秒内未收到打包工作台的 TUYAN_DESKTOP_READY');
  const url = new URL(origin);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.protocol, 'http:');
  if (launchError || exited) throw launchError ?? new Error('工作台在健康检查前退出');
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('工作台启动验收超过 90 秒');
  const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(Math.min(10_000, remaining)), redirect: 'error' });
  assert.equal(response.status, 200);
  const health = await response.json();
  assert.equal(health.service, 'content-workbench');
  assert.equal(health.status, 'ok');
  if (launchError || exited) throw launchError ?? new Error('工作台在健康检查期间退出');
  await assertComputerUseConfigured();
  receipt.computerUseConfigured = true;
  receipt.health = health;
  receipt.origin = origin;
} catch (error) {
  errors.push(error);
} finally {
  try { receipt.cleanup = await stopTestTree(); } catch (error) { errors.push(error); }
  if (unexpectedExit && !errors.length) errors.push(new Error('工作台未收到关闭请求便退出：' + JSON.stringify(receipt.exit)));
  child.stdout.destroy();
  child.stderr.destroy();
  receipt.finishedAt = new Date().toISOString();
  receipt.error = errors.map(error => error.stack ?? String(error));
  await fs.writeFile(path.join(output, 'app-smoke.log'), log);
  await fs.writeFile(path.join(output, 'app-smoke.json'), JSON.stringify(receipt, null, 2) + '\n');
}
if (errors.length) throw new AggregateError(errors, '打包工作台原生启动验收失败');
console.log('打包工作台 Tuyan.exe 已实际启动、健康检查通过且所属进程树已停止');
