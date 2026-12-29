#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  bridgeFilePathForChannel,
  defaultAppDataCandidates,
  inspectBridgeDoctor,
  readBridgeDescriptor,
  sendPublishingRequest,
  socketPathForChannel,
} from './workbench-bridge-client.mjs';

export {
  bridgeFilePathForChannel,
  defaultAppDataCandidates,
  readBridgeDescriptor,
  sendPublishingRequest,
  socketPathForChannel,
};

const help = `工作台笔记上传命令（复用正在运行的工作台本机授权，不连接独立发布服务）
用法：node scripts/workbench-publish.mjs <命令> [选项]

只读：doctor、context、status、accounts、product-cards、workspace、records、job、publication-status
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
  const allowed = new Set(['doctor', 'context', 'status', 'accounts', 'product-cards', 'workspace', 'save-workspace', 'records', 'job', 'register-source', 'upload-start', 'upload-file', 'upload-complete', 'scan', 'validate', 'preview', 'confirm', 'publication-status', ...publicationWrites]);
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
  if (command === 'doctor') {
    const report = await inspectBridgeDoctor(bridgeTarget, 'context');
    if (!report.ok) throw new Error(report.error || '工作台发布入口诊断未通过');
    return { backend: 'workbench', command, result: report };
  }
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
