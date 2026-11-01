import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CodexConversationClient, type CodexPerformanceEvent } from '../src/codex-conversation-client.js';
test('owned spawn/reconnect/turn completion and failures emit only fixed diagnostics', async () => {
    const directory = path.resolve('.tmp/perf-logging-20261101/worker/qa/logs', randomUUID());
    await fs.mkdir(directory, { recursive: true });
    const bin = path.join(directory, 'fake-codex.cjs');
    await fs.writeFile(bin, `#!/usr/bin/env node
let input='';process.stdin.on('data',chunk=>{input+=chunk;let at;while((at=input.indexOf('\\n'))>=0){const msg=JSON.parse(input.slice(0,at));input=input.slice(at+1);if(msg.id===undefined)continue;
if(msg.method==='turn/start'&&msg.params.fail){process.stdout.write(JSON.stringify({id:msg.id,error:{message:'synthetic-private-secret'}})+'\\n');continue;}
process.stdout.write(JSON.stringify({id:msg.id,result:{}})+'\\n');if(msg.method==='turn/start'){process.stdout.write(JSON.stringify({method:'turn/started',params:{threadId:msg.params.threadId,turn:{id:'turn-'+msg.id}}})+'\\n');process.stdout.write(JSON.stringify({method:'turn/completed',params:{threadId:msg.params.threadId,turn:{id:'turn-'+msg.id,status:'completed'},secret:'synthetic-private-secret'}})+'\\n');}}});
`, { mode: 0o755 });
    const client = new CodexConversationClient({ source: 'bundled', executablePath: bin, codexHome: path.join(directory, 'home'), platform: process.platform, arch: process.arch, version: 'fixture' });
    const events: CodexPerformanceEvent[] = [];
    client.performance = e => events.push(e);
    try {
        await client.request('turn/start', { threadId: 'private-thread', input: 'private-chat' }, 2000);
        await new Promise(resolve => setImmediate(resolve));
        await assert.rejects(client.request('turn/start', { threadId: 'private-thread', fail: true }, 2000));
        const first = events.find(e => e.action === 'register')!;
        assert.ok(first.pid);
        assert.ok(first.spawned);
        assert.ok(events.some(e => e.action === 'turn' && e.status === 'start'));
        assert.ok(events.some(e => e.action === 'turn' && e.status === 'end'));
        assert.ok(events.some(e => e.action === 'turn' && e.status === 'failed'));
        await client.restart();
        await client.connect();
        const registers = events.filter(e => e.action === 'register');
        assert.equal(registers.length, 2);
        assert.notEqual(registers[0].id, registers[1].id);
        assert.ok(events.some(e => e.action === 'exit' && e.id === first.id));
        client.performance = () => { throw new Error('diagnostics broken'); };
        await client.request('thread/read', {}, 2000);
    }
    finally {
        client.performance = e => events.push(e);
        await client.dispose();
    }
    assert.ok(!JSON.stringify(events).includes('private'));
    assert.ok(events.some(e => e.action === 'exit'));
    for (const event of events)
        assert.ok(Object.keys(event).every(key => ['action', 'id', 'pid', 'spawned', 'status'].includes(key)));
});
test('connection failure still closes the diagnostic turn and handler errors are isolated', async () => {
    const client = new CodexConversationClient(undefined, { resolveRuntime: async () => { throw new Error('private-secret'); } });
    const events: CodexPerformanceEvent[] = [];
    client.performance = e => events.push(e);
    await assert.rejects(client.request('turn/start', { threadId: 'private-thread' }, 50));
    await client.dispose();
    assert.deepEqual(events.map(e => e.status), ['start', 'failed']);
    assert.ok(!JSON.stringify(events).includes('private'));
});
