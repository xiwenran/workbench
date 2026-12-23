#!/usr/bin/env node
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const help = `工作台笔记上传命令（复用正在运行的工作台本机授权，不连接独立发布服务）
用法：node scripts/workbench-publish.mjs <命令> [选项]

只读：context、status、accounts、product-cards、workspace、records、job、publication-status
本地素材：register-source、upload-start、upload-file、upload-complete、scan
排期与建档：save-workspace、validate、preview、confirm
原任务：publication-status 查询「发布管理」工作区的既有任务、账号绑定和回执。
日常排期使用发布页的蚁小二队列；比特旧任务保留查询。
补发核对：recover-records --input <含 recordIds 数组的 JSON 文件> --confirm
按所选小红书原排期核对蚁小二状态。已发布的回写飞书，发布中的继续跟踪，确认未发的按原账号补发。

通用选项：--input <JSON 文件>  --project <项目编号>  --channel production|candidate|development  --app-data <应用数据目录>
默认使用正式工作台的「发布管理」工作区，无需在界面选择项目。
upload-file：--upload-id <编号> --relative-path <相对路径> --file <图片或视频>
job：--job-id <编号>
confirm：--preview-id <已审预览编号> --confirm [--approve-topics <该预览返回的 approvalFingerprint>]
同店铺同主题跨账号须核对 preview.approvals 后，显式传入该预览的 approvalFingerprint；不跳过其他排期约束。

推荐引用原目录：context -> register-source（input 为 {"relativePath":"<原笔记目录绝对路径>"}）-> scan -> validate -> preview，不复制素材。
项目内目录可传相对路径；外部素材也可使用 upload-start -> upload-file -> upload-complete -> scan -> validate -> preview。
建档全部完成后，工作台自动清理 upload 会话复制进「发布管理」的对应笔记副本（任务回执 uploadCopyCleanup）；引用的原目录不会自动删除。
确认成品、文案、账号与时间并完成核对后，再执行 confirm；通过 job 与 records 核验结果。
确认结果未知时，在原批准仍有效的前提下可使用原 previewId 显式再次 confirm --confirm。
已有任务时返回原 jobId；首次请求未到达时可能首次启动建档，不要创建新预览。
取得编号不代表已完成执行；任务无进度、工作台已重启或预览已过期时停止并核对飞书记录。
输入文件仅包含该命令的业务参数。例如 records：{"platform":"xiaohongshu","limit":20}。
product-cards：{"accountName":"小红书发布账号昵称"}，可选 keyword 或 cursor。传入该页返回的 productId 可预览商品卡。
preview 可在小红书图文 records 的单条记录加入 productCard。用 {"skuId":"已核对的规格 ID"} 精确匹配，或用 {"keyword":"商品名"} 搜索；无挂卡要求时省略。
预览中的 productCard.name 与账号一并核对。整批确认后使用原 previewId 与返回的 approvalFingerprint（--approve-topics）；确认后自动写入飞书挂车规格 ID。
本命令通过 127.0.0.1 本机回环接口连接运行中的 macOS / Windows / Linux 桌面工作台。工作台未运行或握手文件缺失时会明确失败。`;

const VALID_CHANNELS = new Set(['production', 'candidate', 'development']);

