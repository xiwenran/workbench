const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const offlineMessage = message => /^检测客户端设备未连接[,，]请稍后再试$/.test(String(message || ''));
function accountHealth(accountId, accounts) {
  if (!accountId) return { code: 'ACCOUNT_MAPPING_MISSING', reason: '发布账号未建立映射，请重新关联蚁小二账号', confirmed: true };
  if (!Array.isArray(accounts)) throw new Error('蚁小二账号列表格式无效，账号状态待核验');
  const account = accounts.find(item => String(item.id) === String(accountId));
  if (!account) return { code: 'ACCOUNT_NOT_FOUND', reason: '映射的账号已不在蚁小二当前团队中，请重新关联账号', confirmed: true };
  if (account.isFreeze === true || account.frozen === true) return { code: 'ACCOUNT_FROZEN', reason: '蚁小二账号已冻结，请解除冻结后重新安排发布', confirmed: true };
  const status = account.status ?? account.loginStatus;
  if (status === 2 || status === '2') return { code: 'ACCOUNT_LOGIN_EXPIRED', reason: '蚁小二账号登录失效，请重新登录后重新安排发布', confirmed: true };
  if (status === 1 || status === '1') return { code: 'ACCOUNT_READY', reason: '', confirmed: false };
  return { code: 'ACCOUNT_STATUS_UNKNOWN', reason: '蚁小二未返回可识别的账号登录状态，待核验', confirmed: false };
}

function publishFailureNote(attempt) {
  const event = [...attempt.events].reverse().find(item => item.state === 'failed_confirmed' && (item.reason || item.rejection?.message));
  const reason = attempt.preflightFailure?.reason || event?.rejection?.message || event?.reason
    || (attempt.taskId ? `蚁小二确认任务 ${attempt.taskId} 发布失败` : '发布失败，原因待核验');
  return `【${attempt.snapshot.accountName}发布失败】${reason}`;
}

function providerRejection(error) {
  const response = error?.response;
  if (response?.status === 403 && response.data?.statusCode === 403 && offlineMessage(response.data.message)) {
    return { httpStatus: 403, code: 'CLIENT_OFFLINE', message: response.data.message };
  }
  return null;
}

function installFeishuReadRecovery(Feishu, log = () => {}, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const original = Feishu.prototype.requestWithRetry;
  Feishu.prototype.requestWithRetry = async function(fn) {
    const delays = [2000, 5000];
    for (let i = 0; ; i++) {
      let result, failure;
      try { result = await original.call(this, fn); } catch (error) { failure = error; }
      const response = failure?.response || result;
      const request = response?.config || failure?.config;
      const method = String(request?.method || '').toLowerCase();
      const url = String(request?.url || '').split('?')[0];
      const read = method === 'get' || method === 'post' && /\/records\/search$/.test(url);
      if (i < delays.length && read && response?.data?.code === 1254607) {
        log('warn', `飞书数据暂未就绪，${delays[i] / 1000} 秒后自动重试读取（${i + 1}/${delays.length}）`);
        await wait(delays[i]);
        continue;
      }
      if (failure) throw failure;
      return result;
    }
  };
}

