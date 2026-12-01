#!/usr/bin/env node
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const help = `工作台笔记上传命令（复用正在运行的工作台授权，不连接独立发布服务）
用法：node scripts/workbench-publish.mjs <命令> [选项]

只读：context、status、accounts、product-cards、workspace、records、job、publication-status
本地素材：register-source、upload-start、upload-file、upload-complete、scan
排期与建档：save-workspace、validate、preview、confirm
原任务：retry-preparation、approve-publication、start-publication（均须 --confirm）
补发核对：recover-records --input <含 recordIds 数组的 JSON 文件> --confirm
按所选小红书原排期查蚁小二。已发布的回写飞书，发布中的继续跟踪，确认未发的按原账号补发。

通用选项：--input <JSON文件>  --project <项目编号>  --channel production|candidate|development
默认使用正式工作台的「发布管理」工作区，无需在界面选择项目。
upload-file：--upload-id <编号> --relative-path <相对路径> --file <图片或视频>
job：--job-id <编号>
confirm：--preview-id <已审预览编号> --confirm [--approve-topics <该预览返回的 approvalFingerprint>]
retry-preparation / approve-publication：--input <包含 revision、taskId、digest 的 JSON 文件> --confirm
start-publication：--input <包含 revision、taskIds 的 JSON 文件> --confirm
原任务命令固定使用「发布管理」工作区；启动时核对完整待执行队列、内容授权和未来排期。
原任务排期：publication-status 核对内容与时间 → approve-publication --confirm 保存批准 → start-publication --confirm 启动排期。
批准排期无需提前打开浏览器或上传素材；到点才串行打开对应环境，准备并发布一篇，回执落盘后关闭本次窗口。
retry-preparation 用于显式恢复准备失败的原任务，会执行准备操作；确认排期直接使用 approve-publication。
同店铺同主题跨账号须核对 preview.approvals 后，显式传入该预览的 approvalFingerprint；不跳过其他排期约束。

推荐引用原目录：context → register-source（input 为 {"relativePath":"<原笔记目录绝对路径>"}）→ scan → validate → preview，不复制素材。
项目内目录仍可传相对路径；外部素材也可沿用 upload-start/逐文件上传/upload-complete → scan → validate → preview。
建档全部成功后，工作台自动删除 upload 会话复制进「发布管理」的对应笔记副本（任务回执 uploadCopyCleanup）；引用的原目录从不自动删除。
确认成品、文案、账号和时间并完成审查后，才执行 confirm；通过 job 和 records 核验结果。
确认结果未知时，原批准仍有效才可使用原 previewId 显式再次 confirm --confirm。
已有任务时返回原 jobId；首次请求未到达时可能首次启动建档。不要创建新预览。
取得编号不代表已执行；任务无进度、工作台已重启或预览过期时停止核对飞书记录。
输入文件只包含该命令的业务参数。例如 records：{"platform":"xiaohongshu","limit":20}。
product-cards：{"accountName":"小红书发布账号昵称"}，可选 keyword 或 cursor。传入该页返回的 productId 可预览商品卡。
preview 可在小红书图文 records 的单条记录加入 productCard。用 {"skuId":"已核对的规格ID"} 精确匹配，或用 {"keyword":"商品名"} 搜索；用户明确要求挂对应商品时，{} 使用笔记主题。无挂卡要求时省略。
预览中的 productCard.name 和账号一起展示给本人。整批确认后使用原 previewId 和返回的 approvalFingerprint（--approve-topics）；确认会自动写入飞书挂车规格ID。
start-publication 返回成功表示排期已启动，发布结果以原任务回执为准。
当前本机连接支持 macOS/Linux。工作台未运行或版本缺少此入口时会明确失败。`;