export function defaultAppDataCandidates(platform = process.platform, env = process.env, homeDir = os.homedir(), channel = 'production') {
  const candidates = [];
  if (env.WORKBENCH_APP_DATA && env.WORKBENCH_APP_DATA.trim()) {
    candidates.push(path.resolve(env.WORKBENCH_APP_DATA.trim()));
  }
  if (platform === 'darwin') {
    if (channel === 'candidate') {
      candidates.push(path.join(homeDir, 'Library', 'Application Support', 'com.xili.contentworkbench.tauri-candidate', 'appData'));
      candidates.push(path.join(homeDir, 'Library', 'Application Support', 'com.xili.contentworkbench.tauri-candidate'));
      candidates.push(path.join(homeDir, '.config', 'content-workbench-candidate'));
    }
    candidates.push(path.join(homeDir, 'Library', 'Application Support', 'com.xili.contentworkbench'));
    candidates.push(path.join(homeDir, '.config', 'content-workbench'));
  } else if (platform === 'win32') {
    const localAppDataBase = env.LOCALAPPDATA && env.LOCALAPPDATA.trim()
      ? env.LOCALAPPDATA.trim()
      : path.join(homeDir, 'AppData', 'Local');
    const appDataBase = env.APPDATA && env.APPDATA.trim()
      ? env.APPDATA.trim()
      : path.join(homeDir, 'AppData', 'Roaming');
    if (channel === 'candidate') {
      candidates.push(path.join(localAppDataBase, 'com.xili.contentworkbench.tauri-candidate', 'appData'));
      candidates.push(path.join(homeDir, 'AppData', 'Local', 'com.xili.contentworkbench.tauri-candidate', 'appData'));
      candidates.push(path.join(appDataBase, 'com.xili.contentworkbench.tauri-candidate', 'appData'));
      candidates.push(path.join(appDataBase, 'content-workbench-candidate'));
    }
    candidates.push(path.join(appDataBase, 'content-workbench'));
    candidates.push(path.join(homeDir, 'AppData', 'Roaming', 'content-workbench'));
  } else {
    const xdgBase = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()
      ? env.XDG_CONFIG_HOME.trim()
      : path.join(homeDir, '.config');
    if (channel === 'candidate') {
      candidates.push(path.join(xdgBase, 'content-workbench-candidate'));
    }
    candidates.push(path.join(xdgBase, 'content-workbench'));
    candidates.push(path.join(homeDir, '.config', 'content-workbench'));
  }
  return [...new Set(candidates)];
}

export async function bridgeFilePathForChannel(channel = 'production', appData = '') {
  if (!VALID_CHANNELS.has(channel)) throw new Error('工作台通道无效，仅支持 production、candidate 或 development');
  const roots = appData && appData.trim()
    ? [path.resolve(appData.trim())]
    : defaultAppDataCandidates(process.platform, process.env, os.homedir(), channel);
  for (const root of roots) {
    const candidate = path.join(root, 'bridge', `${channel}.json`);
    const stat = await fs.lstat(candidate).catch(() => null);
    if (stat?.isFile()) return candidate;
  }
  return path.join(roots[0], 'bridge', `${channel}.json`);
}

export async function socketPathForChannel(channel = 'production', appData = '') {
  return bridgeFilePathForChannel(channel, appData);
}

export async function readBridgeDescriptor(bridgePath) {
  const dirPath = path.dirname(bridgePath);
  const directory = await fs.lstat(dirPath);
  const fileInfo = await fs.lstat(bridgePath);
  if (!directory.isDirectory() || directory.isSymbolicLink() || !fileInfo.isFile() || fileInfo.isSymbolicLink()) {
    throw new Error('工作台本地桥握手文件状态无效');
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    if (directory.uid !== process.getuid() || (directory.mode & 0o077) || fileInfo.uid !== process.getuid() || (fileInfo.mode & 0o077)) {
      throw new Error('工作台本地桥目录或握手文件权限无效');
    }
  }
  const descriptor = JSON.parse(await fs.readFile(bridgePath, 'utf8'));
  if (!descriptor || typeof descriptor !== 'object') {
    throw new Error('工作台本地桥握手文件格式无效');
  }
  const port = Number(descriptor.port);
  const token = typeof descriptor.token === 'string' ? descriptor.token.trim() : '';
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
    throw new Error('工作台本地桥握手信息缺少有效端口或令牌');
  }
  return {
    port,
    token,
    channel: descriptor.channel,
    pid: descriptor.pid,
    appData: descriptor.appData,
    protocolVersion: descriptor.protocolVersion ?? 1,
  };
}

