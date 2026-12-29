#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bridgeFilePathForChannel, inspectBridgeDoctor, sendPublishingRequest } from './workbench-bridge-client.mjs';

const help = `工作台笔记制作命令（复用正在运行的工作台「笔记制作」引擎）
用法：node scripts/workbench-notes.mjs <命令> [选项]

查询：doctor、context、templates、collage-templates、backends、music、common-texts、history
导入：source --file 图片；asset --file 文件 --kind office|video|audio；background --file 图片
批量导入：import-dir --directory 目录 --kind image|office|video|audio [--type ppt|word]
制作：batch --input 分组参数.json --output 成品目录；operation --input 任务参数.json --output 成品目录
一键视频：
  page-video --directory 图片目录 --template 模板 key[,key2] --output 成品目录 [--name 组名] [--hold 2] [--turn 0.7] [--fps 25] [--direction right_to_left|left_to_right] [--width 1920] [--realism 70] [--music none|fixed|random] [--music-id 曲目 id[,id2]] [--volume 35] [--timeout 600]
  video-embed (--file 视频文件 | --directory 视频目录) --template 模板 key[,key2] --output 成品目录 [--width 1920] [--realism 70] [--timeout 600]
双页封面：cover --input 两页来源与文字.json --output 新封面.png
背景提示词：bg-prompt [--input 场景参数.json]（仅返回提示词文本，不调用生图）
任务：job --id 编号；wait --id 编号 [--timeout 300]；cancel --id 编号
导出：export --id 编号 --output 已存在的目标目录
预览：preview --input 参数.json；preview-status --id 编号；preview-file --id 编号 --output 新文件；preview-release --id 编号
模板：template-detect、template-preview --output 新预览.png、template-save、collage-save、common-text-save
配乐入库：music-import --input 音频素材编号.json

通用：--input JSON 业务参数；--project 项目编号；--channel production|candidate|development；--app-data 应用数据目录
默认使用正式工作台「笔记制作」工作区，不读取界面当前选择。共享模板或常用文字保存须加 --confirm。
operation.kind 支持 office、collage、dewatermark、video、page-video。
完整字段复用 packages/core/src/rongjing-workspace.ts 的 RongjingOperationInput / RongjingBatchInput。
资料导图先执行 backends，导入 office 资产后提交 office 任务；教师 PPT 使用 ppt_mac 或 ppt_com 原生后端。
source 图片最大 20 MB，资料、视频与音频最大 512 MB，按文件流式导入；模板 background 复用 20 MB 以内 JSON 图片接口。
预览下载最大 20 MiB，超限时明确失败并保留原任务；不扫描历史输出补数。
wait 超时或任务失败仅报告原任务，不重建；任务创建响应未知时先查 history，不重复提交。
export 返回本次真实文件列表；后续交由 workbench-publish.mjs 导入与预览，不直接发布。
本命令不删除模板、不恢复备份、不清理缓存，也不读取或输出认证信息。
通过 127.0.0.1 本机回环接口支持 macOS / Windows / Linux 桌面工作台。`;

const actions = new Set(['doctor', 'context', 'templates', 'collage-templates', 'backends', 'music', 'common-texts', 'source', 'asset', 'background', 'bg-prompt', 'cover', 'template-save', 'template-detect', 'template-preview', 'collage-save', 'common-text-save', 'batch', 'operation', 'job', 'history', 'export', 'cancel', 'preview', 'preview-status', 'preview-file', 'preview-release', 'music-import', 'import-dir', 'wait', 'page-video', 'video-embed']);
const extensions = { image: ['.png', '.jpg', '.jpeg'], office: ['.ppt', '.pptx', '.doc', '.docx'], video: ['.mp4', '.mov', '.avi', '.mkv', '.m4v', '.webm'], audio: ['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wma'] };

