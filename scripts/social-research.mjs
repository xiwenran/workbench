#!/usr/bin/env node
import { register } from 'tsx/esm/api';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
register();
const { collect, saveObservation } = await import('../packages/core/src/social-research/research.ts');
const { douyinObservation, collectDouyinComments } = await import('../packages/core/src/social-research/douyin.ts');
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log('用法：node scripts/social-research.mjs collect <公开链接或分享文字> --output <证据目录>\n抖音评论：collect-douyin-comments <作品链接或编号> --output <证据目录>\n匿名抖音：collect-douyin <主页链接> --output <证据目录> [--browser <Chrome可执行文件>] [--max-pages <1或2>]\n浏览器模式需要本机 Python Playwright；不自动安装。只读采集，不启用监控、登录或模型。');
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