export async function sendPublishingRequest(bridgeTarget, request) {
  const descriptor = typeof bridgeTarget === 'string'
    ? await readBridgeDescriptor(bridgeTarget)
    : bridgeTarget;
  const port = Number(descriptor?.port);
  const token = typeof descriptor?.token === 'string' ? descriptor.token.trim() : '';
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
    throw new Error('工作台本地桥连接参数无效');
  }
  const body = Buffer.from(JSON.stringify(request), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        hostname: '127.0.0.1',
        port,
        path: '/api/local-cli/invoke',
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${port}`,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': String(body.length),
        },
        timeout: 310_000,
      },
      res => {
        const chunks = [];
        let bytes = 0;
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > 32 * 1024 * 1024) {
            req.destroy();
            reject(new Error('工作台返回过大，请缩小查询范围'));
          } else {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let result;
          try {
            result = JSON.parse(raw);
          } catch {
            reject(new Error(`工作台本地桥返回无效 JSON（HTTP ${res.statusCode ?? 0}）`));
            return;
          }
          if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
            reject(new Error('工作台发布连接返回了无效协议'));
            return;
          }
          if (result.protocolVersion !== undefined && result.protocolVersion !== 1) {
            reject(new Error(`工作台本地桥协议版本不兼容：${result.protocolVersion}`));
            return;
          }
          resolve(result);
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('工作台发布请求超时，结果可能未返回，请核对原任务后再操作'));
    });
    req.on('error', reject);
    req.end(body);
  });
}

export async function runPublishingCli(args, options = {}) {
  if (!args.length || args[0] === '--help') return { help };
  const [command, ...rest] = args;
  const flags = {};
  const permitted = new Set(['input', 'project', 'channel', 'app-data', 'preview-id', 'job-id', 'upload-id', 'relative-path', 'file', 'approve-topics']);
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i].startsWith('--') ? rest[i].slice(2) : '';
    if (name === 'confirm') { if (flags.confirm) throw new Error('确认选项重复'); flags.confirm = true; continue; }
    if (!permitted.has(name) || flags[name] !== undefined || !rest[i + 1] || rest[i + 1].startsWith('--')) throw new Error(`命令选项无效：${rest[i]}`);
    flags[name] = rest[++i];
  }
  const publicationWrites = new Set(['recover-records']);
  const allowed = new Set(['context', 'status', 'accounts', 'product-cards', 'workspace', 'save-workspace', 'records', 'job', 'register-source', 'upload-start', 'upload-file', 'upload-complete', 'scan', 'validate', 'preview', 'confirm', 'publication-status', ...publicationWrites]);
  if (!allowed.has(command)) throw new Error('不支持此发布命令，请运行 --help');
  if (flags.confirm && command !== 'confirm' && !publicationWrites.has(command)) throw new Error('--confirm 仅用于确认已审预览或原任务操作');
  if (command === 'confirm' && !flags.confirm) throw new Error('建档须显式添加 --confirm，并沿用已核对的 previewId');
  if (publicationWrites.has(command) && !flags.confirm) throw new Error('原任务操作须显式添加 --confirm');
  let input = {};
  if (flags.input) {
    const info = await fs.stat(flags.input);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error('业务参数须为 2 MB 以内的 JSON 文件');
    input = JSON.parse(await fs.readFile(flags.input, 'utf8'));
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('业务参数须为 JSON 对象');
  }
  for (const [flag, key, forCommand] of [['approve-topics', 'approvalFingerprint', 'confirm'], ['preview-id', 'previewId', 'confirm'], ['job-id', 'jobId', 'job'], ['upload-id', 'uploadId', 'upload-file'], ['relative-path', 'relativePath', 'upload-file']]) {
    if (!flags[flag]) continue;
    if (command !== forCommand || input[key] !== undefined) throw new Error(`选项 --${flag} 不适用或重复`);
    input[key] = flags[flag];
  }
  if (flags.file) {
    if (command !== 'upload-file' || input.base64 !== undefined || !/\.(png|jpe?g|webp|gif|mp4|mov|avi|mkv)$/i.test(flags.file)) throw new Error('--file 仅用于上传图片或视频');
    const info = await fs.stat(flags.file);
    if (!info.isFile() || !info.size || info.size > 20 * 1024 * 1024) throw new Error('单个素材须为 1 字节至 20 MB');
    input.base64 = (await fs.readFile(flags.file)).toString('base64');
  }
  const bridgeTarget = options.bridge ?? options.socketPath ?? await bridgeFilePathForChannel(flags.channel, flags['app-data']);
  let result;
  try {
    result = await sendPublishingRequest(bridgeTarget, {
      command,
      ...(flags.project ? { projectId: flags.project } : {}),
      input,
      ...(flags.confirm ? { confirmed: true } : {}),
    });
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes(error?.code)) {
      throw new Error('工作台发布入口不可用：请先启动业务工作台，再重试当前命令');
    }
    throw error;
  }
  if (!result.ok) throw new Error(result.error || '工作台发布请求失败');
  return { backend: 'workbench', command, result: result.value };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runPublishingCli(process.argv.slice(2)).then(
    value => console.log(value.help ?? JSON.stringify(value, null, 2)),
    error => { console.error(error.message); process.exitCode = 1; },
  );
}
