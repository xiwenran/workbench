import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const { origin, launch, project } = JSON.parse(input);
assert.equal(new URL(origin).hostname, '127.0.0.1');
const browser = await chromium.launch({ executablePath: process.env.WORKBENCH_TEST_CHROME, headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1390, height: 920 }, locale: 'zh-CN' });
  const session = await context.request.post(origin + '/_desktop/session', { headers: { Origin: origin, 'x-tuyan-launch': launch } });
  assert.ok(session.ok(), '隔离工作台会话未建立');
  const call = async (method, endpoint, fields) => {
    const response = await context.request.fetch(origin + endpoint, { method, headers: { Origin: origin }, data: fields });
    if (!response.ok()) throw new Error(endpoint + ' HTTP ' + response.status() + ' ' + (await response.json()).error);
    return response.json();
  };
  assert.equal((await call('GET', '/api/wechat/status')).available, true);
  assert.equal((await call('POST', '/api/wechat/refresh', {})).loggedIn, false);
  assert.equal((await call('GET', '/api/browser-automation/status')).available, true);
  const run = await call('POST', '/api/knowledge/ingest/snapshot', { projectId: project, inboxPath:'收件箱/示例.md', referencePaths:[] });
  assert.equal(run.projectId, project);
  assert.equal(run.entries.length, 1);
  assert.equal((await call('GET', '/api/knowledge/ingest/list?projectId=' + project)).length, 1);
  const intake = await call('POST', '/api/knowledge/intake/snapshot', { projectId:project,
    sourceText:'这是用户给的隔离样本。', sourceUrl:null, intent:'整理为草稿', referencePaths:[], requestFeishuSuggestion:false });
  assert.equal(intake.projectId, project);
  const page = await context.newPage();
  await page.addInitScript(() => {
    // Renderer selection matches the Mac shell. None of the interactions below invokes a native picker.
    window.__TAURI_INTERNALS__ = { invoke: async () => { throw new Error('此隔离窗口没有系统选择器'); } };
    // The isolated browser context already exchanged the one-use launch code above.
    window.sessionStorage.setItem('workbench-tauri-session', '1');
  });
  // The test owns an authenticated loopback session. External resources and accounts are unused.
  await page.route('**/*', route => {
    const url = route.request().url();
    return url.startsWith(origin + '/') || url.startsWith('data:') || url.startsWith('blob:')
      ? route.continue() : route.abort();
  });
  await page.goto(origin, { waitUntil:'domcontentloaded' });
  await page.getByTitle('设置', { exact:true }).click({timeout:15000});
  await page.getByRole('button',{name:/^微信.*绑定与会话/}).click();
  await page.getByRole('heading',{name:'微信账号'}).waitFor();
  await page.getByRole('button',{name:'扫码绑定微信'}).waitFor();
  if (process.env.WORKBENCH_TEST_FLOW_SCREENSHOTS) {
    await mkdir(process.env.WORKBENCH_TEST_FLOW_SCREENSHOTS, {recursive:true});
    await page.screenshot({animations:'disabled',path:path.join(process.env.WORKBENCH_TEST_FLOW_SCREENSHOTS,'微信设置.png')});
  }
} finally {
  await browser.close();
}