export async function socketPathForChannel(channel = 'production') {
  if (!process.getuid || process.platform === 'win32') throw new Error('发布命令暂只支持 macOS 和 Linux 本机工作台');
  if (!['production', 'candidate', 'development'].includes(channel)) throw new Error('工作台通道无效');
  return path.join(await fs.realpath('/tmp'), `workbench-publish-${process.getuid()}`, `${channel}.sock`);
}
export async function sendPublishingRequest(socketPath, request) {
  const directory = await fs.lstat(path.dirname(socketPath));
  const socketInfo = await fs.lstat(socketPath);
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid() || (directory.mode & 0o077) || await fs.realpath(path.dirname(socketPath)) !== path.dirname(socketPath) || !socketInfo.isSocket() || socketInfo.uid !== process.getuid() || (socketInfo.mode & 0o077)) throw new Error('工作台发布连接权限无效');
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath); const chunks = []; let bytes = 0;
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('工作台发布请求超时，结果可能未返回，请核对原任务后再操作')); }, 310_000);
    socket.on('connect', () => socket.end(JSON.stringify(request)));
    socket.on('error', reject);
    socket.on('data', chunk => { bytes += chunk.length; if (bytes > 32 * 1024 * 1024) { reject(new Error('工作台返回过大，请缩小查询范围')); socket.destroy(); } else chunks.push(chunk); });
    socket.on('end', () => {
      try {
        const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (result.backend !== 'workbench' || result.protocolVersion !== 1 || typeof result.ok !== 'boolean') throw new Error('工作台发布连接返回了无效协议');
        resolve(result);
      } catch (error) { reject(error); }
    });
    socket.on('close', () => { clearTimeout(timer); if (!socket.readableEnded) reject(new Error('工作台连接中断，请核对原任务状态，勿重复建档')); });
  });
}
export async function runPublishingCli(args, options = {}) {
  if (!args.length || args[0] === '--help') return { help };
  const [command, ...rest] = args;
  const flags = {}; const permitted = new Set(['input', 'project', 'channel', 'preview-id', 'job-id', 'upload-id', 'relative-path', 'file', 'approve-topics']);
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i].startsWith('--') ? rest[i].slice(2) : '';
    if (name === 'confirm') { if (flags.confirm) throw new Error('确认选项重复'); flags.confirm = true; continue; }
    if (!permitted.has(name) || flags[name] !== undefined || !rest[i + 1] || rest[i + 1].startsWith('--')) throw new Error(`命令选项无效：${rest[i]}`);
    flags[name] = rest[++i];
  }
  const publicationWrites = new Set(['retry-preparation', 'approve-publication', 'start-publication', 'recover-records']);
  const allowed = new Set(['context', 'status', 'accounts', 'product-cards', 'workspace', 'save-workspace', 'records', 'job', 'register-source', 'upload-start', 'upload-file', 'upload-complete', 'scan', 'validate', 'preview', 'confirm', 'publication-status', ...publicationWrites]);
  if (!allowed.has(command)) throw new Error('不支持此发布命令，请运行 --help');
  if (flags.confirm && command !== 'confirm' && !publicationWrites.has(command)) throw new Error('--confirm 只用于确认已审预览或原任务操作');
  if (command === 'confirm' && !flags.confirm) throw new Error('建档须显式添加 --confirm，并沿用已审核的 previewId');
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
  let result;
  try { result = await sendPublishingRequest(options.socketPath ?? await socketPathForChannel(flags.channel), { command, ...(flags.project ? { projectId: flags.project } : {}), input, ...(flags.confirm ? { confirmed: true } : {}) }); }
  catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw new Error('工作台发布入口不可用：请打开含此连接功能的工作台版本；不回退到其他发布服务');
    throw error;
  }
  if (!result.ok) throw new Error(result.error || '工作台发布请求失败');
  return { backend: 'workbench', command, result: result.value };
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runPublishingCli(process.argv.slice(2)).then(value => console.log(value.help ?? JSON.stringify(value, null, 2)), error => { console.error(error.message); process.exitCode = 1; });
}
