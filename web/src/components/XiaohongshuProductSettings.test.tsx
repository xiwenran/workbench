import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { XiaohongshuProductSettings } from './XiaohongshuProductSettings.js';
import { xiaohongshuProductApi as api, type ProductSettings } from '../lib/xiaohongshu-product-api.js';
import { larkApi } from '../lib/lark-api.js';

test('商品飞书展示已保存关联，复用登录状态，修改后回读保存结果', async () => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  let settings: ProductSettings = { mcp: { url: '', tokenConfigured: false }, upload: { clientId: '', accessTokenConfigured: false }, qianfan: { bitBrowserUrl: '', windowId: '', shopName: '' }, feishu: { appId: '', appToken: 'saved-base', productTableId: 'saved-products', skuTableId: 'saved-skus' }, capabilities: { secretStorage: true } };
  const original = { get: api.settings, update: api.updateSettings, status: larkApi.status };
  api.settings = async () => settings;
  let saves = 0;
  api.updateSettings = async patch => { assert.deepEqual(Object.keys(patch), ['feishu']); saves++; settings = { ...settings, feishu: patch.feishu! }; return settings; };
  larkApi.status = async () => ({ toolAvailable: true, version: '1.0.0', userAuthState: 'ready', scopes: [] });
  const root = createRoot(document.getElementById('root')!);
  const button = (name: string) => { const value = [...document.querySelectorAll('button')].find(item => item.textContent === name); assert.ok(value, name); return value; };
  try {
    await act(async () => root.render(<XiaohongshuProductSettings part="feishu" />));
    assert.match(document.body.textContent!, /已登录/);
    assert.match(document.body.textContent!, /saved-base/);
    assert.match(document.body.textContent!, /saved-products/);
    assert.equal(document.querySelector('[aria-label="多维表格 ID"]'), null);
    assert.equal(document.querySelector('[aria-label="应用密钥"]'), null);
    assert.equal(document.querySelector('[aria-label="应用 ID"]'), null);
    assert.equal(document.querySelector('[aria-label="上传应用 ID"]'), null);
    assert.equal(document.querySelector('[aria-label="店铺名称"]'), null);
    await act(async () => button('修改关联').click());
    assert.equal(document.querySelector<HTMLInputElement>('[aria-label="商品表 ID"]')!.value, 'saved-products');
    await act(async () => button('保存设置').click());
    assert.equal(saves, 1);
    assert.equal(document.querySelector('[aria-label="商品表 ID"]'), null);
    assert.match(document.body.textContent!, /saved-skus/);
    settings = { ...settings, feishu: { appId: '', appToken: '', productTableId: '', skuTableId: '' } };
    await act(async () => root.unmount());
    const emptyRoot = createRoot(document.getElementById('root')!);
    await act(async () => emptyRoot.render(<XiaohongshuProductSettings part="feishu" />));
    assert.match(document.body.textContent!, /尚未关联商品资料表/);
    assert.equal(document.querySelector('[aria-label="多维表格 ID"]'), null);
    assert.ok(button('关联表格'));
    await act(async () => emptyRoot.unmount());
  } finally { api.settings = original.get; api.updateSettings = original.update; larkApi.status = original.status; }
});
