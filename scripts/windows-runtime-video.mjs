import fs from 'node:fs/promises';
import path from 'node:path';
import { downloadPinned, extractWheel, inventory, execute, sha256 } from './windows-runtime-common.mjs';

export async function prepareWindowsVideo({ resourceRoot, dependencyRoot, configuration, lock, cacheRoot, pythonForExtraction = 'python3' }) {
  const python = path.join(resourceRoot, configuration.pythonSource);
  await fs.access(python);
  const extractor = process.platform === 'win32' ? python : pythonForExtraction;
  const wrapper = path.join(dependencyRoot, 'node_modules/@napi-rs/canvas');
  if (JSON.parse(await fs.readFile(path.join(wrapper, 'package.json'), 'utf8')).version !== lock.canvasVersion) throw new Error('Windows Canvas 版本不符');
  const native = configuration.canvasNative;
  const nativeArchive = await downloadPinned(native.url, path.join(cacheRoot, `${native.sha256}.tgz`), native.sha256);
  const nativeRoot = path.join(resourceRoot, 'node_modules/@napi-rs', native.package);
  await fs.mkdir(nativeRoot, { recursive: true });
  const listing = await execute('tar', ['-tf', nativeArchive], { maxBuffer: 1024 * 1024 });
  if (listing.stdout.trim().split(/\r?\n/).some(p => !p.startsWith('package/') || p.includes('\\') || p.split('/').includes('..'))) throw new Error('Canvas 归档路径无效');
  await execute('tar', ['-xf', nativeArchive, '--strip-components=1', '-C', nativeRoot]);
  await fs.cp(wrapper, path.join(resourceRoot, 'node_modules/@napi-rs/canvas'), { recursive: true });
  const packages = path.join(resourceRoot, 'video/python-packages');
  for (const wheel of configuration.pythonWheels) {
    const archive = await downloadPinned(wheel.url, path.join(cacheRoot, wheel.filename), wheel.sha256);
    await extractWheel(extractor, archive, packages);
  }
  await fs.mkdir(path.join(resourceRoot, 'bin'), { recursive: true });
  for (const [name, tool] of Object.entries(configuration.tools)) {
    const archive = await downloadPinned(tool.url, path.join(cacheRoot, `${tool.archiveSha256}.zip`), tool.archiveSha256);
    const output = path.join(resourceRoot, 'bin', `${name}.exe`);
    const script = 'import sys,zipfile,pathlib; z=zipfile.ZipFile(sys.argv[1]); i=z.getinfo(sys.argv[2]); assert i.file_size<200*1024*1024; pathlib.Path(sys.argv[3]).write_bytes(z.read(i)); pathlib.Path(sys.argv[5]).write_bytes(z.read(sys.argv[4]))';
    await execute(extractor, ['-I', '-B', '-c', script, archive, tool.entry, output, configuration.toolLicenseEntry, path.join(resourceRoot, 'video', `${name}-LICENSE.txt`)], { timeout: 30000 });
    if (sha256(await fs.readFile(output)) !== tool.binarySha256) throw new Error('Windows 视频程序摘要不符');
  }
  if (process.platform === 'win32') await probeWindowsVideo(resourceRoot, configuration.pythonSource);
  const files = {};
  for (const directory of ['scripts/video', 'vendor/video', 'tools/handdraw-production/assets', 'skills/ip-handdraw-video', 'node_modules/@napi-rs', 'video/python-packages', 'bin']) {
    for (const [name, entry] of Object.entries(await inventory(path.join(resourceRoot, directory)))) files[`${directory}/${name}`] = entry.sha256;
  }
  for (const name of ['ffmpeg', 'ffprobe']) { const rel = `video/${name}-LICENSE.txt`; files[rel] = sha256(await fs.readFile(path.join(resourceRoot, rel))); }
  await fs.writeFile(path.join(resourceRoot, 'video/runtime-manifest.json'), JSON.stringify({ version: 1, target: 'win32-x64', available: true, python: configuration.pythonSource, lockSha256: sha256(JSON.stringify(lock)), files }, null, 2) + '\n', { flag: 'wx' });
}

export async function probeWindowsVideo(resourceRoot, pythonRelative = 'echo/runtime/win32-x64/python/python.exe') {
  if (process.platform !== 'win32') throw new Error('Windows 视频探针只能在 Windows 运行');
  const python = path.join(resourceRoot, pythonRelative);
  const script = 'import sys;sys.path.insert(0,sys.argv[1]);import PIL,numpy,scipy,fontTools,requests;print("video-python-ready")';
  const result = await execute(python, ['-I', '-B', '-c', script, path.join(resourceRoot, 'video/python-packages')], { timeout: 60000 });
  if (result.stdout.trim() !== 'video-python-ready') throw new Error('Windows 视频 Python 导入失败');
  for (const name of ['ffmpeg', 'ffprobe']) await execute(path.join(resourceRoot, 'bin', `${name}.exe`), ['-version'], { timeout: 30000 });
  const loader = 'const {createRequire}=require("node:module");const r=createRequire(process.argv[1]+"/package.json");const {createCanvas}=r("@napi-rs/canvas");if(createCanvas(8,8).toBuffer("image/png").length<10)throw Error("canvas");';
  await execute(process.execPath, ['-e', loader, resourceRoot], { timeout: 30000 });
}
