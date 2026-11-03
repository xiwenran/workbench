import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isBuiltin } from 'node:module';
import { build } from 'esbuild';

export const sourceFiles = ['feishu.js','publisher.js','scheduler.js','import-preparation.js','scheduler-allocator.js','schedule-constraints.json','publish-attempts.js','publish-guard.js','async-utils.js','account-mapping.js','platform-reservations.js','copywriting-validation.js'];
const hash = value => createHash('sha256').update(value).digest('hex');
export function patchZhifaTaskPagination(code) {
  const before = `      const tasks = [];
      for (let page = 1; page <= 100; page++) {
        const result = await getPublishRecordsApi(yixiaoerConfig, { page, size: 50 });
        if (!Array.isArray(result.data)) throw new Error("\\u8681\\u5C0F\\u4E8C\\u4EFB\\u52A1\\u5206\\u9875\\u8FD4\\u56DE\\u683C\\u5F0F\\u65E0\\u6548");
        tasks.push(...result.data);
        if (result.data.length < 50) return tasks;
      }
      throw new Error("\\u8681\\u5C0F\\u4E8C\\u4EFB\\u52A1\\u5206\\u9875\\u672A\\u80FD\\u5B8C\\u6574\\u8BFB\\u53D6\\uFF0C\\u7981\\u6B62\\u8BA4\\u5B9A\\u67E5\\u65E0\\u4EFB\\u52A1");`;
  const after = `      const tasks = [];
      const seenIds = new Set();
      let expectedTotal = null;
      for (let page = 1; ; page++) {
        const result = await getPublishRecordsApi(yixiaoerConfig, { page, size: 200 });
        if (!Array.isArray(result.data)) throw new Error("蚁小二任务分页返回格式无效");
        if (result.totalSize !== null && result.totalSize !== undefined) {
          const total = Number(result.totalSize);
          if (!Number.isSafeInteger(total) || total < 0 || expectedTotal !== null && total !== expectedTotal) throw new Error("蚁小二任务总数无效或查询期间发生变化，本轮不提交");
          expectedTotal = total;
        }
        for (const item of result.data) {
          const id = String(item.id || item.taskSetId || "");
          if (!id || seenIds.has(id)) throw new Error("蚁小二任务分页重复或编号缺失，未能完整读取，本轮不提交");
          seenIds.add(id);
        }
        tasks.push(...result.data);
        if (expectedTotal !== null && tasks.length > expectedTotal) throw new Error("蚁小二任务数量超过返回总数，本轮不提交");
        if (result.data.length < 200) {
          if (expectedTotal !== null && tasks.length !== expectedTotal) throw new Error("蚁小二任务分页提前结束，未能完整读取，本轮不提交");
          return tasks;
        }
        if (expectedTotal !== null && tasks.length === expectedTotal) return tasks;
      }`;
  if (code.split(before).length !== 2) throw new Error('知发任务分页修复的冻结输入不匹配');
  const marker = '    async function getPublishRecordsApi(config, params = {}) {';
  const start = code.indexOf(marker);
  const end = code.indexOf('    async function getUploadUrlApi', start);
  const metadata = code.slice(start, end);
  if (start < 0 || end < 0 || !metadata.includes('totalSize: result?.totalSize || 0')) throw new Error('知发任务总数字段的冻结输入不匹配');
  code = code.slice(0, start) + metadata.replace('totalSize: result?.totalSize || 0', 'totalSize: result?.totalSize ?? null') + code.slice(end);
  return code.replace(before, after);
}
export async function prepareZhifaIntegration(sourceRoot, outputRoot) {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const sources = {};
  for (const name of sourceFiles) sources[name] = hash(await fs.readFile(path.join(sourceRoot, 'src', name)));
  const commit = execFileSync('git', ['rev-parse','HEAD'], { cwd: sourceRoot, encoding: 'utf8' }).trim();
  const result = await build({ entryPoints: [path.join(projectRoot, 'scripts/zhifa-integration-entry.cjs')], bundle: true, platform: 'node', target: 'node22', format: 'cjs', write: false, metafile: true, plugins: [{ name: 'isolated-zhifa', setup(builder) {
    builder.onResolve({ filter: /^zhifa-source\// }, args => ({ path: path.join(sourceRoot, 'src', args.path.slice('zhifa-source/'.length)) }));
    builder.onResolve({ filter: /^\.\/config-store\.js$/ }, () => ({ path: path.join(projectRoot, 'scripts/zhifa-integration-config.cjs') }));
    builder.onResolve({ filter: /^\.\/ai-writer\.js$/ }, () => ({ path: path.join(projectRoot, 'scripts/zhifa-integration-writing.cjs') }));
    builder.onResolve({ filter: /^axios$/ }, () => ({ path: path.join(sourceRoot, 'node_modules/axios/dist/node/axios.cjs') }));
    builder.onLoad({ filter: /scheduler-allocator\.js$/ }, async args => ({ contents: (await fs.readFile(args.path, 'utf8')).replace("JSON.parse(fs.readFileSync(path.join(__dirname, 'schedule-constraints.json'), 'utf8'))", "require('./schedule-constraints.json')"), loader: 'js' }));
  }}] });
  const forbidden = /(?:^|\/)(?:server\.js|config-store\.js|bitbrowser[^/]*|playwright[^/]*|artifact-lookup\.js)$/;
  for (const name of Object.keys(result.metafile.inputs)) if (forbidden.test(name)) throw new Error('知发资源包含未授权入口: ' + name);
  const dependencies = {};
  for (const name of Object.keys(result.metafile.inputs)) {
    if (!name.includes('node_modules/')) continue;
    const relative = name.slice(name.lastIndexOf('node_modules/') + 13);
    dependencies[relative] = hash(await fs.readFile(path.resolve(projectRoot, name)));
  }
  const externalImports = [...new Set(Object.values(result.metafile.outputs).flatMap(output => output.imports.filter(item => item.external).map(item => item.path)))].sort();
  if (externalImports.some(name => !isBuiltin(name))) throw new Error('运行资源包含未打包第三方依赖');
  const adapterSources = {};
  for (const name of ['prepare-zhifa-integration.mjs','zhifa-integration-entry.cjs','zhifa-integration-config.cjs','zhifa-integration-writing.cjs']) adapterSources[name] = hash(await fs.readFile(path.join(projectRoot, 'scripts', name)));
  const dependencyVersions = {};
  for (const relative of Object.keys(dependencies)) {
    const components = relative.split('/'); const name = relative.startsWith('@') ? components.slice(0, 2).join('/') : components[0];
    if (dependencyVersions[name]) continue;
    const pkg = JSON.parse(await fs.readFile(path.join(sourceRoot, 'node_modules', name, 'package.json'), 'utf8'));
    dependencyVersions[name] = pkg.version;
  }
  // 所有模块初始化都位于工厂内部，每项目独享provider登录与账本状态。
  let code = patchZhifaTaskPagination(result.outputFiles[0].text);
  code = code.replaceAll(sourceRoot.replaceAll('\\','/'), 'zhifa-frozen-source').replaceAll(projectRoot.replaceAll('\\','/'), 'tuyan-integration');
  const output = `import { createRequire } from 'node:module';\nfunction createModule() {\nconst require = createRequire(import.meta.url); const module = { exports: {} }; const exports = module.exports;\n${code}\nreturn module.exports;\n}\nexport function createZhifaRuntime(options) { return createModule().createRuntime(options); }\nexport function createZhifaPureHelpers() { return createModule().createPureHelpers(); }\nconst pureHelpers = createZhifaPureHelpers();\nexport const orderAttachmentsForDownload = pureHelpers.orderAttachmentsForDownload;\nexport const validateImportSchedule = pureHelpers.validateImportSchedule;\nexport const constraints = pureHelpers.constraints;\n`;
  await fs.mkdir(outputRoot, { recursive: true });
  await fs.writeFile(path.join(outputRoot, 'integration-runtime.mjs'), output);
  const manifest = { schemaVersion: 1, sourceCommit: commit, sources, adapterSources, dependencies, dependencyVersions, externalImports, bundleSha256: hash(output), exclusions: ['server','config-store','bitbrowser','playwright','private-settings','account-data'] };
  await fs.writeFile(path.join(outputRoot, 'integration-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv[2] || !process.argv[3]) throw new Error('用法: node scripts/prepare-zhifa-integration.mjs <source-root> <output-root>');
  const result = await prepareZhifaIntegration(path.resolve(process.argv[2]), path.resolve(process.argv[3]));
  process.stdout.write(JSON.stringify({ sourceCommit: result.sourceCommit, bundleSha256: result.bundleSha256 }) + '\n');
}
