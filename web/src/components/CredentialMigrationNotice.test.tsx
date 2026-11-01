import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { parseHTML } from 'linkedom';
import { CredentialMigrationNotice } from './CredentialMigrationNotice.js';

test('旧凭据提示只查状态，用户点击后调用原生确认，取消后保留提示', async () => {
  const { window } = parseHTML('<html><body></body></html>');
  Object.assign(globalThis, { window, document: window.document, React, HTMLElement: window.HTMLElement, Event: window.Event, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(window, 'location', { value: new URL('http://127.0.0.1:49231') });
  Object.defineProperty(window, 'top', { value: window });
  let migrations = 0, queries = 0;
  Object.assign(window, { tuyanDesktop: {
    credentialMigrationStatus: async () => { queries++; return { pending: [{ id: 'deepseek', label: 'DeepSeek' }] }; },
    migrateCredentials: async () => { migrations++; return { cancelled: true, migrated: [], skipped: [], failed: [] }; },
  } });
  const host = document.createElement('div'); document.body.append(host);
  const { createRoot } = await import('react-dom/client'); const root = createRoot(host);
  try {
    await act(async () => root.render(<CredentialMigrationNotice />));
    assert.equal(migrations, 0); assert.equal(queries, 1); assert.match(host.textContent ?? '', /待迁移：DeepSeek/);
    assert.match(host.textContent ?? '', /同一账户下有读取权限的程序/);
    const button = [...host.querySelectorAll('button')].find(item => item.textContent === '迁移到本机保存')!;
    await act(async () => button.click());
    assert.equal(migrations, 1); assert.equal(queries, 2); assert.match(host.textContent ?? '', /已取消，本次未迁移/);
    assert.match(host.textContent ?? '', /待迁移：DeepSeek/);
  } finally { await act(async () => root.unmount()); }
});
