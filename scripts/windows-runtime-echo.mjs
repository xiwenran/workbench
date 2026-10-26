import fs from 'node:fs/promises';
import path from 'node:path';
import { downloadPinned, extractPython, extractWheel, inventory, execute, sha256 } from './windows-runtime-common.mjs';

export const windowsPythonDistribution = Object.freeze({
  archive: 'cpython-3.13.17%2B20261021-x86_64-pc-windows-msvc-install_only.tar.gz',
  sha256: 'e10b46d9b03a3a494297f336770f55f86474d683061137b1cf595e12e47bcef5',
  wheel: 'https://files.pythonhosted.org/packages/97/c9/39d5b874e8b28845e4ec2202b5da735d0199dbe5b8fb85f91398814a9a46/pyyaml-6.0.3-cp313-cp313-win_amd64.whl',
  wheelSha256: '79005a0d97d5ddabfeeea4cf676af11e647e41d81c9a7722a193022accdb6b7c',
});

export async function prepareWindowsEcho({ destination, frozenSources, cache, pythonForExtraction }) {
  await fs.mkdir(destination, { recursive: true });
  const d = windowsPythonDistribution;
  const archive = await downloadPinned(`https://github.com/astral-sh/python-build-standalone/releases/download/20261021/${d.archive}`, path.join(cache, decodeURIComponent(d.archive)), d.sha256);
  const wheel = await downloadPinned(d.wheel, path.join(cache, path.basename(d.wheel)), d.wheelSha256);
  await extractPython(archive, destination);
  const python = path.join(destination, 'python/python.exe');
  // 跨平台准备仅解包；Windows 才运行随包解释器。
  const extractor = process.platform === 'win32' ? python : pythonForExtraction;
  await extractWheel(extractor, wheel, path.join(destination, 'python/Lib/site-packages'));
  for (const [relative, bytes] of frozenSources) {
    const file = path.join(destination, 'source', relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes, { flag: 'wx' });
  }
  const files = await inventory(destination);
  if (!Object.keys(files).some(name => /LICENSE|COPYING/i.test(name))) throw new Error('Windows Python 发行包缺少许可材料');
  const manifest = { schemaVersion: 1, version: 'cpython-3.13.17-20261021-pyyaml-6.0.3', platform: 'win32-x64', python: 'python/python.exe', source: 'source', capabilities: ['knowledge-current', 'knowledge-lint'], provenance: { pythonRelease: 'astral-sh/python-build-standalone:20261021', pythonArchiveSha256: d.sha256, pyYamlVersion: '6.0.3', pyYamlWheelSha256: d.wheelSha256 }, files };
  const text = JSON.stringify(manifest, null, 2) + '\n';
  await fs.writeFile(path.join(destination, 'manifest.json'), text, { flag: 'wx' });
  if (process.platform === 'win32') {
    const result = await execute(python, ['-I', '-B', '-c', 'import sys,yaml,msvcrt; assert sys.version_info[:3]==(3,13,17); assert yaml.__version__=="6.0.3"; print("echo-ready")'], { timeout: 30000 });
    if (result.stdout.trim() !== 'echo-ready') throw new Error('Windows 随包 Python 检查失败');
  }
  return sha256(text);
}
