import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CodexAccountService } from './codex-account-service.js';
import type { CodexConversationClient } from './codex-conversation-client.js';
import type { CodexRuntimeDescription } from './codex-runtime.js';
class Fake extends EventEmitter {
  runtime?: CodexRuntimeDescription;
  connectionNonce: string | undefined = 'a';
  calls: Array<{ method: string; params: any }> = [];
  account: any = null;
  login = 0;
  models = [{ id: 'one', model: 'one', displayName: 'One', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }];
  connect = async () => {};
  async request<T>(method: string, params: any): Promise<T> {
    this.calls.push({ method, params });
    if (method === 'account/read') return { account: this.account, requiresOpenaiAuth: true } as T;
    if (method === 'account/login/start') return { loginId: `login-${++this.login}`, authUrl: 'https://auth.openai.com/test' } as T;
    if (method === 'model/list') return { data: params.cursor ? [] : this.models, nextCursor: params.cursor ? null : 'next' } as T;
    if (method === 'account/rateLimits/read') return { rateLimitsByLimitId: { codex: { primary: { usedPercent: null, resetsAt: 1791000000 } }, work: { limitName: 'Work', secondary: null } }, rateLimits: { primary: { usedPercent: 99 } } } as T;
    return {} as T;
  }
  event(method: string, params: any, nonce = this.connectionNonce) { this.emit('event', { method, params, connectionNonce: nonce }); }
}
async function setup() { const fake = new Fake(); const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'account-')); const service = new CodexAccountService(fake as unknown as CodexConversationClient, dir); return { fake, dir, service }; }
const tick = () => new Promise((r) => setTimeout(r, 10));
test('并发读取账户状态共用一次刷新，避免重复加载账号与模型', async () => {
  const { fake, service } = await setup();
  await Promise.all(Array.from({ length: 5 }, () => service.refresh()));
  assert.equal(fake.calls.filter(call => call.method === 'account/read').length, 1);
  service.dispose();
});
test('惰性引擎状态随客户端解析结果投影，读取状态不连接或请求', async () => {
  const { fake, service } = await setup();
  let connects = 0; fake.connect = async () => { connects++; };
  assert.equal(service.readStatus().engine.available, false);
  fake.runtime = { source: 'bundled', platform: 'darwin', arch: 'arm64', version: 'fixture', executablePath: '/fixture/codex', codexHome: '/fixture/home' };
  assert.deepEqual(service.readStatus().engine, { managed: true, available: true, source: 'bundled', platform: 'darwin', arch: 'arm64', runtimeVersion: 'fixture' });
  fake.runtime = undefined;
  assert.equal(service.readStatus().engine.available, false);
  assert.equal(connects, 0); assert.deepEqual(fake.calls, []); service.dispose();
});
test('额度接口失败保留已读取的账号和模型，配置可用且不把缺失额度记为零',async()=>{
  const {fake,service}=await setup();fake.account={type:'chatgpt',planType:'plus'};
  const original=fake.request.bind(fake);let failQuota=true,failIdentity=false;
  fake.request=async<T>(method:string,params:any):Promise<T>=>{if(method==='account/rateLimits/read'&&failQuota)throw new Error('wham/usage unavailable');if(method==='account/read'&&failIdentity)throw new Error('auth unavailable');return original<T>(method,params);};
  assert.deepEqual(await service.getExecutionConfig(),{model:'one',effort:'medium'});
  const status=service.readStatus();assert.equal(status.state,'ready');assert.equal(status.account?.type,'chatgpt');assert.equal(status.models.length,1);assert.deepEqual(status.rateLimits,[]);assert.match(status.error!,/额度暂时无法读取/);
  failQuota=false;await service.refresh();assert.equal(service.readStatus().error,undefined);assert.equal(service.readStatus().rateLimits.length,2);
  failIdentity=true;await assert.rejects(service.getExecutionConfig(),/登录/);assert.equal(service.readStatus().state,'disconnected');assert.equal(service.readStatus().account,null);service.dispose();
});
test('图片能力从工作流单一状态投影，变更推送不请求模型或修改账号身份', () => {
  const fake = new Fake();
  let capability: 'unverified' | 'supported' | 'unsupported' = 'unverified';
  const service = new CodexAccountService(fake as unknown as CodexConversationClient, os.tmpdir(), { getImageCapability: () => capability });
  const pushed: string[] = [];
  service.subscribe((status) => pushed.push(status.imageGeneration));
  assert.equal(service.readStatus().imageGeneration, 'unverified');
  capability = 'supported'; service.notifyImageCapabilityChanged();
  assert.equal(service.readStatus().imageGeneration, 'available');
  capability = 'unsupported'; service.notifyImageCapabilityChanged();
  assert.equal(service.readStatus().imageGeneration, 'failed');
  assert.deepEqual(pushed, ['available', 'failed']);
  assert.equal(service.readStatus().state, 'disconnected');
  assert.equal(service.readStatus().account, null);
  assert.deepEqual(fake.calls, []);
  service.dispose();
});
test('登录完成绑定连接及loginId，取消旧登录不影响新登录；DTO不泄露额外字段或URL', async () => {
  const { fake, service } = await setup();
  const events: unknown[] = []; service.subscribe((s) => events.push(s));
  const first = await service.startLogin(); await service.cancelLogin(first.loginId);
  const second = await service.startLogin();
  fake.account = { type: 'chatgpt', email: null, planType: 'plus', accessToken: 'private' };
  fake.event('account/login/completed', { loginId: first.loginId, success: true }); await tick();
  assert.equal(service.readStatus().state, 'logging-in');
  await assert.rejects(service.cancelLogin(first.loginId));
  fake.event('account/login/completed', { loginId: second.loginId, success: true }, 'old'); await tick();
  assert.equal(service.readStatus().state, 'logging-in');
  fake.event('account/login/completed', { loginId: second.loginId, success: true }); await tick();
  assert.equal(service.readStatus().state, 'ready');
  assert.deepEqual(service.readStatus().account, { type: 'chatgpt', email: null, planType: 'plus' });
  assert.ok(!JSON.stringify(events).includes('private')); assert.ok(!JSON.stringify(events).includes('auth.openai'));
  service.dispose(); assert.equal(fake.listenerCount('event'), 0);
});
test('重启后旧登录完成及cancel失效，并发重登串行取消前一次', async () => {
  const { fake, service } = await setup();
  const [first, second] = await Promise.all([service.startLogin(), service.startLogin()]);
  assert.ok(fake.calls.some((c) => c.method === 'account/login/cancel' && c.params.loginId === first.loginId));
  fake.emit('disconnect'); fake.connectionNonce = 'b';
  fake.event('account/login/completed', { loginId: second.loginId, success: true }, 'a'); await tick();
  await assert.rejects(service.cancelLogin(second.loginId)); assert.equal(service.readStatus().state, 'disconnected');
});
test('模型分页、默认与偏好校验，缺默认不能硬编；额度多桶保留null与Unix秒', async () => {
  const { fake, service, dir } = await setup(); fake.account = { type: 'chatgpt', email: 'x', planType: 'plus' };
  assert.deepEqual(await service.getExecutionConfig(), { model: 'one', effort: 'medium' });
  assert.ok(fake.calls.some((c) => c.method === 'model/list' && c.params.cursor === 'next'));
  await service.setPreference({ model: 'one', effort: 'medium' });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'codex-managed-model-preference.json'), 'utf8')), { model: 'one', effort: 'medium' });
  await assert.rejects(service.setPreference({ model: 'one', effort: 'high' }));
  fake.models = []; await assert.rejects(service.getExecutionConfig());
  const limits = await service.readRateLimits(); assert.equal(limits.length, 2); assert.equal(limits[0].primary?.usedPercent, null); assert.equal(limits[0].primary?.resetsAt, 1791000000);
  fake.event('account/rateLimits/updated', { rateLimits: { limitId: 'work', primary: { usedPercent: 2 } } }); await tick();
  assert.equal(service.readStatus().rateLimits.find((b) => b.limitId === 'codex')?.primary?.usedPercent, null);
  assert.equal(service.readStatus().rateLimits.find((b) => b.limitId === 'work')?.primary?.usedPercent, 2);
});
test('API key账户可执行但不冒充ChatGPT身份或泄露密钥，未知身份仍拒绝', async () => {
  const { fake, service } = await setup(); fake.account = { type: 'apiKey', apiKey: 'synthetic-private-key' };
  const status = await service.refresh(); assert.equal(status.state, 'ready'); assert.equal(status.account?.type, 'apiKey');
  assert.deepEqual(status.rateLimits, []); assert.doesNotMatch(JSON.stringify(status), /synthetic-private-key/);
  assert.ok(await service.getExecutionConfig());
  fake.account = { type: 'unknown' }; assert.equal((await service.refresh()).state, 'unsupported-account'); await assert.rejects(service.getExecutionConfig());
});
test('两种 OpenAI 登录方式均优先使用高强度，并保留明确保存的偏好', async () => {
  const { fake, service } = await setup();
  fake.models[0].supportedReasoningEfforts.push({ reasoningEffort: 'high' });
  for (const type of ['chatgpt', 'apiKey']) {
    fake.account = { type };
    assert.deepEqual(await service.getExecutionConfig(), { model: 'one', effort: 'high' });
    assert.equal(service.readStatus().models[0].defaultReasoningEffort, 'high');
  }
  await service.setPreference({ model: 'one', effort: 'medium' });
  assert.deepEqual(await service.getExecutionConfig(), { model: 'one', effort: 'medium' });
  service.dispose();
});
test('登录完成通知早于RPC响应时仍匹配当前登录，disconnect中断刷新不能恢复旧身份', async () => {
  const { fake, service } = await setup();
  const original = fake.request.bind(fake);
  fake.request = async <T>(method: string, params: any): Promise<T> => {
    const value = await original<T>(method, params);
    if (method === 'account/login/start') { fake.account = { type: 'chatgpt', email: 'new', planType: 'plus' }; fake.event('account/login/completed', { loginId: (value as any).loginId, success: true }); }
    return value;
  };
  await service.startLogin(); assert.equal(service.readStatus().state, 'ready');
  fake.request = async <T>(method: string, params: any): Promise<T> => {
    const value = await original<T>(method, params);
    if (method === 'account/read') { fake.connectionNonce = undefined; fake.emit('disconnect'); }
    return value;
  };
  await service.refresh(); assert.equal(service.readStatus().account, null); assert.equal(service.readStatus().state, 'disconnected');
});
