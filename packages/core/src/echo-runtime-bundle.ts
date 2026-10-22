import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ECHO_RUNTIME_MANIFEST_PINS } from './echo-runtime-pins.js';

export interface EchoRuntimeBundle {
  version: string;
  sourceRoot: string;
  pythonCandidates: string[];
  capabilities: string[];
  manifestSha256: string;
}
function relative(value: unknown): string {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.includes('\0') || path.posix.isAbsolute(value) || value.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('Echo 运行资源路径无效');
  return value;
}
const within = (root: string, target: string) => target === root || target.startsWith(root + path.sep);

/** 只使用签名应用资源目录中的固定清单；不导入任意候选，不执行程序。 */
export async function resolveEchoRuntimeBundle(resourceRoot: string, platform = process.platform, arch = process.arch, expectedManifestSha256 = ECHO_RUNTIME_MANIFEST_PINS[`${platform}-${arch}`]): Promise<EchoRuntimeBundle> {
  if (!path.isAbsolute(resourceRoot) || path.resolve(resourceRoot) !== resourceRoot) throw new Error('Echo 运行资源根路径无效');
  const root = path.join(resourceRoot, 'echo', 'runtime', `${platform}-${arch}`);
  let text: string;
  try {
    if (await fs.realpath(root) !== root || (await fs.lstat(path.join(root, 'manifest.json'))).isSymbolicLink()) throw new Error('Echo 运行资源含外部链接');
    const stat = await fs.stat(path.join(root, 'manifest.json'));
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('Echo 运行资源清单无效');
    text = await fs.readFile(path.join(root, 'manifest.json'), 'utf8');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Echo 随包运行资源缺失，请更新工作台');
    throw cause;
  }
  if (!expectedManifestSha256 || !/^[a-f0-9]{64}$/.test(expectedManifestSha256) || createHash('sha256').update(text).digest('hex') !== expectedManifestSha256) throw new Error('Echo 运行资源清单不属于当前已核验版本');
  const m = JSON.parse(text) as Record<string, unknown>;
  if (m.schemaVersion !== 1 || m.platform !== `${platform}-${arch}` || typeof m.version !== 'string' || !m.version || !Array.isArray(m.capabilities) || !m.capabilities.every(c => typeof c === 'string' && /^[a-z][a-z0-9-]*$/.test(c)) || !m.files || typeof m.files !== 'object' || Array.isArray(m.files)) throw new Error('Echo 运行资源清单或平台不兼容');
  const python = relative(m.python), source = relative(m.source);
  const files = m.files as Record<string, { sha256?: unknown }>;
  if (!Object.hasOwn(files, python) || !Object.keys(files).some(f => f.startsWith(source + '/')) || Object.keys(files).length > 20000) throw new Error('Echo 运行资源路径未进入清单');
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(target);
      else found.push(path.relative(root, target).split(path.sep).join('/'));
    }
  }
  await walk(root);
  if (JSON.stringify(found.filter(f => f !== 'manifest.json').sort()) !== JSON.stringify(Object.keys(files).sort())) throw new Error('Echo 运行资源清单与实际文件不一致');
  for (const [raw, entry] of Object.entries(files)) {
    const name = relative(raw), file = path.join(root, name);
    if (!entry || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('Echo 运行资源校验字段无效');
    const resolved = await fs.realpath(file);
    if (!within(root, resolved)) throw new Error('Echo 运行资源含外部链接');
    // 解释器发行包内部允许合法链接；业务脚本保持普通文件。
    if (name.startsWith(source + '/') && (await fs.lstat(file)).isSymbolicLink()) throw new Error('Echo 业务来源不能是链接');
    const stat = await fs.stat(resolved);
    if (!stat.isFile() || stat.size > 160 * 1024 * 1024) throw new Error('Echo 运行资源文件无效');
    if (createHash('sha256').update(await fs.readFile(resolved)).digest('hex') !== entry.sha256) throw new Error('Echo 运行资源内容校验失败，请重新准备');
  }
  if (!(await fs.stat(path.join(root, source))).isDirectory()) throw new Error('Echo 来源路径无效');
  await fs.access(path.join(root, python), process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
  return { version: m.version, sourceRoot: path.join(root, source), pythonCandidates: [path.join(root, python)], capabilities: m.capabilities as string[], manifestSha256: createHash('sha256').update(text).digest('hex') };
}
