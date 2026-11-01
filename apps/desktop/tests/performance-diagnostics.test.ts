import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PerformanceDiagnostics, type ProcessSample } from '../src/performance-diagnostics.js';
import { PerformanceSampler } from '../src/performance-sampler.js';
const root = path.resolve('.tmp/perf-logging-20261101/worker/qa/logs');
async function fixture(now = Date.now, lease = () => true) { const directory = path.join(root, randomUUID()); await fs.mkdir(directory, { recursive: true }); const warnings: string[] = []; const log = new PerformanceDiagnostics(directory, { version: '1.1.0', commit: 'abcdef0', platform: process.platform }, now, v => warnings.push(v), lease); await log.start(); return { directory, log, warnings }; }
async function contents(directory: string) { return (await Promise.all((await fs.readdir(directory)).filter(n => n.endsWith('.jsonl')).map(n => fs.readFile(path.join(directory, n), 'utf8')))).join(''); }
const sample = (memoryKiB: number, identity = '123'): ProcessSample => ({ pid: 123, identity, role: 'main', source: 'electron-working-set', memoryKiB });
test('fixed fields, bounds, loss counters and restrictive permissions', async () => {
    const { log, directory } = await fixture();
    for (let n = 0; n < 2000; n++)
        log.sample(Array.from({ length: 64 }, () => ({ ...sample(n), secret: 'synthetic-secret', argv: '/private/secret' })));
    assert.ok(log.bufferedBytes <= 512 * 1024);
    assert.ok(log.dropped > 0);
    log.event('turn', 'start', 'secret-token');
    await log.close();
    const text = await contents(directory);
    assert.ok(!/synthetic-secret|private\/secret|secret-token/.test(text));
    assert.ok(text.includes('"kind":"loss"'));
    if (process.platform !== 'win32') {
        assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
        for (const name of await fs.readdir(directory))
            assert.equal((await fs.stat(path.join(directory, name))).mode & 0o777, 0o600);
    }
});
test('lease contention disables only second writer', async () => {
    let owner = false;
    const acquire = () => { if (owner)
        return false; owner = true; return true; };
    const first = await fixture(Date.now, acquire);
    const second = await fixture(Date.now, acquire);
    second.log.event('turn', 'start');
    await second.log.close();
    assert.equal(await contents(second.directory), '');
    assert.deepEqual(second.warnings, ['writer-busy']);
    await first.log.close();
});
test('all runs share 20MiB cap and seven day retention, foreign files remain', async () => {
    const directory = path.join(root, randomUUID());
    await fs.mkdir(directory, { recursive: true });
    const now = Date.now();
    for (let n = 0; n < 6; n++)
        await fs.writeFile(path.join(directory, `performance-${now - 1000 - n}-${randomUUID()}.jsonl`), Buffer.alloc(4 * 1024 * 1024));
    const old = path.join(directory, `performance-${now - 8 * 86400000}-${randomUUID()}.jsonl`);
    await fs.writeFile(old, 'old');
    await fs.writeFile(path.join(directory, 'foreign.txt'), 'keep');
    const log = new PerformanceDiagnostics(directory, { version: '1', platform: 'darwin' }, () => now, () => { });
    await log.start();
    log.sample([sample(1)]);
    await log.close();
    const names = await fs.readdir(directory);
    let size = 0;
    for (const name of names.filter(n => n.endsWith('.jsonl')))
        size += (await fs.stat(path.join(directory, name))).size;
    assert.ok(size <= 20 * 1024 * 1024);
    assert.ok(!names.includes(path.basename(old)));
    assert.equal(await fs.readFile(path.join(directory, 'foreign.txt'), 'utf8'), 'keep');
    const again = new PerformanceDiagnostics(directory, { version: '1', platform: 'darwin' }, () => now + 1, () => { });
    await again.start();
    await again.close();
});
test('symlinks and hardlinks fail closed', async () => {
    for (const hard of [false, true]) {
        const directory = path.join(root, randomUUID());
        await fs.mkdir(directory, { recursive: true });
        const target = path.join(directory, 'foreign.txt');
        await fs.writeFile(target, 'keep');
        const name = path.join(directory, `performance-${Date.now()}-${randomUUID()}.jsonl`);
        if (hard)
            await fs.link(target, name);
        else
            await fs.symlink(target, name);
        const warnings: string[] = [];
        const log = new PerformanceDiagnostics(directory, { version: '1', platform: 'darwin' }, Date.now, v => warnings.push(v));
        await log.start();
        await log.close();
        assert.equal(warnings.length, 1);
        assert.equal(await fs.readFile(target, 'utf8'), 'keep');
    }
});
test('disk failures discard bounded batch with classified rate-limited warning', async () => {
    const { log, directory, warnings } = await fixture();
    const original = fs.open;
    fs.open = (async () => { throw Object.assign(new Error('secret path'), { code: 'ENOSPC' }); }) as typeof fs.open;
    try {
        log.sample([sample(1)]);
        await log.flush();
        log.sample([sample(2)]);
        await log.flush();
        assert.equal(log.bufferedBytes, 0);
        assert.ok(log.dropped > 0);
        assert.deepEqual(warnings, ['disk-full']);
    }
    finally {
        fs.open = original;
        await log.close();
    }
    assert.ok(!(await contents(directory)).includes('secret path'));
});
test('close does not wait more than one second for slow disk', async () => {
    const { log } = await fixture();
    const original = fs.open;
    let release!: () => void;
    const wait = new Promise<void>(r => release = r);
    fs.open = (async (...args: Parameters<typeof fs.open>) => { await wait; return original(...args); }) as typeof fs.open;
    try {
        const start = Date.now();
        await log.close();
        assert.ok(Date.now() - start < 1250);
    }
    finally {
        fs.open = original;
        release();
        await log.flush();
    }
});
test('sampling cadence, comparable coverage and growth cooldown', async () => {
    let now = 0;
    const { log } = await fixture(() => now);
    const s = new PerformanceSampler(log, () => [], () => now);
    assert.equal(s.interval(), 10000);
    now = 120000;
    assert.equal(s.interval(), 60000);
    s.observe([sample(1024 * 1024)]);
    s.observe([sample(1400 * 1024)]);
    assert.equal(s.interval(), 10000);
    now += 120001;
    assert.equal(s.interval(), 60000);
    s.observe([sample(1800 * 1024)]);
    assert.equal(s.interval(), 60000);
    now += 600000;
    s.observe([sample(2200 * 1024, '456')]);
    assert.equal(s.interval(), 60000);
    s.observe([sample(3000 * 1024, '456')]);
    assert.equal(s.interval(), 10000);
    s.stop();
    await log.close();
});
test('slow samples never overlap; stop does not wait for sampling', async () => {
    const { log } = await fixture();
    let reads = 0;
    let release!: (v: undefined) => void;
    const s = new PerformanceSampler(log, () => [], Date.now, async () => { reads++; return new Promise<undefined>(r => release = r); });
    s.receive({ type: 'performance', role: 'codex', action: 'register', id: randomUUID(), pid: 123, spawned: Date.now() }, 456);
    const first = s.tick();
    await s.tick();
    assert.equal(reads, 1);
    s.stop();
    await log.close();
    release(undefined);
    await first;
});
test('only registered PIDs sampled and parent/start identity prevents reuse', async () => {
    const { log, directory } = await fixture();
    let now = 10000;
    const calls: number[] = [];
    let started = 10000;
    const s = new PerformanceSampler(log, () => [], () => now, async (pid) => { calls.push(pid); return { pid, ppid: 456, started, rss: 99 }; });
    const id = randomUUID();
    s.receive({ type: 'performance', role: 'codex', action: 'register', id, pid: 123, spawned: 10000 }, 456);
    await s.tick();
    started = 20000;
    await s.tick();
    s.clearOwner(456);
    await s.tick();
    s.stop();
    await log.close();
    assert.deepEqual(calls, [123, 123]);
    const records = (await contents(directory)).trim().split('\n').map(l => JSON.parse(l)).filter(v => v.kind === 'sample');
    assert.equal(records[0].processes[0].memoryKiB, 99);
    assert.equal(records[1].processes[0].status, 'unavailable');
    assert.equal(records[2].processes.length, 0);
});
test('event flood and immediate flush have fixed rate limits', async () => {
    let now = 100000;
    const { log } = await fixture(() => now);
    let flushes = 0;
    const original = log.flush.bind(log);
    log.flush = () => { flushes++; return Promise.resolve(); };
    for (let i = 0; i < 1000; i++)
        log.event('turn', 'failed', randomUUID());
    assert.equal(flushes, 1);
    assert.ok(log.dropped >= 880);
    now += 30001;
    log.event('turn', 'failed');
    assert.equal(flushes, 1);
    now += 30001;
    log.event('turn', 'failed');
    assert.equal(flushes, 2);
    log.flush = original;
    await log.close();
});
test('in-flight data and queued records share the same 512KiB budget', async () => {
    const { log } = await fixture();
    const original = fs.open;
    let release!: () => void;
    const gate = new Promise<void>(r => release = r);
    for (let n = 0; n < 100; n++)
        log.sample(Array.from({ length: 64 }, () => sample(n)));
    fs.open = (async (...args: Parameters<typeof fs.open>) => { await gate; return original(...args); }) as typeof fs.open;
    const flight = log.flush();
    try {
        for (let n = 0; n < 1000; n++) {
            log.sample(Array.from({ length: 64 }, () => sample(n)));
            assert.ok(log.bufferedBytes <= 512 * 1024);
        }
        assert.equal(log.flush(), flight);
    }
    finally {
        fs.open = original;
        release();
        await flight;
        await log.close();
    }
});
test('disabled initialization returns false without sampler activation', async () => {
    const directory = path.join(root, randomUUID());
    const log = new PerformanceDiagnostics(directory, { version: '1', platform: 'darwin' }, Date.now, () => { }, () => false);
    assert.equal(await log.start(), false);
    await log.close();
    await assert.rejects(fs.stat(directory));
});
test('real Electron fractional millisecond identities are preserved without rounding collisions', async () => {
    const { log, directory } = await fixture();
    log.sample([sample(100, '1793512886262.046'), sample(200, '1793512886262.047')]);
    await log.close();
    const record = (await contents(directory)).trim().split('\n').map(line => JSON.parse(line)).find(value => value.kind === 'sample');
    assert.deepEqual(record.processes.map((value: ProcessSample) => value.identity), ['1793512886262.046', '1793512886262.047']);
});
test('first/new Electron CPU is unavailable and growth flush contains current sample', async () => {
    let now = 120000;
    let memory = 1024 * 1024;
    let identity = 123;
    const { log, directory } = await fixture(() => now);
    const s = new PerformanceSampler(log, () => [{ pid: 123, creationTime: identity, type: 'Browser', memory: { workingSetSize: memory }, cpu: { percentCPUUsage: 0 } } as Electron.ProcessMetric], () => now);
    await s.tick();
    memory = 1400 * 1024;
    now += 60000;
    await s.tick();
    await log.flush();
    const records = (await contents(directory)).trim().split('\n').map(l => JSON.parse(l));
    const samples = records.filter(v => v.kind === 'sample');
    assert.equal(samples[0].processes[0].cpuStatus, 'unavailable');
    assert.equal(samples[1].processes[0].cpuStatus, 'available');
    assert.equal(samples[1].processes[0].cpuSource, 'electron-interval');
    assert.ok(records.findIndex(v => v.kind === 'sample' && v.processes[0].memoryKiB === memory) < records.findIndex(v => v.category === 'growth'));
    identity = 456;
    await s.tick();
    s.stop();
    await log.close();
    const all = (await contents(directory)).trim().split('\n').map(l => JSON.parse(l)).filter(v => v.kind === 'sample');
    assert.equal(all[2].processes[0].cpuStatus, 'unavailable');
});
