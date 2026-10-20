#!/usr/bin/env node
import { register } from 'tsx/esm/api';
register();
const { collect, saveObservation } = await import('../packages/core/src/social-research/research.ts');
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log('用法：node scripts/social-research.mjs collect <公开链接或分享文字> --output <证据目录>\n仅只读采集；保存原始响应与结构化记录。不启用监控、登录或模型。');
} else {
  try {
    if (args.length !== 4 || args[0] !== 'collect' || args[2] !== '--output' || !args[3])
      throw new Error('参数无效，请使用 --help 查看用法');
    const observation = await collect(args[1]);
    const directory = await saveObservation(args[3], observation);
    console.log(JSON.stringify({ status: observation.status, kind: observation.kind, runId: observation.runId,
      observedAt: observation.observedAt, directory, warnings: observation.warnings }));
  } catch (error) {
    console.error(JSON.stringify({ status: 'failed', error: error instanceof Error ? error.message : '采集失败' }));
    process.exitCode = 1;
  }
}
