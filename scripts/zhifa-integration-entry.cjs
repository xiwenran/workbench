exports.createPureHelpers = function() {
  const preparation = require('zhifa-source/import-preparation.js');
  const allocator = require('zhifa-source/scheduler-allocator.js');
  return { orderAttachmentsForDownload: preparation.orderAttachmentsForDownload, validateImportSchedule: allocator.validateImportSchedule, constraints: require('zhifa-source/schedule-constraints.json') };
};
exports.createRuntime = function(options) {
  const storage = require('./zhifa-integration-config.cjs');
  storage.configure(options);
  require('./zhifa-integration-writing.cjs').configure(options.generateWriting);
  if (options.axiosAdapter) require('axios').defaults.adapter = options.axiosAdapter;
  const Feishu = require('zhifa-source/feishu.js');
  const originalToken = Feishu.prototype.getAccessToken;
  Feishu.prototype.getAccessToken = async function(...args) { const token = await originalToken.apply(this, args); if (typeof token !== 'string' || !token.trim()) throw new Error('飞书认证未返回有效访问令牌'); return token; };
  const publisher = require('zhifa-source/publisher.js');
  const prep = require('zhifa-source/import-preparation.js');
  const allocator = require('zhifa-source/scheduler-allocator.js');
  const constraints = require('zhifa-source/schedule-constraints.json');
  const reservations = require('zhifa-source/platform-reservations.js');
  const fs = require('node:fs');
  const path = require('node:path');
  let scheduler;
  const feishu = new Feishu(options.config.feishu);
  feishu.findRecordByFingerprint = async (fingerprint, platform) => {
    const axios = require('axios'); const { appToken, tableId } = feishu._resolveTable(platform);
    const response = await feishu.requestWithRetry(token => axios.post(`https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/search`, { filter: { conjunction: 'and', conditions: [{ field_name: '导入指纹', operator: 'contains', value: [fingerprint] }] } }, { headers: { Authorization: `Bearer ${token}` }, params: { page_size: 1 } }));
    if (response.data?.code || !Array.isArray(response.data?.data?.items)) throw new Error('导入指纹查询失败，已阻止重复建单');
    return response.data.data.items[0]?.record_id || null;
  };
  const getScheduler = () => {
    if (!scheduler) {
      const Scheduler = require('zhifa-source/scheduler.js');
      scheduler = new Scheduler(options.config);
    }
    return scheduler;
  };
  return {
    feishu, publisher, scanImportFolder: prep.scanImportFolder,
    validateImportSchedule: input => allocator.validateImportSchedule(input, constraints),
    collectReservations: records => reservations.collectPlatformReservations({ feishuRecords: records }).map(item => ({ ...item, publishTime: new Date(item.timestamp + 8 * 3600000).toISOString().slice(0, 16) + '+08:00', scope: 'time' })),
    write: input => require('./zhifa-integration-writing.cjs').generateContent(options.config.aiWriting, { topic: input.topic, imagePaths: input.imageNames, ...(input.platform === 'douyin' ? { douyinAccount: '所选抖音账号' } : { xiaohongshuAccount: '所选小红书账号' }) }),
    testWriting: () => require('zhifa-source/ai-writer.js').testConnection(options.config.aiWriting),
    getScheduler,
    activity: () => ({ running: Boolean(scheduler?.running), publishing: Boolean(scheduler?.publishing), scanning: scheduler?.scanGeneration != null, queued: scheduler?.pendingPublishRecords.size || 0 }),
    async createRecordOnce(fields, platform) {
      // 建单不是幂等请求；结果未知由指纹回查，不能使用原通用HTTP自动重试。
      const writer = new Feishu(options.config.feishu);
      writer.requestWithRetry = async fn => fn(await writer.getAccessToken());
      return writer.createRecord(fields, platform);
    },
    status: () => scheduler ? { ...scheduler.getStatus(), scheduledTasks: scheduler.getScheduledTasks() } : { running: false, activePlatforms: [], nextCheck: null, scheduledCount: 0, scheduledTasks: [], schedule: options.config.schedule, recentLogs: [], currentProgress: null },
    authorization: () => storage.read('authorization'),
    authorize(platform, names, mappings) { storage.save('authorization', { ...storage.read('authorization'), [platform]: names }); options.config.accountMapping = { ...options.config.accountMapping, [platform]: mappings }; storage.saveConfig(options.config); },
    // 读取一页；沿用原token重试与字段解析，避免预览拉取/写入整表。
    async recordsPage(platform, cursor, limit = 80, filter) {
      const axios = require('axios');
      const { appToken, tableId } = feishu._resolveTable(platform);
      const response = await feishu.requestWithRetry(token => axios.post(`https://open.feishu.cn/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records/search`, { automatic_fields: true, ...(filter ? { filter } : {}) }, { headers: { Authorization: `Bearer ${token}` }, params: { page_size: limit, ...(cursor ? { page_token: cursor } : {}) } }));
      const body = response.data;
      if (body.code) throw new Error('飞书记录读取失败');
      const data = body.data;
      if (!data || !Array.isArray(data.items)) throw new Error('飞书返回了无效记录');
      if (data.has_more && (typeof data.page_token !== 'string' || !data.page_token || data.page_token === cursor)) throw new Error('飞书分页标识无效');
      return { records: data.items.map(record => feishu.parseRecord({ ...record, __platform: platform })), nextCursor: data.has_more ? data.page_token : null, hasMore: Boolean(data.has_more) };
    },
    dispose() { if (scheduler) scheduler.stop(); },
  };
};
