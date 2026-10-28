import assert from 'node:assert/strict';
import test from 'node:test';
import { businessWorkspaceContext } from './business-workspace-context.js';
import type { BootstrapState } from '../shared/contracts.js';
import { EMPTY_SETTINGS } from './presets.js';

test('业务目录不随会话项目和默认保存位置切换，业务会话不继承其他目录', () => {
  const workspace = { id: 'business', path: '/business/video', name: '视频制作', status: 'active' };
  for (const path of ['/conversation/one', '/conversation/two']) {
    const bootstrap = { settings: { ...EMPTY_SETTINGS, projectRoot: path }, projects: [{ id: path, path }], businessWorkspaces: { video: workspace } } as unknown as BootstrapState;
    const context = businessWorkspaceContext(bootstrap, 'video');
    assert.equal(context.projectId, workspace.id);
    assert.equal(context.bootstrap?.settings.projectRoot, workspace.path);
    assert.deepEqual(context.bootstrap?.projects, [workspace]);
    assert.deepEqual(context.workspaceDirectories, []);
  }
});

test('缺少业务映射时不回退到默认或首个会话项目', () => {
  const bootstrap = { settings: { ...EMPTY_SETTINGS, projectRoot: '/conversation' }, projects: [{ id: 'first' }] } as unknown as BootstrapState;
  const context = businessWorkspaceContext(bootstrap, 'research');
  assert.equal(context.projectId, '');
  assert.equal(context.bootstrap?.settings.projectRoot, '');
  assert.deepEqual(context.bootstrap?.projects, []);
});
