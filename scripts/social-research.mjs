#!/usr/bin/env node
import { register } from 'tsx/esm/api';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
register();
const { collect, saveObservation } = await import('../packages/core/src/social-research/research.ts');
const { douyinObservation, collectDouyinComments } = await import('../packages/core/src/social-research/douyin.ts');
const { readPublic } = await import('../packages/core/src/social-research/http.ts');
const args = process.argv.slice(2);
if (args[0] === 'compare-native') {
  try {
    if (args.length !== 3) throw new Error('用法：compare-native <前次observation.json> <本次observation.json>');
    const { compareNativeSamples } = await import('../packages/core/src/social-research/native-compare.ts');
    const [before, after] = await Promise.all(args.slice(1).map(async file => JSON.parse(await readFile(file, 'utf8'))));
    console.log(JSON.stringify(compareNativeSamples(before, after)));
  } catch (error) {
    console.error(JSON.stringify({ status: 'failed', error: error.message }));
    process.exitCode = 1;
  }
} else if (args[0] === 'collect-native') {
  try {
    if (!['xhs', 'douyin'].includes(args[1]) || !args[2] || args[3] !== '--output' || !args[4])
      throw new Error('用法：collect-native <xhs|douyin> <主页URL> --output <目录> [--limit 每屏1至3] [--max-pages 1至3] [--runtime <运行目录>]');
    const extra = args.slice(5);
    if (extra.length % 2 || extra.some((v, i) => i % 2 === 0 && !['--limit', '--runtime', '--max-pages'].includes(v)) ||
      new Set(extra.filter((_, i) => i % 2 === 0)).size !== extra.length / 2) throw new Error('原生采集参数无效');
    const ri = extra.indexOf('--runtime');
    const runtime = ri >= 0 ? extra[ri + 1] : path.join(homedir(), 'Library/Application Support/social-research-android');
    let target = args[2];
    const url = new URL(target);
    if (args[1] === 'xhs' && ['xhslink.cn', 'xhslink.com'].includes(url.hostname)) target = (await readPublic(target)).url;
    const { stdout } = await promisify(execFile)(path.join(runtime, 'python/bin/python'), [
      fileURLToPath(new URL('../tools/social-research-android/collect_profile.py', import.meta.url)),
      args[1], target, '--output', args[4], ...extra
    ], { timeout: 600_000, maxBuffer: 2 * 1024 * 1024 });
    const report = JSON.parse(stdout);
    if (args[1] === 'douyin' && report.directory) {
      const file = path.join(report.directory, 'observation.json');
      const record = JSON.parse(await readFile(file, 'utf8'));
      for (const item of record.data.items) {
        const links = item.shareText?.match(/https:\/\/[^\s]+/g) || [];
        if (links.length !== 1) continue;
        try {
          const input = new URL(links[0]);
          if (!['v.douyin.com', 'www.douyin.com', 'www.iesdouyin.com'].includes(input.hostname)) continue;
          const resolved = new URL((await readPublic(input.href)).url);
          const id = resolved.pathname.match(/^\/(?:share\/)?(?:note|video)\/(\d+)\/?$/)?.[1];
          if (!['www.douyin.com', 'www.iesdouyin.com'].includes(resolved.hostname) || !id) {
            item.linkStatus = 'no_work_id'; continue;
          }
          item.id = id;
          item.url = resolved.origin + resolved.pathname;
          item.identity = 'official_copy_link';
          item.linkStatus = 'resolved';
        } catch {
          item.linkStatus = 'resolution_failed';
        }
      }
      record.data.uniqueIdentifiedWorks = new Set(record.data.items.map(item => item.id).filter(Boolean)).size;
      record.data.unidentifiedItems = record.data.items.filter(item => !item.id).length;
      await writeFile(file, JSON.stringify(record, null, 2));
      report.uniqueIdentifiedWorks = record.data.uniqueIdentifiedWorks;
    }
    console.log(JSON.stringify(report));
  } catch (error) {
    let report;
    try { report = JSON.parse(error.stdout); } catch {}
    if (report && ['blocked', 'failed'].includes(report.status)) {
      console.log(JSON.stringify(report)); process.exitCode = 2;
    } else {
      console.error(JSON.stringify({ status: 'failed', error: error.code === 'ENOENT' ?
        '独立安卓运行环境未安装，请先配置运行目录' : '原生采集未完成，请检查参数、设备状态及运行目录' }));
      process.exitCode = 1;
    }
  }
} else if (args.length === 1 && args[0] === '--help') {
  console.log('用法：node scripts/social-research.mjs collect <公开链接或分享文字> --output <证据目录>\n抖音评论：collect-douyin-comments <作品链接或编号> --output <证据目录>\n匿名抖音：collect-douyin <主页链接> --output <证据目录> [--browser <Chrome可执行文件>] [--max-pages <1或2>]\n浏览器模式需要本机 Python Playwright；不自动安装。只读采集，不启用监控、登录或模型。');
  console.log('原生主页：collect-native <xhs|douyin> <主页URL> --output <目录> [--limit 每屏1至3] [--max-pages 1至3] [--runtime <运行目录>]\n有界读取主页视口与可见评论，设备需先启动。抖音通过官方复制链接补作品编号；小红书不以分享为前置。');
  console.log('原生样本比较：compare-native <前次observation.json> <本次observation.json>\n仅比较已核验作品编号，不启动持续监控。');
} else {
  try {
    const browserMode = args[0] === 'collect-douyin';
    const commentsMode = args[0] === 'collect-douyin-comments';
    if ((!browserMode && (args.length !== 4 || (!commentsMode && args[0] !== 'collect'))) || args[2] !== '--output' || !args[3])
      throw new Error('参数无效，请使用 --help 查看用法');
    let observation;
    if (browserMode) {
      const extras = args.slice(4);
      if (extras.length % 2 || extras.some((v, i) => i % 2 === 0 && !['--browser', '--max-pages'].includes(v)) ||
        new Set(extras.filter((_, i) => i % 2 === 0)).size !== extras.length / 2) throw new Error('浏览器参数无效');
      try {
        const { stdout } = await promisify(execFile)('python3', [fileURLToPath(new URL('./social-research-browser.py', import.meta.url)), args[1], ...extras],
          { timeout: 70_000, maxBuffer: 8 * 1024 * 1024 });
        observation = douyinObservation(JSON.parse(stdout));
      } catch (error) {
        let message = '匿名浏览器采集失败，请检查 Python Playwright 与浏览器依赖；可能超时或受访问限制';
        try { const report = JSON.parse(error.stderr); if (report.status === 'failed') message = report.error; } catch {}
        throw new Error(message);
      }
    } else observation = commentsMode ? await collectDouyinComments(args[1]) : await collect(args[1]);
    const directory = await saveObservation(args[3], observation);
    console.log(JSON.stringify({ status: observation.status, kind: observation.kind, runId: observation.runId,
      observedAt: observation.observedAt, directory, warnings: observation.warnings }));
  } catch (error) {
    console.error(JSON.stringify({ status: 'failed', error: error instanceof Error ? error.message : '采集失败' }));
    process.exitCode = 1;
  }
}
