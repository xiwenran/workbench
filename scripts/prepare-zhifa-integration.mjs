import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isBuiltin } from 'node:module';
import { build } from 'esbuild';

export const sourceFiles = ['feishu.js','publisher.js','scheduler.js','import-preparation.js','scheduler-allocator.js','schedule-constraints.json','publish-attempts.js','publish-guard.js','async-utils.js','account-mapping.js','platform-reservations.js','copywriting-validation.js'];
const hash = value => createHash('sha256').update(value).digest('hex');
export function patchZhifaRecoverySource(name, source) {
  const replace = (before, after) => {
    if (source.split(before).length !== 2) throw new Error(`发布恢复的冻结输入不匹配：${name}`);
    source = source.replace(before, after);
  };
  if (name === 'publisher.js') {
    source = `const { providerRejection, accountHealth } = require('workbench:publish-recovery');\n` + source;
    replace('  getPublishRecords,', '  getPublishRecords,\n  getAllPublishTasks,\n  resolveTitleForPlatform,');
    replace("if (!accountId || !await validateAccount(accountId)) throw new Error('发布账号未映射或已经失效');", '');
    replace('      const knownTerminal = new Set(', `      const health = accountHealth(accountId, accountId ? await getAccountList() : []);
      if (health.code !== 'ACCOUNT_READY') {
        if (health.confirmed) {
          attempt = context.store.recordPreflightFailure(scope, permitId, await latestSnapshot(), health);
        }
        throw new Error(health.reason);
      }
      const knownTerminal = new Set(`);
    replace("if (!['published', 'failed_confirmed', 'accepted'].includes(saved.state)) context.store.recordUnknown(scope, attempt.attemptId, error.message);", `if (!['published', 'failed_confirmed', 'accepted'].includes(saved.state)) {
            const rejection = providerRejection(error);
            if (saved.state === 'submitting' && rejection) context.store.recordRejected(scope, attempt.attemptId, { rejectionCode: rejection.code, evidence: { ...rejection, source: 'provider-rejection' } });
            else context.store.recordUnknown(scope, attempt.attemptId, error.message);
          }`);
  }
  if (name === 'publish-attempts.js') {
    source = `const { publicationClaimConflict } = require('workbench:publication-policy');\n` + source;
    replace(`      if (Object.values(state.attempts).some(a => !TERMINAL_STATES.has(a.state))) reject('OLD_UNRESOLVED', '先前发布结果尚未明确，已冻结新轮');
      const savedSnapshot = validateSnapshot(snapshot, this.now());
      if (Object.values(state.attempts).some(a => a.state === 'published' && (a.snapshot.accountName !== savedSnapshot.accountName || a.snapshot.accountId !== savedSnapshot.accountId))) reject('SNAPSHOT_CHANGED', '本机已确认发布到其他账号，禁止跨账号新轮');
      for (const other of this.list(true)) {
        if (hash(other.scope) === hash(state.scope) || other.scope.platform !== state.scope.platform) continue;
        if (Object.values(other.attempts).some(a => a.state !== 'failed_confirmed' && a.snapshot?.contentHash === savedSnapshot.contentHash)) reject('OLD_UNRESOLVED', '相同内容已由其他记录占用或发布，禁止重复提交');
      }`, `      const savedSnapshot = validateSnapshot(snapshot, this.now());
      const conflict = publicationClaimConflict({ current: Object.values(state.attempts), snapshot: savedSnapshot,
        newRoundAuthorized: permit.source === 'manual' && !!permit.previousAttemptId && Object.values(state.attempts).every(a => a.state === 'failed_confirmed'),
        others: this.list(true).filter(other => hash(other.scope) !== hash(state.scope) && other.scope.platform === state.scope.platform).flatMap(other => Object.values(other.attempts)) });
      if (conflict) reject(conflict.code, conflict.message);`);
    replace('  beginSubmission(scope, attemptId, freshSnapshot) {', `  recordPreflightFailure(scope, permitId, snapshot, failure) {
    return this._mutate(scope, state => {
      const permit = state.permits[permitId];
      if (!permit || state.currentPermitId !== permitId || permit.attemptId) reject('PERMIT_USED', '发布轮次已变化，保留原事实');
      if (Object.values(state.attempts).some(a => !TERMINAL_STATES.has(a.state))) reject('OLD_UNRESOLVED', '原发布结果待核验');
      if (!['ACCOUNT_MAPPING_MISSING', 'ACCOUNT_NOT_FOUND', 'ACCOUNT_LOGIN_EXPIRED', 'ACCOUNT_FROZEN'].includes(failure.code) || failure.confirmed !== true) reject('INVALID_STATE', '账号失败缺少明确依据');
      if (snapshot.status !== '待发布' || !Number.isFinite(snapshot.publishTimeMs) || snapshot.publishTimeMs <= 0 || snapshot.publishTimeMs > this.now()
        || !snapshot.accountName || !snapshot.contentHash) reject('SNAPSHOT_CHANGED', '账号失败记录的内容或排期已变化');
      const attemptId = crypto.randomUUID();
      const attempt = { attemptId, permitId, state: 'failed_confirmed', snapshot, taskId: null, createdAt: this.now(),
        preflightFailure: { code: failure.code, reason: failure.reason }, events: [{ state: 'failed_confirmed', at: this.now(), reason: failure.reason }], sync: { state: 'pending' } };
      permit.attemptId = attemptId;
      state.attempts[attemptId] = attempt;
      return attempt;
    });
  }
  beginSubmission(scope, attemptId, freshSnapshot) {`);
    replace('  recordRejected(scope, attemptId, { rejectionCode } = {}) {', `  recoverForRetry(scope, attemptId, { expectedAttemptHash, evidence } = {}) {
    return this._mutate(scope, state => {
      const attempt = this._attempt(state, attemptId);
      const intentId = 'recovery:' + attemptId;
      const permitId = hash({ scope: state.scope, source: 'manual', intentId });
      if (state.permits[permitId]) return state.permits[permitId];
      if (state.currentPermitId !== attempt.permitId || hash(attempt) !== expectedAttemptHash) reject('STALE_INTENT', '原发布记录已变化，请重新核验');
      if (attempt.state === 'published' || Object.values(state.attempts).some(a => a.attemptId !== attemptId && !TERMINAL_STATES.has(a.state))) reject('OLD_UNRESOLVED', '存在其他未确认的发布事实');
      if (attempt.state !== 'failed_confirmed') {
        const lookupAbsent = evidence?.source === 'task-lookup-absent' && typeof evidence.taskListHash === 'string' && Number.isFinite(evidence.checkedAt) && this.now() - evidence.checkedAt >= 0 && this.now() - evidence.checkedAt < 60000;
        if (!lookupAbsent && (attempt.taskId || !['unknown', 'submitting'].includes(attempt.state))) reject('INVALID_STATE', '当前尝试不适用无任务恢复');
        if (lookupAbsent && !['unknown', 'submitting', 'accepted'].includes(attempt.state)) reject('INVALID_STATE', '当前尝试不适用无任务恢复');
        const rejected = ['legacy-response', 'provider-rejection'].includes(evidence?.source) && evidence.httpStatus === 403 && evidence.code === 'CLIENT_OFFLINE';
        const confirmed = evidence?.source === 'user-confirmed-unpublished' && typeof evidence.token === 'string' && typeof evidence.taskListHash === 'string' && Number.isFinite(evidence.checkedAt) && this.now() - evidence.checkedAt >= 0 && this.now() - evidence.checkedAt < 60000;
        if (!rejected && !confirmed && !lookupAbsent) reject('INVALID_INTENT', '缺少明确拒收或本次核单确认');
        if ((confirmed || lookupAbsent) && this.now() - attempt.createdAt < 5 * 60 * 1000) reject('INVALID_STATE', '原请求可能仍在执行，请五分钟后再核验');
        this._event(attempt, 'failed_confirmed', { recovery: evidence });
      }
      const permit = this._newPermit(state, permitId, { source: 'manual', intentId, previousAttemptId: attemptId, recovery: evidence, baselineVersion: state.baseline?.version ?? null, baselineAttemptId: state.baseline?.attemptId ?? null });
      if (state.baseline) state.baseline.consumedByPermit = permitId;
      return permit;
    });
  }
  recordRejected(scope, attemptId, { rejectionCode, evidence } = {}) {`);
    replace("return this._event(attempt, 'failed_confirmed', { rejectionCode: String(rejectionCode) });", "return this._event(attempt, 'failed_confirmed', { rejectionCode: String(rejectionCode), ...(evidence ? { rejection: evidence } : {}) });");
  }
  if (name === 'scheduler.js') {
    source = `const { publishFailureNote } = require('workbench:publish-recovery');\n` + source;
    replace(`  filterAutoPublishRecord(record) {
    if (!record) return null;
    const xhsPending = record.xiaohongshuAccount && this.isPlatformPending(record.xiaohongshuStatus);`, `  filterAutoPublishRecord(record) {
    if (!record) return null;
    const xhsPending = record.xiaohongshuAccount && this.isPlatformPending(record.xiaohongshuStatus) && record.xiaohongshuPublishChannel !== '比特浏览器';`);
    replace('      let submitted = 0;', '      let failed = 0;\n      let submitted = 0;');
    replace("else if (saved.state === 'accepted') submitted += 1;", "else if (saved.state === 'accepted') submitted += 1;\n          else if (saved.state === 'failed_confirmed') { failed += 1; this.log('error', publishFailureNote(saved)); }");
    replace('      return { published, failed: 0, submitted, deferred };', '      return { published, failed, submitted, deferred };');
    replace("\n      const target = { accepted: '发布中', published: '已发布', failed_confirmed: '发布失败' }[attempt.state];", "\n      const target = { accepted: '发布中', published: '已发布', failed_confirmed: '发布失败' }[attempt.state];\n      const failureNote = attempt.state === 'failed_confirmed' ? publishFailureNote(attempt) : null;");
    replace('      if (samePayload && snapshot.status === target && this.publishAttempts.getProjection(scope, attemptId).current) {', '      if (samePayload && snapshot.status === target && (!failureNote || latest.note?.includes(failureNote)) && this.publishAttempts.getProjection(scope, attemptId).current) {');
    replace('      if (snapshot.status !== target) await this.feishu.writePublishStatusOnce(scope.recordId, platform, target);', `      if (failureNote) {
        const note = latest.note?.includes(failureNote) ? latest.note : [latest.note, failureNote].filter(Boolean).join('\\n');
        await this.feishu.updateRecord(scope.recordId, { [scope.platform === 'xiaohongshu' ? '小红书发布状态' : '抖音发布状态']: target, '备注': note }, platform, { noRetry: true });
      } else if (snapshot.status !== target) await this.feishu.writePublishStatusOnce(scope.recordId, platform, target);`);
    replace("      if (!readback || readback[`${scope.platform}Status`] !== target) throw new Error('状态回写后未读到目标值，等待下次核验');", "      if (!readback || readback[`${scope.platform}Status`] !== target || failureNote && !readback.note?.includes(failureNote)) throw new Error('状态或失败备注回写后未读到目标值，等待下次核验');");
  }
  return source;
}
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
        if (result.totalSize === null || result.totalSize === undefined) throw new Error("任务总数未提供，无法确认已完整核单");
        if (Number(result.page) !== page || !Number.isSafeInteger(Number(result.size)) || Number(result.size) <= 0 || Number(result.size) > 200 || result.data.length > Number(result.size)) throw new Error("任务分页信息无效，无法确认已完整核单");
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
        if (result.data.length < Number(result.size)) {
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
export function patchZhifaProductCards(code) {
  const replace = (before, after) => {
    if (code.split(before).length !== 2) throw new Error('商品卡的冻结发布入口不匹配');
    code = code.replace(before, after);
  };
  replace('          recordId: record.record_id,\n          title: getText(', '          recordId: record.record_id,\n          xiaohongshuCartSkuId: getText(f["小红书挂车规格ID"]),\n          title: getText(');
  replace('      recovery.installSchedulerRecovery(scheduler, publisher, storage);', '      recovery.installSchedulerRecovery(scheduler, publisher, storage);\n      scheduler.resolveProductCard = options.resolveProductCard;');
  replace('publishContext: { preparePermit: (id, key) => this.prepareRecordPermit(id, key),', 'publishContext: { resolveProductCard: this.resolveProductCard, preparePermit: (id, key) => this.prepareRecordPermit(id, key),');
  replace('            if (mapped !== accountId || computeContentHash(fresh) !== contentHash)', '            if (mapped !== accountId || computeContentHash(fresh) !== contentHash || (key === "xiaohongshu" && fresh.xiaohongshuCartSkuId !== record.xiaohongshuCartSkuId))');
  replace(`          const beforeSubmit = async () => {
            const snapshot = await latestSnapshot();
            attempt = context.store.claim(scope, permitId, snapshot);
            context.store.beginSubmission(scope, attempt.attemptId, snapshot);
          };`, `          const beforeSubmit = async () => {
            let snapshot = await latestSnapshot();
            let product = null;
            if (key === "xiaohongshu") {
              const skuId = record.xiaohongshuCartSkuId || "";
              if (skuId && (record.contentType !== "图文" || typeof context.resolveProductCard !== "function")) throw new Error("当前发布入口无法核实商品卡");
              if (context.resolveProductCard) product = await context.resolveProductCard({ recordId: record.recordId, accountName, accountId, skuId });
              if (skuId && product?.yixiaoerId !== skuId) throw new Error("待提交商品卡与已确认规格不符");
              if (product) snapshot = await latestSnapshot();
            }
            attempt = context.store.claim(scope, permitId, snapshot);
            context.store.beginSubmission(scope, attempt.attemptId, snapshot);
            return product;
          };`);
  replace('        await params._permitGate.beforeSubmit();\n        data = await publishTaskApi(yixiaoerConfig, payload);',
    '        const product = await params._permitGate.beforeSubmit();\n        if (product) contentPublishForm.shopping_cart = [product];\n        data = await publishTaskApi(yixiaoerConfig, payload);');
  return code;
}
export async function prepareZhifaIntegration(sourceRoot, outputRoot, options = {}) {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const sources = {};
  for (const name of sourceFiles) sources[name] = hash(await fs.readFile(path.join(sourceRoot, 'src', name)));
  const commit = options.sourceCommit ?? execFileSync('git', ['rev-parse','HEAD'], { cwd: sourceRoot, encoding: 'utf8' }).trim();
  const inherited = options.sourceManifest;
  if (inherited && (inherited.sourceCommit !== commit || JSON.stringify(inherited.sources) !== JSON.stringify(sources))) throw new Error('原冻结清单与本轮源文件不一致');
  const result = await build({ entryPoints: [path.join(projectRoot, 'scripts/zhifa-integration-entry.cjs')], bundle: true, platform: 'node', target: 'node22', format: 'cjs', write: false, metafile: true, plugins: [{ name: 'isolated-zhifa', setup(builder) {
    builder.onResolve({ filter: /^zhifa-source\// }, args => ({ path: path.join(sourceRoot, 'src', args.path.slice('zhifa-source/'.length)) }));
    builder.onResolve({ filter: /^\.\/config-store\.js$/ }, () => ({ path: path.join(projectRoot, 'scripts/zhifa-integration-config.cjs') }));
    builder.onResolve({ filter: /^\.\/ai-writer\.js$/ }, () => ({ path: path.join(projectRoot, 'scripts/zhifa-integration-writing.cjs') }));
    builder.onResolve({ filter: /^axios$/ }, () => ({ path: path.join(sourceRoot, 'node_modules/axios/dist/node/axios.cjs') }));
    builder.onResolve({ filter: /^workbench:publish-recovery$/ }, () => ({ path: path.join(projectRoot, 'scripts/zhifa-publish-recovery.cjs') }));
    builder.onResolve({ filter: /^workbench:publication-policy$/ }, () => ({ path: path.join(projectRoot, 'packages/core/src/publishing-attempt-policy.ts') }));
    builder.onLoad({ filter: /\/(publisher|publish-attempts|scheduler)\.js$/ }, async args => ({ contents: patchZhifaRecoverySource(path.basename(args.path), await fs.readFile(args.path, 'utf8')), loader: 'js' }));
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
  for (const name of ['prepare-zhifa-integration.mjs','zhifa-integration-entry.cjs','zhifa-integration-config.cjs','zhifa-integration-writing.cjs','zhifa-publish-recovery.cjs']) adapterSources[name] = hash(await fs.readFile(path.join(projectRoot, 'scripts', name)));
  const dependencyVersions = {};
  for (const relative of Object.keys(dependencies)) {
    const components = relative.split('/'); const name = relative.startsWith('@') ? components.slice(0, 2).join('/') : components[0];
    if (dependencyVersions[name]) continue;
    const pkg = JSON.parse(await fs.readFile(path.join(sourceRoot, 'node_modules', name, 'package.json'), 'utf8'));
    dependencyVersions[name] = pkg.version;
  }
  // 所有模块初始化都位于工厂内部，每项目独享provider登录与账本状态。
  let code = patchZhifaProductCards(patchZhifaTaskPagination(result.outputFiles[0].text));
  for (const name of Object.keys(result.metafile.inputs)) {
    if (name.includes('node_modules/')) code = code.replaceAll(name, 'zhifa-dependencies/' + name.slice(name.lastIndexOf('node_modules/') + 13));
  }
  code = code.replaceAll(sourceRoot.replaceAll('\\','/'), 'zhifa-frozen-source').replaceAll(projectRoot.replaceAll('\\','/'), 'tuyan-integration');
  const output = `import { createRequire } from 'node:module';\nfunction createModule() {\nconst require = createRequire(import.meta.url); const module = { exports: {} }; const exports = module.exports;\n${code}\nreturn module.exports;\n}\nexport function createZhifaRuntime(options) { return createModule().createRuntime(options); }\nexport function createZhifaPureHelpers() { return createModule().createPureHelpers(); }\nconst pureHelpers = createZhifaPureHelpers();\nexport const orderAttachmentsForDownload = pureHelpers.orderAttachmentsForDownload;\nexport const validateImportSchedule = pureHelpers.validateImportSchedule;\nexport const constraints = pureHelpers.constraints;\n`;
  await fs.mkdir(outputRoot, { recursive: true });
  await fs.writeFile(path.join(outputRoot, 'integration-runtime.mjs'), output);
  const policySourceSha256 = hash(await fs.readFile(path.join(projectRoot, 'packages/core/src/publishing-attempt-policy.ts')));
  const manifest = { schemaVersion: 1, sourceCommit: commit, sources, adapterSources, policySourceSha256, dependencies, dependencyVersions, externalImports, bundleSha256: hash(output), exclusions: ['server','config-store','bitbrowser','playwright','private-settings','account-data'], ...(inherited?.sourceOverrides ? { sourceOverrides: inherited.sourceOverrides } : {}), ...(inherited?.sourceSnapshot ? { sourceSnapshot: inherited.sourceSnapshot } : {}) };
  await fs.writeFile(path.join(outputRoot, 'integration-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv[2] || !process.argv[3]) throw new Error('用法: node scripts/prepare-zhifa-integration.mjs <source-root> <output-root>');
  const result = await prepareZhifaIntegration(path.resolve(process.argv[2]), path.resolve(process.argv[3]));
  process.stdout.write(JSON.stringify({ sourceCommit: result.sourceCommit, bundleSha256: result.bundleSha256 }) + '\n');
}
