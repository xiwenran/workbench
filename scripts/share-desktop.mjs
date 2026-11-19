import fs from 'node:fs/promises';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractFile, listPackage } from '@electron/asar';
import { archiveDirectory } from './package-desktop.mjs';
import { checkEchoShareEntry } from './verify-echo-share.mjs';

const privateName = name => /^(?:\.env.*|(?:auth|sessions?|tokens?|cookies?|credentials|secrets|accounts)(?:[-_.].*)?\.(?:json|jsonl|sqlite|sqlite3|db)|(?:sessions?|projects|userData|appData)|\.git|device\.json|runtime-env\.json)$/i.test(name);

export async function shareInfo(app, platform) {
  if (!['darwin', 'win32'].includes(platform)) throw new Error('分享包支持 macOS 和 Windows');
  const resources = path.join(app, platform === 'darwin' ? 'Contents/Resources' : 'resources');
  const archive = path.join(resources, 'app.asar');
  let info;
  const exists = await fs.access(archive).then(() => true, e => {
    if (e.code === 'ENOENT') return false;
    throw e;
  });
  if (exists) {
    for (const file of listPackage(archive)) {
      const entry = file.replaceAll('\\', '/').replace(/^\/+/, '');
      if (entry.split('/').some(privateName)) throw new Error('应用包包含本机数据，拒绝分享');
      await checkEchoShareEntry(entry, () => extractFile(archive, entry));
    }
    info = JSON.parse(extractFile(archive, 'build-info.json').toString());
  } else {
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
      const full = path.join(dir, item.name);
      let isFile = item.isFile();
      if (item.isSymbolicLink()) {
        const resolved = await fs.realpath(full);
        if (!resolved.startsWith(app + path.sep)) throw new Error('分享源含应用目录外链接');
        isFile = (await fs.stat(resolved)).isFile();
      }
      await checkEchoShareEntry(path.relative(app, full), isFile ? () => fs.readFile(full) : undefined);
      if (item.isDirectory()) await inspect(full);
    }
  }
  await inspect(app);
  if (platform === 'darwin') execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  await fs.mkdir(output, { recursive: false });
  const file = `工作台-${info.version}-${info.commit}-${info.codexTarget}.zip`;
  const guide = `工作台 v${info.version} (${info.commit})\n适用平台：${info.codexTarget}\n\n安装与开始使用\n1. 解压 ZIP。Mac 将「工作台.app」拖到「应用程序」后打开；Windows 将整个文件夹保存在固定位置，双击 Tuyan.exe。Windows 不要只复制一个 exe。\n2. 使用自己的账号连接 AI，选择或新建本机项目。分享包不含制作者的账号、连接配置、会话或个人项目。\n3. 电脑操作默认提供给 AI 会话，可按任务需要调用。Mac 首次使用需本人在系统设置中授予辅助功能和屏幕录制权限；可在「设置 → 软件准备」暂停或恢复。应用界面内容可能交给当前 AI 服务处理。\n4. 知识库、图片、图文合成、视频及运营模块从左侧进入，外部数据、图片生成和发布服务按需使用自己的账号配置。常用运行组件已随包提供，无需另行安装开发环境。\n5. 内容雷达的 Android 环境按需另行准备，不包含在分享包中。至少预留 12 GiB 存储，按照页面提示启用所需虚拟化支持，阅读并确认 Android SDK 许可后安装，再从官方渠道取得对应 App。\n\n平台要求与系统提示\nMac 包适用于 Apple 芯片，Windows 包适用于 x64 Windows 10／11。首次打开如遇系统安全提示，先核对分享来源与 SHA-256；不要关闭系统安全保护。若提示恶意软件或文件损坏，停止运行并联系分享方核对文件。Windows 实机首次打开时，保持整个应用文件夹完整，按系统提示处理启动确认并使用自己的账号连接服务。Windows 知识库和运营反馈请保存在支持安全事务的本地 NTFS 文件夹，网络盘和加密目录不支持。实际外部服务的可用性与费用以各自账号和服务为准。\n`;
  const productCardGuide = `
小红书图文挂商品卡
在已支持商品卡的工作台版本，先连接自己的飞书和蚁小二账号，并核对小红书发布账号有挂车权限。
• 工作台内：在 AI 会话说清笔记、发布账号和时间，再加一句「挂我店里的小学语文课件」。工作台会在原发布预览里显示商品卡和规格，整批确认一次。
• Codex 桌面端：保持工作台在同一台电脑上运行。在 Codex 会话用同样的说法，Codex 通过工作台发布 Skill 和专用命令调用，不需要独立配置蚁小二 CLI。
• 两边均按目标账号的可挂商品列表核对。确认建档时自动填写飞书文本列「小红书挂车规格ID」，原有发布放行照常。到点工作台会再核对该账号、商品和规格。
• 已有排期补挂目前没有通用入口。给已有笔记补挂需要单条核对和确认，直接填飞书列无法完成工作台的商品确认。
`;
  const preparedGuide = (info.distributionMode === 'light' ? guide.replace('常用运行组件已随包提供，无需另行安装开发环境。', '首次使用会自动下载并校验所需组件，请保持联网并留出存储空间；进度和失败重试见「设置 → 工作台 → 软件准备」。准备后会在本机复用，无需另行安装开发环境。') : guide) + productCardGuide;
  const finalGuide = preparedGuide + (platform === 'darwin' ? '\nMac 首次打开：先将应用复制到「应用程序」并尝试打开。若提示无法验证开发者，确认来自可信分享方后，进入「系统设置 → 隐私与安全性」，找到该应用，点「仍要打开」，再点「打开」；系统可能要求登录密码。无需创建或导入证书，不要关闭系统安全保护。受管理电脑可能不提供此选项。若提示恶意软件或文件损坏，请联系分享方核对文件，不强行放行。官方说明：https://support.apple.com/en-us/102445\n本地签名与系统凭据授权不同，更新后仍可能出现钥匙串确认。\n' : '');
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
