import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
export type Role = 'main' | 'renderer' | 'gpu' | 'utility' | 'other-electron' | 'codex' | 'deepseek' | 'workbuddy';
export type Category = 'application' | 'service' | 'renderer' | 'turn' | 'process' | 'growth';
export type Status = 'start' | 'end' | 'failed' | 'unavailable';
export interface ProcessSample {
    pid: number;
    identity: string;
    role: Role;
    source: 'electron-working-set' | 'system-rss';
    memoryKiB?: number;
    cpuPercent?: number;
    cpuSource?: 'electron-interval' | 'ps-percent' | 'unavailable';
}
const roles: Role[] = ['main', 'renderer', 'gpu', 'utility', 'other-electron', 'codex', 'deepseek', 'workbuddy'];
const uuid = /^[a-f0-9-]{36}$/;
const owned = /^performance-\d{13}-[a-f0-9-]{36}\.jsonl$/;
const LIMIT = 20 * 1024 * 1024;
const BUFFER = 512 * 1024;
function finite(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value) && value >= 0; }
export class PerformanceDiagnostics {
    readonly runId = randomUUID();
    #lines: string[] = [];
    #bytes = 0;
    #inflightBytes = 0;
    #dropped = 0;
    #flight?: Promise<void>;
    #closed = false;
    #file?: string;
    #timer?: NodeJS.Timeout;
    #lastWarning = -Infinity;
    #events = 0;
    #eventWindow = 0;
    #lastUrgent = -Infinity;
    constructor(readonly directory: string, readonly metadata: {
        version: string;
        commit?: string;
        platform: string;
    }, readonly now = Date.now, readonly warn: (category: string) => void = (category) => console.warn('[performance]', category), readonly writerLease = () => true) { }
    #warning(error: unknown) {
        if (this.now() - this.#lastWarning < 60000) return;
        this.#lastWarning = this.now();
        const code = (error as NodeJS.ErrnoException)?.code;
        try {
            this.warn(code === 'ENOSPC' ? 'disk-full' : code === 'SLOW_IO' ? 'slow-write'
                : code === 'EACCES' || code === 'EPERM' ? 'permission' : 'storage-unavailable');
        } catch { /* Warning delivery is best effort. */ }
    }
    async start(): Promise<boolean> {
        try {
            if (!this.writerLease()) {
                try {
                    this.warn('writer-busy');
                }
                catch { }
                return false;
            }
            await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
            if (await fs.realpath(this.directory) !== path.resolve(this.directory))
                throw new Error('unsafe-directory');
            await fs.chmod(this.directory, 0o700);
            await this.#rotate(0);
            this.#file = path.join(this.directory, `performance-${this.now()}-${this.runId}.jsonl`);
            const handle = await fs.open(this.#file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
            await handle.close();
            this.#append({
                kind: 'metadata',
                version: /^[\w.+-]{1,40}$/.test(this.metadata.version) ? this.metadata.version : 'unknown',
                commit: /^[a-f0-9]{7,40}$/.test(this.metadata.commit ?? '') ? this.metadata.commit : undefined,
                platform: ['darwin', 'win32', 'linux'].includes(this.metadata.platform) ? this.metadata.platform : 'other'
            });
            if (!this.#closed) {
                this.#timer = setInterval(() => void this.flush(), 300000);
                this.#timer.unref();
            }
            return !this.#closed;
        }
        catch (error) {
            this.#warning(error);
            this.#file = undefined;
            return false;
        }
    }
    #append(record: object) {
        if (this.#closed || !this.#file)
            return;
        const line = JSON.stringify({ at: this.now(), runId: this.runId, ...record }) + '\n';
        const size = Buffer.byteLength(line);
        if (size > 32 * 1024) {
            this.#dropped++;
            return;
        }
        while (this.#bytes + this.#inflightBytes + size > BUFFER - 256 && this.#lines.length) {
            this.#bytes -= Buffer.byteLength(this.#lines.shift()!);
            this.#dropped++;
        }
        if (this.#bytes + this.#inflightBytes + size > BUFFER - 256) {
            this.#dropped++;
            return;
        }
        this.#lines.push(line);
        this.#bytes += size;
    }
    sample(samples: ProcessSample[]) {
        const processes = samples.slice(0, 64).filter(p =>
            Number.isSafeInteger(p.pid) && p.pid > 0 && roles.includes(p.role) &&
            ['electron-working-set', 'system-rss'].includes(p.source) &&
            /^(?:\d{1,20}(?:\.\d{1,6})?|[a-f0-9-]{36})$/.test(p.identity)
        ).map(p => ({
            pid: p.pid, identity: p.identity, role: p.role, source: p.source, unit: 'KiB',
            memoryKiB: finite(p.memoryKiB) ? p.memoryKiB : undefined,
            cpuPercent: finite(p.cpuPercent) ? p.cpuPercent : undefined,
            cpuSource: ['electron-interval', 'ps-percent'].includes(p.cpuSource ?? '') ? p.cpuSource : 'unavailable',
            cpuStatus: finite(p.cpuPercent) ? 'available' : 'unavailable',
            status: finite(p.memoryKiB) ? 'available' : 'unavailable'
        }));
        this.#append({ kind: 'sample', coverage: 'electron-and-registered-codex-only', processes });
    }
    event(category: Category, status: Status, correlation?: string) {
        if (!['application', 'service', 'renderer', 'turn', 'process', 'growth'].includes(category) || !['start', 'end', 'failed', 'unavailable'].includes(status))
            return;
        if (this.now() - this.#eventWindow >= 60000) {
            this.#events = 0;
            this.#eventWindow = this.now();
        }
        if (this.#events++ >= 120) {
            this.#dropped++;
            return;
        }
        this.#append({ kind: 'event', category, status, correlation: uuid.test(correlation ?? '') ? correlation : undefined });
        if ((status === 'failed' || category === 'growth') && this.now() - this.#lastUrgent >= 30000) {
            this.#lastUrgent = this.now();
            void this.flush();
        }
    }
    get bufferedBytes() { return this.#bytes + this.#inflightBytes; }
    get dropped() { return this.#dropped; }
    async #rotate(incoming: number) {
        if (await fs.realpath(this.directory) !== path.resolve(this.directory))
            throw new Error('unsafe-directory');
        const entries = await fs.readdir(this.directory);
        const files: {
            name: string;
            size: number;
            mtime: number;
        }[] = [];
        for (const name of entries) {
            if (!owned.test(name))
                continue;
            const s = await fs.lstat(path.join(this.directory, name));
            if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1)
                throw new Error('unsafe-file');
            files.push({ name, size: s.size, mtime: Number(name.slice(12, 25)) });
        }
        files.sort((a, b) => a.mtime - b.mtime);
        let total = files.reduce((n, f) => n + f.size, 0);
        for (const f of files) {
            if (f.mtime >= this.now() - 7 * 86400000 && total + incoming <= LIMIT)
                continue;
            const target = path.join(this.directory, f.name);
            const s = await fs.lstat(target);
            if (!s.isFile() || s.nlink !== 1 || s.isSymbolicLink())
                throw new Error('unsafe-file');
            await fs.unlink(target);
            total -= f.size;
            if (target === this.#file)
                this.#file = undefined;
        }
    }
    flush(): Promise<void> {
        if (this.#flight)
            return this.#flight;
        if (!this.#file || !this.#lines.length)
            return Promise.resolve();
        const data = JSON.stringify({ kind: 'loss', at: this.now(), runId: this.runId, dropped: this.#dropped }) + '\n' + this.#lines.join('');
        this.#lines = [];
        this.#bytes = 0;
        this.#inflightBytes = Buffer.byteLength(data);
        const slow = setTimeout(() => {
            this.#warning({ code: 'SLOW_IO' });
            this.#dropped += this.#lines.length;
            this.#lines = [];
            this.#bytes = 0;
        }, 2000);
        slow.unref();
        this.#flight = (async () => {
            try {
                await this.#rotate(Buffer.byteLength(data));
                if (!this.#file)
                    this.#file = path.join(this.directory, `performance-${this.now()}-${this.runId}.jsonl`);
                const handle = await fs.open(this.#file, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
                try {
                    const s = await handle.stat();
                    if (!s.isFile() || s.nlink !== 1)
                        throw new Error('unsafe-file');
                    await handle.writeFile(data);
                }
                finally {
                    await handle.close();
                }
            }
            catch (error) {
                this.#dropped += data.split('\n').length - 1;
                this.#warning(error);
            }
            finally {
                clearTimeout(slow);
                this.#inflightBytes = 0;
                this.#flight = undefined;
            }
        })();
        return this.#flight;
    }
    async close(): Promise<void> {
        if (this.#closed) return;
        clearInterval(this.#timer);
        this.event('application', 'end');
        this.#closed = true;
        const flush = (async () => {
            await this.flush();
            if (this.#lines.length) await this.flush();
        })();
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
            flush,
            new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); })
        ]);
        clearTimeout(timer);
    }
}
