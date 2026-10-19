const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
let state;
function configure(value) { if (!value.publishFactsRoot || !path.isAbsolute(value.publishFactsRoot)) throw new Error('工作台共享发布事实目录尚未初始化'); state = value; }
function ready() { if (!state) throw new Error('工作台知发运行目录尚未初始化'); return state; }
function getRuntimePaths() {
  const root = ready().root;
  const facts = ready().publishFactsRoot;
  for (const item of ['cache','tmp','logs','publish-attempts','history.json']) { const target = path.join(root, item); if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw new Error('知发运行记录包含异常链接'); }
  for (const item of ['publish-attempts','ledger.json','history.json']) { const target = path.join(facts, item); if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw new Error('共享发布事实包含异常链接'); }
  const log = path.join(root, 'logs', 'publisher-debug.log');
  if (fs.existsSync(log) && fs.lstatSync(log).isSymbolicLink()) throw new Error('知发运行日志包含异常链接');
  return { dataDir: root, configDir: root, cacheDir: path.join(root, 'cache'), tempDir: path.join(root, 'tmp'), logsDir: path.join(root, 'logs'), publishAttemptsDir: path.join(facts, 'publish-attempts'), historyPath: path.join(facts, 'history.json') };
}
function read(name, fallback = {}, root = ready().root) {
  try { const file = path.join(root, name + '.json'); if (!fs.lstatSync(file).isFile()) throw new Error('知发记录包含异常链接'); return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw new Error('知发运行记录无法读取'); }
}
function save(name, data, root = ready().root) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, name + '.json');
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
}
function readFact(name) { const value = read(name, {}, ready().publishFactsRoot); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('共享发布事实格式无效，已停止发布'); return value; }
function loadConfig() { return ready().config; }
function saveConfig(config) {
  // 原服务自动映射仅保留映射结果；配置和凭据仍由工作台安全服务提供。
  ready().config = config;
  save('account-mappings', { accountMapping: config.accountMapping || {}, yixiaoerAccountCache: config.yixiaoerAccountCache || {} });
}
function readPlatformDefaultAuthorization(platform) {
  const list = read('authorization', {})[platform] || [];
  return { allowed: list.length > 0, accounts: new Set(list), accountsPath: '工作台账号授权', reason: list.length ? '' : '尚未明确授权账号' };
}
module.exports = {
  configure, read, save, loadConfig, saveConfig, getRuntimePaths,
  isFeishuConfigured(config) { const f = config.feishu || config; return Boolean(f.appId && f.appSecret && ((f.appToken && f.tableId) || Object.values(f.tables || {}).some(t => t.appToken && t.tableId))); },
  getRecordTempDir(id) { if (!/^[\w-]+$/.test(id)) throw new Error('记录编号无效'); const dir = path.join(getRuntimePaths().tempDir, id); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); if (fs.realpathSync(dir) !== dir) throw new Error('知发素材目录包含异常链接'); return dir; },
  readPlatformDefaultAuthorization,
  readLedger: () => readFact('ledger'), saveLedger: value => save('ledger', value, ready().publishFactsRoot),
  readHistory: () => readFact('history'), saveHistory: value => save('history', value, ready().publishFactsRoot), getHistoryPath: () => getRuntimePaths().historyPath,
  readImportRecovery: () => read('import-recovery'), saveImportRecovery: value => save('import-recovery', value),
  readAiWritingCache: () => read('writing-cache'), saveAiWritingCache: value => save('writing-cache', value),
};
