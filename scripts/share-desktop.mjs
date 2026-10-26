import fs from 'node:fs/promises';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractFile, listPackage } from '@electron/asar';
import { archiveDirectory } from './package-desktop.mjs';

const privateName = name => /^(?:\.env.*|(?:auth|sessions?|tokens?|cookies?|credentials|secrets|accounts)(?:[-_.].*)?\.(?:json|jsonl|sqlite|sqlite3|db)|(?:sessions?|projects|userData|appData)|\.git|device\.json|runtime-env\.json)$/i.test(name);

export async function shareInfo(app, platform) {
  if (!['darwin', 'win32'].includes(platform)) throw new Error('分享包支持 macOS 和 Windows');
  const resources = path.join(app, platform === 'darwin' ? 'Contents/Resources' : 'resources');
  const archive = path.join(resources, 'app.asar');
  let info;
  try {
    await fs.access(archive);
    const files = listPackage(archive);
    if (files.some(f => f.split('/').some(privateName))) throw new Error('应用包包含本机数据，拒绝分享');
    info = JSON.parse(extractFile(archive, 'build-info.json').toString());
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    info = JSON.parse(await fs.readFile(path.join(resources, 'app/build-info.json'), 'utf8'));
  }
  if (!/^\d+\.\d+\.\d+/.test(info.version) || !/^[a-f0-9]{7,40}$/.test(info.commit) || !['darwin-arm64', 'darwin-x64', 'win32-x64'].includes(info.codexTarget) || !info.codexTarget.startsWith(platform + '-')) throw new Error('应用构建身份与目标平台不一致');
  const exe = path.join(app, platform === 'darwin' ? 'Contents/MacOS/Tuyan' : 'Tuyan.exe'); await fs.access(exe);
  return info;
}
export async function createShare(app, output, platform = process.platform) {
  app = await fs.realpath(app); output = path.resolve(output);
  output = path.join(await fs.realpath(path.dirname(output)), path.basename(output));
  if (output === app || output.startsWith(app + path.sep)) throw new Error('分享输出不能位于应用目录内');
  const info = await shareInfo(app, platform);
  // 本机账号、项目、Android 设备和会话只在应用目录外；额外逐路径检查防止错误选中数据目录。
  async function inspect(dir) {
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
      if (privateName(item.name)) throw new Error('分享源含个人运行数据：' + item.name);
      if (item.isDirectory()) await inspect(path.join(dir, item.name));
      else if (item.isSymbolicLink()) {
        const resolved = await fs.realpath(path.join(dir, item.name));
        if (!resolved.startsWith(app + path.sep)) throw new Error('分享源含应用目录外链接');
      }
    }
  }
  await inspect(app);
  if (platform === 'darwin') execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  await fs.mkdir(output, { recursive: false });
  const file = `工作台-${info.version}-${info.commit}-${info.codexTarget}.zip`;
  const guide = `工作台 v${info.version} (${info.commit})\n适用平台：${info.codexTarget}\n\n1. 解压 ZIP，将工作台${platform === 'darwin' ? '.app 拖到「应用程序」后打开。' : '文件夹保存到固定位置，双击 Tuyan.exe。'}\n2. 使用自己的账号连接 AI，分享包不含制作者的账号、连接配置或个人项目。\n3. 打开「设置 → 内容雷达」，选择独立空文件夹或已有采集环境。\n4. 首次安装至少需要 12 GiB，可使用兼容磁盘（Mac 为 APFS／Mac OS 扩展）。阅读并确认 Android SDK 许可后点击安装，保持网络连接。\n5. 环境就绪后启动设备，从官方渠道取得 APK，在页面选择对应平台安装；首次引导在虚拟手机窗口处理。签名不匹配时会拒绝安装。\n6. 回到「内容雷达」收集账号、手动检查和查看作品材料。自动定时与自动模型分析尚未接通。\n\nWindows x64 已预留路径、设备锁和进程管理适配，完整原生运行仍需 Windows 实机验收；虚拟化和 Windows Hypervisor Platform 需要使用者自行在系统中启用。Mac 需与芯片架构匹配。Mac 临时签名包未经过 Apple 公证，系统首次打开可能提示确认；本工具不会自动绕过系统保护。\n`;
  const finalGuide = guide + (platform === 'darwin' ? '\nMac 首次打开：先将应用复制到「应用程序」并尝试打开。若提示无法验证开发者，确认来自可信分享方后，进入「系统设置 → 隐私与安全性」，找到该应用，点「仍要打开」，再点「打开」；系统可能要求登录密码。无需创建或导入证书，不要关闭系统安全保护。受管理电脑可能不提供此选项。若提示恶意软件或文件损坏，请联系分享方核对文件，不强行放行。官方说明：https://support.apple.com/en-us/102445\n本地签名与系统凭据授权不同，更新后仍可能出现钥匙串确认。\n' : '');
  const zip = path.join(output, file); await archiveDirectory(app, zip, { '使用说明.txt': finalGuide });
  const hash = createHash('sha256'); for await (const bytes of createReadStream(zip)) hash.update(bytes);
  const sha256 = hash.digest('hex');
  const receipt = { version: info.version, commit: info.commit, target: info.codexTarget, zip: file, sha256,
    includesPersonalData: false, includesAndroidRuntime: false, windowsRuntimeValidation: 'pending-real-machine', createdAt: new Date().toISOString() };
  await fs.writeFile(path.join(output, 'manifest.json'), JSON.stringify(receipt, null, 2));
  await fs.writeFile(path.join(output, 'SHA256SUMS.txt'), `${sha256}  ${file}\n`);
  await fs.writeFile(path.join(output, '使用说明.txt'), `${finalGuide}\n校验：SHA-256 ${sha256}\n`);
  return receipt;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = key => args.find(s => s.startsWith(key + '='))?.slice(key.length + 1);
  if (args.includes('--help')) console.log('npm run share:desktop -- --app=/绝对路径/工作台.app --output=/绝对路径/新分享目录 [--platform=darwin|win32]\n先用已有 build:desktop / package:desktop 命令生成应用，或选择已安装的工作台。输出 ZIP、使用说明和 SHA-256，不会上传或发布。');
  else {
    if (!value('--app') || !value('--output') || args.some(a => !['--app=', '--output=', '--platform='].some(p => a.startsWith(p)))) throw new Error('请用 --help 查看分享命令；须明确应用路径及新的输出目录');
    console.log(JSON.stringify(await createShare(value('--app'), value('--output'), value('--platform') ?? process.platform)));
  }
}