export async function runNotesCli(args, options = {}) {
  if (!args.length || args[0] === '--help') return { help };
  const [action, ...rest] = args;
  if (!actions.has(action)) throw new Error('不支持此制作命令，请运行 --help');
  const flags = {};
  const names = new Set(['input', 'project', 'channel', 'app-data', 'file', 'kind', 'id', 'output', 'directory', 'type', 'timeout', 'variant', 'template', 'name', 'hold', 'turn', 'fps', 'direction', 'width', 'realism', 'music', 'music-id', 'volume']);
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i].startsWith('--') ? rest[i].slice(2) : '';
    if (name === 'confirm') { if (flags.confirm) throw new Error('确认选项重复'); flags.confirm = true; continue; }
    if (!names.has(name) || flags[name] !== undefined || !rest[i + 1] || rest[i + 1].startsWith('--')) throw new Error(`制作命令选项无效：${rest[i]}`);
    flags[name] = rest[++i];
  }
  const save = ['template-save', 'collage-save', 'common-text-save'].includes(action);
  if (save !== Boolean(flags.confirm)) throw new Error(save ? '保存共享设置须显式 --confirm' : '--confirm 仅用于共享模板或文字保存');
  const specific = {
    file: ['source', 'asset', 'background', 'video-embed'],
    kind: ['asset', 'import-dir'],
    id: ['job', 'wait', 'cancel', 'export', 'preview-status', 'preview-file', 'preview-release'],
    output: ['batch', 'operation', 'export', 'preview-file', 'cover', 'template-preview', 'page-video', 'video-embed'],
    directory: ['import-dir', 'page-video', 'video-embed'],
    type: ['import-dir'],
    timeout: ['wait', 'page-video', 'video-embed'],
    variant: ['preview-file'],
    template: ['page-video', 'video-embed'],
    name: ['page-video'],
    hold: ['page-video'],
    turn: ['page-video'],
    fps: ['page-video'],
    direction: ['page-video'],
    width: ['page-video', 'video-embed'],
    realism: ['page-video', 'video-embed'],
    music: ['page-video'],
    'music-id': ['page-video'],
    volume: ['page-video'],
  };
  for (const [key, permitted] of Object.entries(specific)) if (flags[key] !== undefined && !permitted.includes(action)) throw new Error(`选项 --${key} 不适用于此命令`);
  let input = {};
  if (flags.input) {
    if (action === 'import-dir') throw new Error('文件夹导入不接受 --input');
    const stat = await fs.stat(flags.input);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('参数文件须为 2 MB 以内的 JSON 对象');
    input = JSON.parse(await fs.readFile(flags.input, 'utf8'));
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('制作参数须为 JSON 对象');
  }
  if (action === 'operation' && input.kind === 'ai-background') {
    throw new Error('operation.kind 为 ai-background 的功能已下线，请改用本地导入实拍背景模板');
  }
  const assign = (key, value) => { if (input[key] !== undefined) throw new Error(`制作参数重复：${key}`); input[key] = value; };
  if (flags.file) assign('file', path.resolve(flags.file));
  if (flags.kind) assign('kind', flags.kind);
  if (flags.id) assign(action.startsWith('preview-') ? 'previewId' : 'jobId', flags.id);
  if (flags.variant) assign('variant', flags.variant);
  if (flags.output && action === 'export') assign('directory', path.resolve(flags.output));
  if (flags.output && ['batch', 'operation'].includes(action)) assign('outputDirectory', path.resolve(flags.output));
  const bridgeTarget = options.bridge ?? options.socketPath ?? await bridgeFilePathForChannel(flags.channel, flags['app-data']);
  if (action === 'doctor') {
    const report = await inspectBridgeDoctor(bridgeTarget, 'notes:context');
    if (!report.ok) throw new Error(report.error || '工作台制作入口诊断未通过');
    return { backend: 'workbench', command: action, result: report };
  }
  const send = async (command, value) => {
    let response;
    try {
      response = await sendPublishingRequest(bridgeTarget, {
        command: `notes:${command}`,
        ...(flags.project ? { projectId: flags.project } : {}),
        input: value,
        ...(flags.confirm ? { confirmed: true } : {}),
      });
    } catch (error) {
      if (['ENOENT', 'ECONNREFUSED'].includes(error?.code)) {
        throw new Error('工作台制作入口不可用：请先启动业务工作台，再重试当前命令');
      }
      throw error;
    }
    if (!response.ok) throw new Error(response.error || '工作台制作失败，请查询原任务状态后再操作');
    return response.value;
  };
  const importFilesFromDir = async (directory, kind, type) => {
    const allowed = kind === 'office' ? type === 'ppt' ? ['.ppt', '.pptx'] : ['.doc', '.docx'] : extensions[kind];
    const root = await fs.realpath(directory);
    const files = [];
    const failed = [];
    let skipped = 0;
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
    await visit(root);
    if (!files.length || files.length > 500) throw new Error('本批须有 1 至 500 个符合类型的普通文件');
    const imported = [];
    for (const file of files) {
      try { imported.push({ file, ...await send(kind === 'image' ? 'source' : 'asset', { file, ...(kind === 'image' ? {} : { kind }) }) }); }
      catch (error) { failed.push({ file, error: error.message }); break; }
    }
    return { imported, failed, notAttempted: files.length - imported.length - failed.length, skipped, status: failed.length ? 'partial' : 'completed' };
  };
  const waitJob = async (jobId, seconds) => {
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new Error('等待秒数须为 1 至 3600');
    const deadline = Date.now() + seconds * 1000;
    let lastCompleted = -1;
    while (true) {
      const job = await send('job', { jobId });
      if (typeof job.completed === 'number' && job.completed !== lastCompleted) {
        lastCompleted = job.completed;
        if (typeof job.total === 'number' && !options.quiet) process.stderr.write(`[${action}] 进度 ${job.completed}/${job.total} (${job.status})\n`);
      }
      if (job.status !== 'running') return job;
      if (Date.now() >= deadline) return { ...job, timedOut: true };
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, deadline - Date.now())));
    }
  };
  if (action === 'import-dir') {
    if (!flags.directory || !extensions[input.kind]) throw new Error('文件夹导入须指定 --directory 和有效 --kind');
    if (input.kind === 'office' && !['ppt', 'word'].includes(flags.type)) throw new Error('资料目录导入须指定 --type ppt 或 word');
    if (flags.type && input.kind !== 'office') throw new Error('--type 仅用于资料目录');
    return { backend: 'workbench', command: action, result: await importFilesFromDir(flags.directory, input.kind, flags.type) };
  }
  if (action === 'page-video' || action === 'video-embed') {
    if (!flags.template || !flags.output) throw new Error(`${action} 须指定 --template 和 --output`);
    const templateKeys = flags.template.split(',').map(v => v.trim()).filter(Boolean);
    if (!templateKeys.length) throw new Error('模板标识不能为空');
    const outputDir = path.resolve(flags.output);
    if (!(await fs.stat(outputDir).catch(() => null))?.isDirectory()) throw new Error('输出目录不存在，请先创建目标目录');
    const maxWidth = flags.width !== undefined ? Number(flags.width) : 1920;
    if (![0, 1920, 2560, 3840].includes(maxWidth)) throw new Error('--width 须为 0、1920、2560 或 3840');
    const realismStrength = flags.realism !== undefined ? Number(flags.realism) : 70;
    if (!Number.isInteger(realismStrength) || realismStrength < 0 || realismStrength > 100) throw new Error('--realism 须为 0 至 100 的整数');
    const realismEnabled = realismStrength > 0;
    const timeout = Number(flags.timeout ?? 600);
    let opInput;
    if (action === 'page-video') {
      if (!flags.directory) throw new Error('page-video 须指定 --directory 图片目录');
      const holdSeconds = flags.hold !== undefined ? Number(flags.hold) : 2;
      const turnSeconds = flags.turn !== undefined ? Number(flags.turn) : 0.7;
      const fps = flags.fps !== undefined ? Number(flags.fps) : 25;
      const direction = flags.direction ?? 'right_to_left';
      const musicMode = flags.music ?? 'none';
      const musicVolume = flags.volume !== undefined ? Number(flags.volume) : 35;
      let musicIds = flags['music-id'] ? flags['music-id'].split(',').map(v => v.trim()).filter(Boolean) : [];
      if (musicMode === 'random' && !musicIds.length) {
        const library = await send('music', {});
        musicIds = (library.tracks ?? library.items ?? []).map(item => item.id).filter(Boolean);
        if (!musicIds.length) throw new Error('工作台音乐库为空，请先导入配乐或改用 --music none');
      }
      const imported = await importFilesFromDir(flags.directory, 'image');
      if (imported.status !== 'completed') throw new Error(`图片导入未完成：${imported.failed[0]?.error || '未知错误'}`);
      const groupName = flags.name || path.basename(path.resolve(flags.directory));
      opInput = {
        kind: 'page-video',
        groups: [{ id: 'cli-group-1', name: groupName, sources: imported.imported.map(item => ({ sourceId: item.sourceId })), templateKeys }],
        holdSeconds, turnSeconds, fps, direction, maxWidth, realismEnabled, realismStrength, musicMode, musicIds, musicVolume,
        outputDirectory: outputDir,
      };
    } else {
      if (Boolean(flags.file) === Boolean(flags.directory)) throw new Error('video-embed 须在 --file 和 --directory 中二选一');
      let assetIds;
      if (flags.file) {
        const item = await send('asset', { file: path.resolve(flags.file), kind: 'video' });
        assetIds = [item.assetId];
      } else {
        const imported = await importFilesFromDir(flags.directory, 'video');
        if (imported.status !== 'completed') throw new Error(`视频导入未完成：${imported.failed[0]?.error || '未知错误'}`);
        assetIds = imported.imported.map(item => item.assetId);
      }
      opInput = { kind: 'video', assetIds, templateKeys, maxWidth, realismEnabled, realismStrength, outputDirectory: outputDir };
    }
    const created = await send('operation', opInput);
    const jobId = created.id ?? created.jobId;
    if (!jobId) throw new Error('工作台未返回视频任务编号');
    const finished = await waitJob(jobId, timeout);
    if (finished.status !== 'completed') return { backend: 'workbench', command: action, result: { jobId, ...finished } };
    const exported = await send('export', { jobId, directory: outputDir });
    return { backend: 'workbench', command: action, result: { jobId, status: finished.status, completed: finished.completed, total: finished.total, exported, results: finished.results } };
  }
  if (action === 'wait') {
    const seconds = Number(flags.timeout ?? 300);
    return { backend: 'workbench', command: action, result: await waitJob(input.jobId, seconds) };
  }
  if (['preview-file', 'cover', 'template-preview'].includes(action)) {
    if (!flags.output) throw new Error('预览下载须指定 --output 新文件路径');
    try { await fs.lstat(path.resolve(flags.output)); throw new Error('EEXIST：输出已存在，请使用新文件名'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const result = await send(action, input);
  if (['preview-file', 'cover', 'template-preview'].includes(action)) {
    if (typeof result.base64 !== 'string' || !/^(image\/(png|jpeg)|video\/mp4)(;|$)/.test(result.contentType)) throw new Error('工作台未返回可保存的预览');
    const bytes = Buffer.from(result.base64, 'base64');
    const target = path.resolve(flags.output);
    await fs.writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
    return {
      backend: 'workbench',
      command: action,
      result: {
        path: target,
        bytes: bytes.length,
        contentType: result.contentType,
        ...(action === 'cover' ? { sourceId: result.sourceId, width: result.width, height: result.height, template: result.template } : {}),
        ...(action === 'template-preview' ? { previewId: result.previewId } : {}),
      },
    };
  }
  return { backend: 'workbench', command: action, result };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runNotesCli(process.argv.slice(2)).then(
    value => {
      console.log(value.help ?? JSON.stringify(value, null, 2));
      if (value.result?.status === 'failed' || value.result?.status === 'cancelled' || value.result?.status === 'partial' || value.result?.timedOut) {
        process.exitCode = 1;
      }
    },
    error => { console.error(error.message); process.exitCode = 1; },
  );
}