// 旧版本只保存了错误文字。仅以同次提交的结构化拒收响应补齐证据。
function legacyRejection(logFile, attempt, record, accountId) {
  if (attempt.taskId || attempt.state !== 'unknown') return null;
  const last = attempt.events.at(-1);
  if (!offlineMessage(String(last?.reason || '').replace(/^蚁小二API错误: /, ''))) return null;
  let contents;
  try {
    const stat = fs.lstatSync(logFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 12 * 1024 * 1024) throw new Error('发布诊断日志身份或大小异常');
    contents = fs.readFileSync(logFile, 'utf8');
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const blocks = [...contents.matchAll(/\n?===== \[([^\]]+)\] ([^\n]+) =====\n([\s\S]*?)(?=\n===== \[|$)/g)];
  const failures = blocks.filter(block => block[2] === '蚁小二 API 失败响应' && Math.abs(Date.parse(block[1]) - last.at) <= 1000);
  if (failures.length !== 1) return null;
  let response;
  try { response = JSON.parse(failures[0][3]); } catch { return null; }
  const rejection = providerRejection({ response: { status: response.status, data: response.response } });
  if (!rejection || response.message !== last.reason) return null;
  const payloads = blocks.filter(block => block[2] === '完整 payload (发往 /taskSets/v2)' && Date.parse(block[1]) >= attempt.createdAt - 90000 && Date.parse(block[1]) <= last.at);
  const matching = payloads.filter(block => {
    let payload;
    try { payload = JSON.parse(block[3]); } catch { return false; }
    const forms = payload.publishArgs?.accountForms;
    return forms?.length === 1 && String(forms[0].platformAccountId) === accountId
      && forms[0].contentPublishForm?.title === record.title;
  });
  if (matching.length !== 1) return null;
  return { ...rejection, source: 'legacy-response', responseAt: Date.parse(failures[0][1]), evidenceHash: digest([failures[0][3], matching[0][3]]) };
}

function installSchedulerRecovery(scheduler, publisher, storage) {
  const tickets = () => storage.read('publish-recovery', {});
  const outstanding = new Map(Object.values(tickets()).filter(ticket => ticket.expiresAt > Date.now() && ticket.entry).map(ticket => [ticket.recordId, ticket.entry]));
  let manualContext;
  const originalPublish = scheduler.publishRecords;
  scheduler.publishRecords = function(records, reason, options = {}) {
    // 人工补发沿用 recoverBeforePublish；到点自动发布用独立标记，保留共享账号间隔。
    if (reason === 'manual') return originalPublish.call(this, records, reason, { ...options, recoverBeforePublish: true, recovery: manualContext?.recovery, recoveryRun: manualContext });
    return originalPublish.call(this, records, reason, { ...options, recoverPreviousAttempt: true, recoveryRun: options.recoveryRun ?? { tasks: null } });
  };
  for (const name of ['manualPublishNow', 'publishSpecificRecord']) {
    const original = scheduler[name];
    scheduler[name] = async function(...args) {
      if (manualContext) throw new Error('补发正在处理，请等待本轮结束');
      manualContext = { ...(name === 'manualPublishNow' ? args[0] : args[1]), tasks: null };
      try { return await original.apply(this, args); } finally { manualContext = undefined; }
    };
  }
  const readTasks = run => {
    if (!run.tasks) run.tasks = publisher.getAllPublishTasks(scheduler.config.yixiaoer);
    return run.tasks;
  };
  const originalProcess = scheduler.processSingleRecord;
  scheduler.processSingleRecord = async function(record, options = {}) {
    if (!options.recoverBeforePublish && !options.recoverPreviousAttempt) return originalProcess.call(this, record, options);
    const titleForLog = record.title;
    const defer = detail => { this.log('warn', `⏸ 《${titleForLog}》${detail}`); return { published: 0, failed: 0, deferred: 1 }; };
    const aborted = () => this.shouldAbortQueuedWork(options.generation);
    try {
      if (aborted()) return defer('补发已停止');
      record = await this.refreshRecordForPublish(record, options);
      record = this.filterAutoPublishRecord(record);
      if (!record) return { published: 0, failed: 0, deferred: 1 };
      await this.prepareRecordPermit(record.recordId, 'xiaohongshu');
      const scope = this.getPublishScope(record, 'xiaohongshu');
      const state = this.publishAttempts.read(scope);
      if (state.frozen) return defer('发布事实正在写入，稍后再试');
      const attempt = state.attempts[state.permits[state.currentPermitId]?.attemptId];
      if (!attempt) return originalProcess.call(this, record, options);
      if (attempt.state === 'published') {
        await this.syncAttemptResult(scope, attempt.attemptId);
        return { published: 1, failed: 0 };
      }
      const accountId = publisher.resolveAccountIdFromMapping(this.config.accountMapping, this.config.yixiaoerAccountCache, 'xiaohongshu', record.xiaohongshuAccount);
      const run = options.recoveryRun || { tasks: null };
      const tasks = await readTasks(run);
      if (aborted()) return defer('补发已停止');
      let lookedUpTask = null;
      if (attempt.taskId) {
        lookedUpTask = tasks.find(item => String(item.id || item.taskSetId) === String(attempt.taskId)) || null;
        if (lookedUpTask) {
          const outcome = publisher.classifyTaskStatus(lookedUpTask.taskSetStatus);
          if (outcome === 'published' || outcome === 'failed_confirmed') this.publishAttempts.recordFinalOutcome(scope, attempt.attemptId, { taskId: attempt.taskId, outcome });
          if (outcome === 'published') {
            await this.syncAttemptResult(scope, attempt.attemptId);
            this.log('info', `《${record.title}》原任务已发布，已恢复结果同步`);
            outstanding.delete(record.recordId);
            return { published: 1, failed: 0 };
          }
          if (outcome === 'accepted') {
            if (['unknown', 'submitting'].includes(attempt.state)) this.publishAttempts.recordAccepted(scope, attempt.attemptId, { taskId: attempt.taskId });
            await this.syncAttemptResult(scope, attempt.attemptId);
            outstanding.delete(record.recordId);
            return { published: 0, failed: 0, submitted: 1 };
          }
          if (outcome !== 'failed_confirmed' && attempt.state !== 'failed_confirmed') return defer('原任务状态仍待确认，已保留原任务');
        }
      }
      const current = this.publishAttempts.read(scope).attempts[attempt.attemptId];
      const title = publisher.resolveTitleForPlatform('小红书', record.title).text;
      const ownerMatches = item => String(item.platformAccountId || '') === accountId || !item.platformAccountId && String(item.nickName || '').trim() === record.xiaohongshuAccount.trim();
      const candidates = tasks.filter(item => String(item.title || '').trim() === title
        && (ownerMatches(item) || String(item.nickName || '').trim() === record.xiaohongshuAccount.trim() || !item.platformAccountId && !item.nickName));
      const otherCandidates = candidates.filter(item => String(item.id || item.taskSetId) !== String(current.taskId || ''));
      const publishedOthers = otherCandidates.filter(item => publisher.classifyTaskStatus(item.taskSetStatus) === 'published');
      const runningOthers = otherCandidates.filter(item => publisher.classifyTaskStatus(item.taskSetStatus) === 'accepted');
      if (runningOthers.length) return defer('发现可能仍在执行的同账号任务，已保留原任务');
      if (publishedOthers.length > 1) return defer('发现多条已发布的同账号同标题任务，已保留原事实，请核验');
      if (publishedOthers.length === 1) {
        const taskId = String(publishedOthers[0].id || publishedOthers[0].taskSetId);
        if (['unknown', 'submitting'].includes(current.state)) this.publishAttempts.recordAccepted(scope, current.attemptId, { taskId });
        this.publishAttempts.recordFinalOutcome(scope, current.attemptId, { taskId, outcome: 'published' });
        await this.syncAttemptResult(scope, current.attemptId);
        outstanding.delete(record.recordId);
        this.log('info', `《${record.title}》原任务已发布，已恢复结果同步`);
        return { published: 1, failed: 0 };
      }
      let evidence = current.state === 'failed_confirmed' ? { source: 'confirmed-failure' } : legacyRejection(path.join(storage.getRuntimePaths().logsDir, 'publisher-debug.log'), current, record, accountId);
      const retry = async (previous, proof) => {
        if (candidates.some(item => String(item.id || item.taskSetId) !== String(previous.taskId || '') && item.taskSetStatus !== 'allfailed')) return defer('发现可能已接收的同账号任务，已保留原事实并停止重试');
        if (aborted()) return defer('补发已停止');
        const latest = await this.refreshRecordForPublish(record, options);
        if (!latest || digest(latest) !== digest(record) || aborted()) return defer('核验期间记录或停止状态已变化，请重新补发');
        this.publishAttempts.recoverForRetry(scope, previous.attemptId, { expectedAttemptHash: digest(previous), evidence: proof });
        outstanding.delete(record.recordId);
        storage.save('publish-recovery', Object.fromEntries(Object.entries(tickets()).filter(([, value]) => value.recordId !== record.recordId)));
        this.log('info', `《${record.title}》已保留原回执并恢复补发`);
        return originalProcess.call(this, latest, options);
      };
      if (!evidence) {
        if (Date.now() - current.createdAt < 5 * 60 * 1000) return defer('原任务结果尚未确认，已保留原任务，稍后再试');
        evidence = {
          source: 'task-lookup-absent',
          checkedAt: Date.now(),
          taskListHash: digest(tasks.map(item => [item.id || item.taskSetId, item.taskSetStatus])),
          ...(current.taskId && !lookedUpTask ? { missingTaskId: String(current.taskId) } : {}),
        };
      }
      return await retry(current, evidence);
    } catch (error) { return defer(`恢复核验失败：${error.message}`); }
  };
  const status = scheduler.getStatus;
  scheduler.getStatus = function() { return { ...status.call(this), recoveryRequired: [...outstanding.values()] }; };
}

module.exports = { digest, accountHealth, publishFailureNote, providerRejection, legacyRejection, installFeishuReadRecovery, installSchedulerRecovery };
