import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeDeviceStatus, runNativeDeviceAction } from './native.js';

const strict = { networkIsolation: 'research-proxy-only' };
const verified = { ...strict, state: 'ready', networkState: 'verified' };

test('受保护启动只执行一次launch，使用十二分钟上限并传递取消信号', async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const result = await runNativeDeviceAction('start', async (action, timeout, signal) => {
    calls.push(action);
    assert.equal(timeout, 720_000);
    assert.equal(signal, controller.signal);
    return verified;
  }, controller.signal);
  assert.equal(result, verified);
  assert.deepEqual(calls, ['launch']);
});

test('旧环境launch回执原样返回，不新增其它设备操作', async () => {
  const calls: string[] = [];
  const legacy = { state: 'starting' };
  assert.equal(await runNativeDeviceAction('start', async action => { calls.push(action); return legacy; }), legacy);
  assert.deepEqual(calls, ['launch']);
});

for (const invalid of [
  { ...strict, state: 'ready', networkState: 'unverified' },
  { ...strict, state: 'ready' },
  { ...strict, state: 'starting', networkState: 'verified' },
  { ...verified, error: '出口检查失败' },
]) {
  test('受保护launch未返回完整验证结果时拒绝就绪，父进程不发stop：' + JSON.stringify(invalid), async () => {
    const calls: string[] = [];
    await assert.rejects(runNativeDeviceAction('start', async action => {
      calls.push(action);
      return invalid;
    }), /研究网络验证未通过|出口检查失败/);
    assert.deepEqual(calls, ['launch']);
  });
}

test('launch报错保留原错误，父进程不停止其它任务已有设备', async () => {
  const calls: string[] = [];
  const failure = new Error('设备正被另一个采集任务使用，请稍后再试');
  await assert.rejects(runNativeDeviceAction('start', async action => {
    calls.push(action);
    throw failure;
  }), error => error === failure);
  assert.deepEqual(calls, ['launch']);
});

test('launch超时保留明确错误，父进程不再额外发stop', async () => {
  const calls: string[] = [];
  await assert.rejects(runNativeDeviceAction('start', async action => {
    calls.push(action);
    throw new Error('设备操作超时');
  }), /设备操作超时/);
  assert.deepEqual(calls, ['launch']);
});

test('launch取消后明确报告取消，不追加停止请求', async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  await assert.rejects(runNativeDeviceAction('start', async action => {
    calls.push(action);
    controller.abort();
    throw controller.signal.reason;
  }, controller.signal), /设备启动已取消/);
  assert.deepEqual(calls, ['launch']);
});

test('请求已取消时不执行任何设备命令', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(runNativeDeviceAction('start', async () => {
    calls++;
    return verified;
  }, controller.signal), /设备启动已取消/);
  assert.equal(calls, 0);
});

test('受保护的开机就绪状态在网络未验证时映射为待准备', async () => {
  assert.equal(nativeDeviceStatus({ ...strict, state: 'ready', networkState: 'unverified' }).state, 'network_pending');
  assert.equal(nativeDeviceStatus({ ...strict, state: 'ready' }).state, 'network_pending');
  assert.equal(nativeDeviceStatus(verified), verified);
  const legacy = { state: 'ready' };
  assert.equal(nativeDeviceStatus(legacy), legacy);
  const calls: string[] = [];
  const status = await runNativeDeviceAction('status', async (action, timeout) => {
    calls.push(action);
    assert.equal(timeout, 45_000);
    return { ...strict, state: 'ready' };
  });
  assert.equal(status.state, 'network_pending');
  assert.deepEqual(calls, ['status']);
});

test('显式stop仍只调用一次stop，不要求设备先就绪或网络已验证', async () => {
  const calls: string[] = [];
  const result = await runNativeDeviceAction('stop', async (action, timeout) => {
    calls.push(action);
    assert.equal(timeout, 45_000);
    return { ...strict, state: 'stopped', networkState: 'unverified' };
  });
  assert.equal(result.state, 'stopped');
  assert.deepEqual(calls, ['stop']);
});
