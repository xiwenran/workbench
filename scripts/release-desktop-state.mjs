import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
// Codex tool-call identity is observation metadata, not a build input. Preserve every other variable.
export function releaseBuildEnvironment(environment = process.env) {
  const buildEnvironment = { ...environment };
  delete buildEnvironment.CODEX_TOOL_CALL_ID;
  return buildEnvironment;
}
export async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}
export async function verifyZipIntegrity(file) {
  if (process.platform === 'win32') throw new Error('当前发行ZIP完整性校验须在macOS或有unzip的环境运行；Windows本机入口尚未提供');
  const executable = process.platform === 'darwin' ? '/usr/bin/unzip' : 'unzip';
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-tqq', file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let diagnostic = '';
    child.stderr.on('data', bytes => { diagnostic = (diagnostic + bytes.toString()).slice(-1000); });
    child.once('error', error => reject(new Error(`ZIP完整性校验工具不可用：${error.message}`, { cause: error })));
    child.once('close', code => resolve({ passed: code === 0, method: 'unzip -tqq (structure and CRC)', exitCode: code, ...(code === 0 ? {} : { diagnostic }) }));
  });
}
export async function sampleVolumeUsage(volume) {
  const initial = await fs.statfs(volume), firstFree = initial.bavail * initial.bsize;
  const data = { sampleIntervalMs: 500, samples: 1, firstFreeBytes: firstFree, minimumFreeBytes: firstFree, lastFreeBytes: firstFree,
    scope: 'volume-level available-space samples; includes other processes and APFS shared-space effects; not exact task allocation', unavailable: [] };
  let pending = Promise.resolve(), stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    pending = pending.then(async () => {
      try { const sample = await fs.statfs(volume), free = sample.bavail * sample.bsize; data.samples++; data.lastFreeBytes = free; data.minimumFreeBytes = Math.min(data.minimumFreeBytes, free); }
      catch (error) { data.unavailable.push(error.message); }
    });
  }, 500);
  return { data, stop: async () => { stopped = true; clearInterval(timer); await pending; data.maximumObservedFreeDecreaseBytes = Math.max(0, data.firstFreeBytes - data.minimumFreeBytes); } };
}
export const git = (root, args, encoding = 'utf8') => execFileSync('git', args, { cwd: root, encoding, maxBuffer: 32 * 1024 * 1024 });
export function sourceEntries(root, commit) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('需要完整源码 commit');
  return git(root, ['ls-tree', '-rz', commit]).split('\0').filter(Boolean).map(item => {
    const at = item.indexOf('\t'), [mode, type, oid] = item.slice(0, at).split(' '), relative = item.slice(at + 1);
    if (type !== 'blob' || !['100644', '100755'].includes(mode)) throw new Error(`冻结输入拒绝链接或子模块：${relative}`);
    return { mode, oid, relative };
  });
}
export async function freezeSource(root, commit, destination) {
  await fs.mkdir(destination, { recursive: true });
  for (const { mode, oid, relative } of sourceEntries(root, commit)) {
    const input = path.join(root, relative), output = path.join(destination, relative);
    await fs.mkdir(path.dirname(output), { recursive: true });
    let cloned = false;
    try {
      const stat = await fs.lstat(input);
      if (stat.isFile() && await fs.realpath(input) === input) {
        await fs.copyFile(input, output, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
        const bytes = await fs.readFile(output);
        cloned = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === oid;
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!cloned) await fs.writeFile(output, git(root, ['cat-file', 'blob', oid], null), { flag: cloned ? 'wx' : 'w' });
    await fs.chmod(output, mode === '100755' ? 0o755 : 0o644);
  }
}

// Hash actual installed bytes as well as the lockfile: patched or partially installed dependencies cannot reuse a release.
export async function hashTree(directory, ancestors = new Set()) {
  const real = await fs.realpath(directory);
  if (ancestors.has(real)) throw new Error(`依赖含循环链接：${directory}`);
  const next = new Set([...ancestors, real]), entries = [];
  for (const name of (await fs.readdir(directory)).sort()) {
    const file = path.join(directory, name), stat = await fs.lstat(file);
    if (stat.isDirectory()) entries.push([name, 'directory', await hashTree(file, next)]);
    else if (stat.isSymbolicLink()) {
      const target = await fs.stat(file);
      entries.push([name, 'link', await fs.readlink(file), target.isDirectory() ? await hashTree(file, next) : await hashFile(file)]);
    } else if (stat.isFile()) entries.push([name, stat.mode & 0o777, await hashFile(file)]);
    else throw new Error(`构建输入类型不支持：${file}`);
  }
  return sha(JSON.stringify(entries));
}
export async function inputFingerprint(root, options) {
  const tracked = [];
  for (const { relative } of sourceEntries(root, options.commit)) {
    // Documentation is frozen and checked, but never executed by this build.
    if (/^(?:docs\/|README|AGENTS\.md|CLAUDE\.md)/.test(relative)) continue;
    const file = path.join(root, relative), stat = await fs.lstat(file);
    if (!stat.isFile() || await fs.realpath(file) !== file) throw new Error(`当前执行输入不能为链接：${relative}`);
    tracked.push([relative, stat.mode & 0o777, await hashFile(file)]);
  }
  return sha(JSON.stringify({ schema: 1, options, tracked, scripts: await hashTree(path.join(root, 'scripts')),
    executionSources: await hashTree(path.join(root, 'packages/core/src')), desktopSources: await hashTree(path.join(root, 'apps/desktop/src')),
    dependencies: await hashTree(path.join(root, 'node_modules')), node: await hashFile(process.execPath),
    nodeVersion: process.version, host: [process.platform, process.arch], environmentDigest: sha(JSON.stringify(Object.entries(releaseBuildEnvironment()).sort())),
    systemTools: process.platform === 'darwin' ? [execFileSync('/usr/bin/sw_vers', [], { encoding: 'utf8' }), ...await Promise.all(['/usr/bin/codesign', '/usr/libexec/PlistBuddy', '/usr/bin/security', '/bin/cp', '/usr/bin/unzip'].map(hashFile))] : process.version }));
}

export async function createOwnedRun(parent) {
  await fs.mkdir(parent, { recursive: true });
  if (await fs.realpath(parent) !== parent) throw new Error('构建临时根含链接');
  const directory = path.join(parent, `release-${randomUUID()}`);
  await fs.mkdir(directory, { mode: 0o700 });
  const stat = await fs.lstat(directory), token = randomUUID(), owner = { schema: 1, directory, token, dev: stat.dev, ino: stat.ino, pid: process.pid };
  await fs.writeFile(path.join(directory, 'release-owner.json'), JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
  const lockPath = path.join(directory, 'release-active.lock'), lock = await fs.open(lockPath, 'wx', 0o600);
  await lock.writeFile(JSON.stringify({ token, pid: process.pid }));
  await fs.writeFile(path.join(directory, 'release-process-groups.json'), JSON.stringify({ token, groups: [] }), { flag: 'wx', mode: 0o600 });
  return { ...owner, owner, lock, lockPath, lockStat: await lock.stat() };
}
export async function reacquireOwnedRun(parent, expectedOwner) {
  if (!expectedOwner || path.dirname(expectedOwner.directory) !== parent || !/^release-[a-f0-9-]{36}$/.test(path.basename(expectedOwner.directory)) || await fs.realpath(parent) !== parent) throw new Error('清理目标不属于发行入口临时根');
  const directory = expectedOwner.directory, stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.dev !== expectedOwner.dev || stat.ino !== expectedOwner.ino || await fs.realpath(directory) !== directory) throw new Error('清理目录身份变化');
  const ownerPath = path.join(directory, 'release-owner.json'), originalLock = path.join(directory, 'release-active.lock');
  if (!(await fs.lstat(ownerPath)).isFile() || await fs.realpath(ownerPath) !== ownerPath || !(await fs.lstat(originalLock)).isFile() || await fs.realpath(originalLock) !== originalLock) throw new Error('清理归属文件含链接');
  const owner = JSON.parse(await fs.readFile(ownerPath, 'utf8')), active = JSON.parse(await fs.readFile(originalLock, 'utf8'));
  if (JSON.stringify(owner) !== JSON.stringify(expectedOwner) || active.token !== owner.token || active.pid !== owner.pid) throw new Error('清理归属与回执不符');
  try { process.kill(owner.pid, 0); throw new Error('构建进程仍活动，保留临时层'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
  await assertNoActiveGroups(directory, owner.token);
  const lockPath = path.join(directory, 'release-cleanup.lock'), lock = await fs.open(lockPath, 'wx', 0o600);
  await lock.writeFile(JSON.stringify({ token: owner.token, pid: process.pid }));
  return { ...owner, owner, pid: process.pid, lockPath, lock, lockStat: await lock.stat() };
}
async function assertNoActiveGroups(directory, token) {
  const file = path.join(directory, 'release-process-groups.json');
  if (!(await fs.lstat(file)).isFile() || await fs.realpath(file) !== file) throw new Error('子进程归属记录无效');
  const registry = JSON.parse(await fs.readFile(file, 'utf8'));
  if (registry.token !== token || !Array.isArray(registry.groups) || registry.groups.some(pid => !Number.isSafeInteger(pid) || pid <= 1)) throw new Error('子进程归属记录不符');
  for (const pid of registry.groups) {
    try { process.kill(-pid, 0); throw new Error(`构建子进程组仍活动，保留临时层：${pid}`); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}
export async function cleanupOwnedRun(run) {
  // Never discover candidates. Only the original live handle can authorize deleting this newly created tree.
  if (!run?.lock || run.pid !== process.pid) throw new Error('临时层缺少本进程活动锁');
  const stat = await fs.lstat(run.directory), lockStat = await fs.lstat(run.lockPath), handleStat = await run.lock.stat();
  if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(run.directory) !== run.directory || stat.dev !== run.dev || stat.ino !== run.ino || lockStat.isSymbolicLink() || lockStat.dev !== run.lockStat.dev || lockStat.ino !== run.lockStat.ino || handleStat.ino !== lockStat.ino) throw new Error('临时层身份或锁已变化，保留现场');
  const owner = JSON.parse(await fs.readFile(path.join(run.directory, 'release-owner.json'), 'utf8'));
  const lockOwner = JSON.parse(await fs.readFile(run.lockPath, 'utf8'));
  if (JSON.stringify(owner) !== JSON.stringify(run.owner) || lockOwner.token !== run.token || lockOwner.pid !== process.pid) throw new Error('临时层归属不匹配，保留现场');
  async function inspect(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await fs.realpath(file);
        if (!target.startsWith(run.directory + path.sep)) throw new Error('临时层含外部链接，保留现场');
      } else if (entry.isDirectory()) await inspect(file);
      else if (!entry.isFile()) throw new Error('临时层文件类型异常，保留现场');
    }
  }
  await inspect(run.directory);
  await assertNoActiveGroups(run.directory, run.token);
  await fs.rm(run.directory, { recursive: true });
  await run.lock.close();
}
export async function diskUsage(directory) {
  let logicalBytes = 0, allocatedBytes = 0;
  async function visit(file) {
    const stat = await fs.lstat(file);
    logicalBytes += stat.size; allocatedBytes += (stat.blocks ?? 0) * 512;
    if (stat.isDirectory()) for (const name of await fs.readdir(file)) await visit(path.join(file, name));
  }
  await visit(directory);
  return { logicalBytes, allocatedBytes, note: 'allocatedBytes 含 APFS 共享块重复计数；实际释放量以同卷 statfs 前后差值为准' };
}
export async function runStage(name, args, { root, measurements, owner }) {
  const started = performance.now(), samples = [], child = spawn(process.execPath, args, { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: releaseBuildEnvironment() });
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes; process.stdout.write(bytes); });
  child.stderr.on('data', bytes => { stderr += bytes; process.stderr.write(bytes); });
  const completion = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  if (owner && child.pid) {
    const file = path.join(owner.directory, 'release-process-groups.json'), registry = JSON.parse(await fs.readFile(file, 'utf8'));
    if (registry.token !== owner.token) throw new Error('构建子进程组归属不符');
    registry.groups.push(child.pid);
    await fs.writeFile(file, JSON.stringify(registry));
  }
  const timer = setInterval(() => {
    try {
      const rows = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' }).trim().split('\n').map(row => row.trim().split(/\s+/).map(Number));
      const ids = new Set([child.pid]);
      for (let previous = 0; previous !== ids.size;) { previous = ids.size; for (const [pid, ppid] of rows) if (ids.has(ppid)) ids.add(pid); }
      samples.push(rows.filter(([pid]) => ids.has(pid)).reduce((sum, [, , rss]) => sum + rss * 1024, 0));
    } catch (error) { samples.push({ unavailable: error.message }); }
  }, 500);
  try {
    const code = await completion;
    measurements.push({ name, durationMs: Math.round(performance.now() - started), rssPeakSampleBytes: Math.max(0, ...samples.filter(value => typeof value === 'number')), rssSampleIntervalMs: 500, rssSamples: samples.length, rssScope: 'child process tree; brief peaks may be missed', rssUnavailable: samples.filter(value => typeof value !== 'number'), exitCode: code });
    if (code !== 0) throw new Error(`${name} 失败（${code}）：${stderr.slice(-1500)}`);
    return stdout;
  } finally { clearInterval(timer); }
}
export async function validReceipt(output, key) {
  try {
    const receipt = JSON.parse(await fs.readFile(path.join(output, 'release-receipt.json'), 'utf8'));
    if (receipt.schema !== 1 || receipt.status !== 'complete' || receipt.inputKey !== key || !receipt.files || !Object.keys(receipt.files).some(name => name.endsWith('.zip'))) return null;
    for (const [name, expected] of Object.entries(receipt.files)) {
      if (path.basename(name) !== name) return null;
      const file = path.join(output, name), stat = await fs.lstat(file);
      if (!stat.isFile() || await fs.realpath(file) !== file || await hashFile(file) !== expected) return null;
      if (name.endsWith('.zip') && !(await verifyZipIntegrity(file)).passed) return null;
    }
    return receipt;
  } catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
}
