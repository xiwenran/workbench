#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sendPublishingRequest, socketPathForChannel } from './workbench-publish.mjs';

const help = `工作台笔记制作：复用正在运行的工作台及其融景模块
用法：node scripts/workbench-notes.mjs <命令> [选项]

查询：context、templates、collage-templates、backends、music、common-texts、history
导入：source --file 图片；asset --file 文件 --kind office|video|audio；background --file 图片
批量导入：import-dir --directory 目录 --kind image|office|video|audio [--type ppt|word]
制作：batch --input 分组参数.json --output 成品目录；operation --input 任务参数.json --output 成品目录
双页封面：cover --input 两页来源与文字.json --output 新封面.png
背景提示词：bg-prompt [--input 场景参数.json]（只取文本，不调用生图）
任务：job --id 编号；wait --id 编号 [--timeout 300]；cancel --id 编号
导出：export --id 编号 --output 已存在的目标目录
预览：preview --input 参数.json；preview-status --id 编号；preview-file --id 编号 --output 新文件；preview-release --id 编号
模板：template-detect、template-preview --output 新预览.png、template-save、collage-save、common-text-save
配乐入库：music-import --input 音频素材编号.json

通用：--input JSON业务参数；--project 项目编号；--channel production|candidate|development
默认使用正式工作台融景工作区，不读取界面当前选择。共享模板或文字保存须加 --confirm。
operation.kind 支持 office、collage、dewatermark、video、page-video、ai-background。
完整字段复用 packages/core/src/rongjing-workspace.ts 的 RongjingOperationInput / RongjingBatchInput。
资料导图先 backends，导入 office 资产后提交 office 任务；教师 PPT 使用 ppt_mac/ppt_com 原生后端。
source图片最大20MB，资料/视频/音频最大512MB，按文件流式导入；模板background复用20MB以内JSON图片接口。
预览下载最大20MiB，超限明确失败且保留原任务；不扫描历史输出补数。
wait 超时或任务失败只报告原任务，不重建；任务创建响应未知时先查 history，不能盲目重传。
export 返回本次真实文件列表；交给 workbench-publish.mjs 导入与预览，不直接发布。
本命令不删除模板、不恢复备份、不清理缓存，也不读取或输出认证信息。
支持 macOS/Linux 本机连接；安装版缺少新入口时明确失败，不切换独立应用。`;
const actions = new Set(['context', 'templates', 'collage-templates', 'backends', 'music', 'common-texts', 'source', 'asset', 'background', 'bg-prompt', 'cover', 'template-save', 'template-detect', 'template-preview', 'collage-save', 'common-text-save', 'batch', 'operation', 'job', 'history', 'export', 'cancel', 'preview', 'preview-status', 'preview-file', 'preview-release', 'music-import', 'import-dir', 'wait']);
const extensions = { image: ['.png', '.jpg', '.jpeg'], office: ['.ppt', '.pptx', '.doc', '.docx'], video: ['.mp4', '.mov', '.avi', '.mkv', '.m4v', '.webm'], audio: ['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wma'] };
export async function runNotesCli(args, options = {}) {
  if (!args.length || args[0] === '--help') return { help };
  const [action, ...rest] = args;
  if (!actions.has(action)) throw new Error('不支持此制作命令，请运行 --help');
  const flags = {}, names = new Set(['input', 'project', 'channel', 'file', 'kind', 'id', 'output', 'directory', 'type', 'timeout', 'variant']);
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i].startsWith('--') ? rest[i].slice(2) : '';
    if (name === 'confirm') { if (flags.confirm) throw new Error('确认选项重复'); flags.confirm = true; continue; }
    if (!names.has(name) || flags[name] !== undefined || !rest[i + 1] || rest[i + 1].startsWith('--')) throw new Error(`制作命令选项无效：${rest[i]}`);
    flags[name] = rest[++i];
  }
  const save = ['template-save', 'collage-save', 'common-text-save'].includes(action);
  if (save !== Boolean(flags.confirm)) throw new Error(save ? '保存共享设置须显式 --confirm' : '--confirm 仅用于共享模板或文字保存');
  const specific = { file: ['source', 'asset', 'background'], kind: ['asset', 'import-dir'], id: ['job', 'wait', 'cancel', 'export', 'preview-status', 'preview-file', 'preview-release'], output: ['batch', 'operation', 'export', 'preview-file', 'cover', 'template-preview'], directory: ['import-dir'], type: ['import-dir'], timeout: ['wait'], variant: ['preview-file'] };
  for (const [key, permitted] of Object.entries(specific)) if (flags[key] !== undefined && !permitted.includes(action)) throw new Error(`选项 --${key} 不适用于此命令`);
  let input = {};
  if (flags.input) {
    if (action === 'import-dir') throw new Error('文件夹导入不接受 --input');
    const stat = await fs.stat(flags.input); if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('参数文件须为2MB以内的JSON对象');
    input = JSON.parse(await fs.readFile(flags.input, 'utf8'));
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('制作参数须为JSON对象');
  }
  const assign = (key, value) => { if (input[key] !== undefined) throw new Error(`制作参数重复：${key}`); input[key] = value; };
  if (flags.file) assign('file', path.resolve(flags.file));
  if (flags.kind) assign('kind', flags.kind);
  if (flags.id) assign(action.startsWith('preview-') ? 'previewId' : 'jobId', flags.id);
  if (flags.variant) assign('variant', flags.variant);
  if (flags.output && action === 'export') assign('directory', path.resolve(flags.output));
  if (flags.output && ['batch', 'operation'].includes(action)) assign('outputDirectory', path.resolve(flags.output));
  const socketPath = options.socketPath ?? await socketPathForChannel(flags.channel);
  const send = async (command, value) => {
    let response;
    try { response = await sendPublishingRequest(socketPath, { command: `notes:${command}`, ...(flags.project ? { projectId: flags.project } : {}), input: value, ...(flags.confirm ? { confirmed: true } : {}) }); }
    catch (error) { if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw new Error('工作台制作入口不可用：请打开包含新连接的版本，不切换独立应用'); throw error; }
    if (!response.ok) throw new Error(response.error || '工作台制作失败，请查询原任务状态后再操作');
    return response.value;
  };
  if (action === 'import-dir') {
    if (!flags.directory || !extensions[input.kind]) throw new Error('文件夹导入须指定 --directory 和有效 --kind');
    if (input.kind === 'office' && !['ppt', 'word'].includes(flags.type)) throw new Error('资料目录导入须指定 --type ppt 或 word');
    if (flags.type && input.kind !== 'office') throw new Error('--type 仅用于资料目录');
    const allowed = input.kind === 'office' ? flags.type === 'ppt' ? ['.ppt', '.pptx'] : ['.doc', '.docx'] : extensions[input.kind];
    const root = await fs.realpath(flags.directory), files = [], failed = []; let skipped = 0;
    if (!(await fs.stat(root)).isDirectory()) throw new Error('导入路径不是目录');
    const visit = async dir => {
      for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))) {
        if (entry.name.startsWith('.') || entry.name.startsWith('~$')) { skipped++; continue; }
        const target = path.join(dir, entry.name);
        if (entry.isDirectory()) await visit(target);
        else if (entry.isFile() && allowed.includes(path.extname(entry.name).toLowerCase())) files.push(target);
        else skipped++;
      }
    };
    await visit(root); if (!files.length || files.length > 500) throw new Error('本批须有1至500个符合类型的普通文件');
    const imported = [];
    for (const file of files) {
      try { imported.push({ file, ...await send(input.kind === 'image' ? 'source' : 'asset', { file, ...(input.kind === 'image' ? {} : { kind: input.kind }) }) }); }
      catch (error) { failed.push({ file, error: error.message }); break; }
    }
    return { backend: 'workbench', command: action, result: { imported, failed, notAttempted: files.length - imported.length - failed.length, skipped, status: failed.length ? 'partial' : 'completed' } };
  }
  if (action === 'wait') {
    const seconds = Number(flags.timeout ?? 300); if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new Error('等待秒数须为1至3600');
    const deadline = Date.now() + seconds * 1000;
    while (true) {
      const job = await send('job', input);
      if (job.status !== 'running') return { backend: 'workbench', command: action, result: job };
      if (Date.now() >= deadline) return { backend: 'workbench', command: action, result: { ...job, timedOut: true } };
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, deadline - Date.now())));
    }
  }
  if (['preview-file', 'cover', 'template-preview'].includes(action)) {
    if (!flags.output) throw new Error('预览下载须指定 --output 新文件路径');
    try { await fs.lstat(path.resolve(flags.output)); throw new Error('EEXIST：输出已存在，请使用新文件名'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const result = await send(action, input);
  if (['preview-file', 'cover', 'template-preview'].includes(action)) {
    if (typeof result.base64 !== 'string' || !/^(image\/(png|jpeg)|video\/mp4)(;|$)/.test(result.contentType)) throw new Error('工作台未返回可保存的预览');
    const bytes = Buffer.from(result.base64, 'base64'); const target = path.resolve(flags.output);
    await fs.writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
    return { backend: 'workbench', command: action, result: { path: target, bytes: bytes.length, contentType: result.contentType, ...(action === 'cover' ? { sourceId: result.sourceId, width: result.width, height: result.height, template: result.template } : {}), ...(action === 'template-preview' ? { previewId: result.previewId } : {}) } };
  }
  return { backend: 'workbench', command: action, result };
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runNotesCli(process.argv.slice(2)).then(value => { console.log(value.help ?? JSON.stringify(value, null, 2)); if (value.result?.status === 'failed' || value.result?.status === 'cancelled' || value.result?.status === 'partial' || value.result?.timedOut) process.exitCode = 1; }, error => { console.error(error.message); process.exitCode = 1; });
}
