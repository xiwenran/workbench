import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { tsImport } from 'tsx/esm/api';
import { verifyWindowsGitRuntime } from './prepare-windows-git-runtime.mjs';
import { verifyWindowsRongjingWorker } from './windows-rongjing-runtime.mjs';

const execute = promisify(execFile);
if (process.platform !== 'win32') throw new Error('验收必须在真实 Windows 执行');
const root = process.cwd(), candidate = path.resolve(process.argv[2] ?? 'apps/desktop/dist/package');
const resources = path.join(candidate, 'resources');
const output = path.resolve('.tmp/windows-acceptance');
await fs.mkdir(output, { recursive: true });
const work = await fs.mkdtemp(path.join(output, '中文 空格-'));
const electron = createRequire(import.meta.url)('electron');
const electronProbe = await execute(electron, ['-e', 'console.log(JSON.stringify({electron:process.versions.electron,node:process.versions.node}))'], { timeout: 30000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
assert.ok(JSON.parse(electronProbe.stdout).electron);
const codexProbe = await execute(path.join(resources, 'vendor/codex/win32-x64/bin/codex.exe'), ['--version'], { timeout: 30000 });
assert.match(codexProbe.stdout, /0\.163\.0/);
const cuaDirectory = path.join(resources, 'computer-use/win32-x64');
const cuaEnvironment = { ...process.env, CUA_DRIVER_RS_TELEMETRY_ENABLED: 'false', CUA_TELEMETRY_ENABLED: 'false', CUA_DRIVER_RS_UPDATE_CHECK: 'false' };
const cuaProbe = await execute(path.join(cuaDirectory, 'bin/cua-driver.exe'), ['--version'], { timeout: 30000, env: cuaEnvironment });
const cuaSdkScript = `
import assert from 'node:assert/strict';
const sdk = await import(process.argv[1]);
const host = new sdk.EmbeddedCuaDriverHost(process.argv[2], 'com.xili.contentworkbench');
let driver, connection, permissions, exit;
const errors = [];
try {
  connection = await host.start();
  assert.equal(connection.driverVersion, '0.37.0');
  driver = sdk.CuaDriver.connect(connection.socketPath);
  permissions = await driver.callTool('check_permissions', '{}');
  assert.equal(permissions.isError, false, permissions.text);
} catch (error) { errors.push(error); }
try {
  const exited = connection ? host.waitForExit(connection.generation) : undefined;
  await host.stop();
  if (exited) exit = await exited;
} catch (error) { errors.push(error); }
try { driver?.uniffiDestroy(); host.uniffiDestroy(); } catch (error) { errors.push(error); }
if (errors.length) throw new AggregateError(errors, 'Cua native host permission probe failed');
assert.equal(exit?.success, true, JSON.stringify(exit));
console.log(JSON.stringify({version:connection.driverVersion,permissions,exit,stopped:true}));
`;
const cuaSdk = await execute(process.execPath, ['--input-type=module', '-e', cuaSdkScript, pathToFileURL(path.join(cuaDirectory, 'node_modules/@trycua/cua-driver/dist/index.js')).href, path.join(cuaDirectory, 'bin/cua-driver.exe')], { timeout: 60000, env: cuaEnvironment });
const appData = path.join(work, 'data'), cwd = path.join(work, 'project');
await fs.mkdir(path.join(appData, 'codex'), { recursive: true });
await fs.mkdir(cwd);
const python = path.join(resources, 'echo/runtime/win32-x64/python/python.exe');
const workerRoot = path.join(resources, 'rongjing/win32-x64');
await verifyWindowsRongjingWorker(workerRoot);
const worker = path.join(workerRoot, 'tuyan-rongjing-worker.exe');
const workerData = path.join(work, '融景 数据');
const workerCalls = [];
async function workerCall(command, args = []) {
  const receipt = path.join(work, command + '.json');
  await execute(worker, ['--data-root', workerData, '--result', receipt, '--request-id', command, command, ...args], { timeout: 120000 });
  const result = JSON.parse(await fs.readFile(receipt, 'utf8'));
  assert.equal(result.protocol, 'tuyan-rongjing/1');
  assert.equal(result.request_id, command);
  assert.equal(result.ok, true, JSON.stringify(result));
  workerCalls.push(command);
  return result.data;
}
await workerCall('list-templates');
const background = path.join(work, '背景.png'), sourceImage = path.join(work, '页面.png');
await execute(python, ['-I', '-c', 'import sys;sys.path.insert(0,sys.argv[1]);from PIL import Image;Image.new("RGB",(96,72),(24,32,40)).save(sys.argv[2]);Image.new("RGB",(32,24),(220,40,30)).save(sys.argv[3])', path.join(resources, 'video/python-packages'), background, sourceImage]);
const created = await workerCall('create-template', ['--name', '兼容测试', '--bg', background, '--category', '教室场景', '--template-type', 'screen', '--points', '[[16,12],[80,12],[80,60],[16,60]]']);
const rendered = await workerCall('process', ['--template-key', created.template.key, '--input', sourceImage, '--output', path.join(work, '成品'), '--no-realism']);
await execute(python, ['-I', '-c', 'import sys;sys.path.insert(0,sys.argv[1]);from PIL import Image;i=Image.open(sys.argv[2]);assert i.size==(96,72);assert i.getpixel((0,0))==(24,32,40);assert i.getpixel((48,36))==(220,40,30)', path.join(resources, 'video/python-packages'), rendered.artifacts[0].path]);
const gitRoot = path.join(resources, 'git-runtime/win32-x64');
await verifyWindowsGitRuntime(gitRoot);
const bash = path.join(gitRoot, 'usr/bin/bash.exe');
const git = path.join(gitRoot, 'cmd/git.exe');
const gitEnvironment = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL' };
await execute(git, ['-c', 'init.defaultBranch=main', 'init', cwd], { timeout: 30000, env: gitEnvironment });
const gitRootReadback = await execute(git, ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 30000, env: gitEnvironment });
assert.equal(await fs.realpath(gitRootReadback.stdout.trim()), await fs.realpath(cwd));
const gitStatus = await execute(git, ['-C', cwd, 'status', '--porcelain'], { timeout: 30000, env: gitEnvironment });
assert.equal(gitStatus.stdout, '');
const { EchoHookPackageManager } = await tsImport('../packages/core/src/echo-hook-package.ts', import.meta.url);
const client = { runtime: { source: 'bundled', version: '0.163.0', codexHome: path.join(appData, 'codex') }, request: async () => { throw new Error('unexpected native request'); } };
// Import runs fixed source integrity, interpreter and registration checks.
const manager = new EchoHookPackageManager({ appDataDir: appData, adapterSourcePath: path.join(resources, 'echo/echo-hook-runner.py'), sourceRoot: path.join(resources, 'echo/hook-sources'), pythonPath: python, bashPath: bash, getClient: () => client });
const selected = await manager.importWorkflowBundle();
assert.equal(selected.registeredChecks, 11);
const registration = JSON.parse(await fs.readFile(path.join(appData, 'codex/hooks.json'), 'utf8'));
const bundle = path.join(appData, 'echo-hook-packages', selected.selectedSha256);
const sid = 'windows-acceptance', transcript = path.join(appData, 'codex/sessions', sid + '.jsonl');
await fs.mkdir(path.dirname(transcript), { recursive: true });
await fs.writeFile(transcript, JSON.stringify({ type: 'session_meta', payload: { id: sid } }) + '\n' + JSON.stringify({ type: 'turn_context', payload: { turn_id: 'acceptance-turn', cwd } }) + '\n');
const invoke = (id, event) => new Promise(resolve => {
  const commands = Object.values(registration.hooks).flatMap(groups => groups.flatMap(group => group.hooks)).filter(hook => hook.command.includes(`"${id}"`));
  assert.equal(commands.length, 1);
  // Match Codex's Windows cmd /C launch, including its outer quoting.
  const child = execFile(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', '"' + commands[0].command + '"'], { timeout: 30000, encoding: 'utf8', windowsVerbatimArguments: true }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  child.stdin.end(JSON.stringify({ session_id: sid, cwd, transcript_path: transcript, ...event }));
});
const rejected = await invoke('cross-project', { hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n*** Add File: ${path.join(work, 'outside.txt').replaceAll('\\', '/')}\n+test\n*** End Patch\n` } });
// Codex uses a successful transport exit plus an explicit block decision.
assert.equal(rejected.code, 0, JSON.stringify(rejected));
assert.equal(JSON.parse(rejected.stdout).decision, 'block');
const correction = await invoke('correction', { hook_event_name: 'UserPromptSubmit', prompt: '普通检查' });
assert.equal(correction.code, 0, JSON.stringify(correction));
const ffmpeg = path.join(resources, 'bin/ffmpeg.exe'), ffprobe = path.join(resources, 'bin/ffprobe.exe');
const clip = path.join(work, '短片.mp4');
await execute(ffmpeg, ['-f', 'lavfi', '-i', 'color=c=green:s=128x128:r=12', '-t', '0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip], { timeout: 30000 });
const video = JSON.parse((await execute(ffprobe, ['-v', 'error', '-show_streams', '-of', 'json', clip])).stdout);
assert.equal(video.streams[0].codec_type, 'video');
assert.ok(Number(video.streams[0].duration) > 0);
const canvas = await execute(process.execPath, ['-e', 'const r=require("node:module").createRequire(process.argv[1]+"/package.json");if(r("@napi-rs/canvas").createCanvas(8,8).toBuffer("image/png").length<10)throw Error("canvas")', resources], { timeout: 30000 });
await fs.writeFile(path.join(output, 'receipt.json'), JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, checks: { electron: JSON.parse(electronProbe.stdout), codex: codexProbe.stdout.trim(), cua: { executable: cuaProbe.stdout.trim(), nativeSdk: JSON.parse(cuaSdk.stdout) }, git: { revParse: true, cleanStatus: true }, rongjingCommands: workerCalls, realCompositionReadback: true, fixedHookImport: true, crossProjectBlock: rejected, correction: correction.code, realVideo: video.streams[0], nativeCanvas: canvas.stdout }, buildInfo: JSON.parse(await fs.readFile(path.join(candidate, 'build-info.json'), 'utf8')) }, null, 2));
console.log('Windows 执行检查、中文路径、真实短片及原生画布验收通过');
