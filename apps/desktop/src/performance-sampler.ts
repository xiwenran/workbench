import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PerformanceDiagnostics, ProcessSample, Role } from './performance-diagnostics.js';
const exec = promisify(execFile);
type SystemProcess = {
    pid: number;
    ppid: number;
    started: number;
    rss: number;
    cpu?: number;
};
export async function readRegisteredProcess(pid: number): Promise<SystemProcess | undefined> {
    if (!Number.isSafeInteger(pid) || pid <= 0)
        return;
    try {
        if (process.platform === 'darwin' || process.platform === 'linux') {
            const { stdout } = await exec('/bin/ps', ['-p', String(pid), '-o', 'pid=,ppid=,lstart=,rss=,%cpu='], { timeout: 2000, maxBuffer: 8192, env: { ...process.env, LC_ALL: 'C' } });
            const match = stdout.trim().match(/^(\d+)\s+(\d+)\s+(.+?)\s+(\d+)\s+([\d.]+)$/);
            if (match)
                return { pid: Number(match[1]), ppid: Number(match[2]), started: Date.parse(match[3]), rss: Number(match[4]), cpu: Number(match[5]) };
        }
        else if (process.platform === 'win32') {
            const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$p=Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if($p){[pscustomobject]@{pid=$p.ProcessId;ppid=$p.ParentProcessId;started=([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds();rss=[math]::Floor($p.WorkingSetSize/1024)}|ConvertTo-Json -Compress}`], { timeout: 2000, maxBuffer: 8192, windowsHide: true });
            const value = JSON.parse(stdout);
            if (value.pid === pid)
                return value;
        }
    }
    catch { /* Missing or inaccessible processes are reported as unavailable. */ }
}
export class PerformanceSampler {
    #started: number;
    #denseUntil = 0;
    #lastGrowth = -Infinity;
    #previous = new Map<string, number>();
    #timer?: NodeJS.Timeout;
    #busy = false;
    #stopped = false;
    #seenElectron = new Set<string>();
    #registered = new Map<string, {
        pid: number;
        owner: number;
        role: Role;
        spawned: number;
        started?: number;
    }>();
    constructor(readonly log: PerformanceDiagnostics, readonly metrics: () => Electron.ProcessMetric[], readonly now = Date.now, readonly read = readRegisteredProcess) {
        this.#started = now();
    }
    interval() {
        return this.now() - this.#started < 120000 || this.now() < this.#denseUntil ? 10000 : 60000;
    }
    start() {
        this.log.event('application', 'start');
        void this.tick();
    }
    clearOwner(owner: number) {
        for (const [id, p] of this.#registered) {
            if (p.owner === owner) this.#registered.delete(id);
        }
    }
    receive(raw: unknown, owner: number) {
        try {
            if (!raw || typeof raw !== 'object')
                return;
            const v = raw as Record<string, unknown>;
            if (v.type !== 'performance' || !['codex', 'deepseek', 'workbuddy'].includes(String(v.role)) || typeof v.id !== 'string' || !/^[a-f0-9-]{36}$/.test(v.id))
                return;
            if (v.action === 'register' && Number.isSafeInteger(v.pid) && Number(v.pid) > 0 && typeof v.spawned === 'number' && Math.abs(this.now() - v.spawned) < 30000 && this.#registered.size < 16) {
                this.#registered.set(v.id, { pid: Number(v.pid), owner, role: v.role as Role, spawned: v.spawned });
            }
            else if (v.action === 'exit') {
                if (this.#registered.get(v.id)?.owner === owner)
                    this.#registered.delete(v.id);
            }
            else if (v.action === 'turn' && ['start', 'end', 'failed'].includes(String(v.status)))
                this.log.event('turn', v.status as 'start' | 'end' | 'failed', v.id);
        }
        catch { /* Diagnostics must not interrupt the service channel. */ }
    }
    observe(samples: ProcessSample[]) {
        const groups = new Map<string, {
            ids: string[];
            total: number;
        }>();
        for (const p of samples) {
            if (p.memoryKiB === undefined)
                continue;
            const g = groups.get(p.source) ?? { ids: [], total: 0 };
            g.ids.push(`${p.pid}:${p.identity}`);
            g.total += p.memoryKiB;
            groups.set(p.source, g);
        }
        const next = new Map<string, number>();
        for (const [source, g] of groups) {
            const key = source + g.ids.sort().join(',');
            const old = this.#previous.get(key);
            next.set(key, g.total);
            if (old !== undefined && g.total - old >= 256 * 1024 && g.total >= old * 1.25 && this.now() - this.#lastGrowth >= 600000) {
                this.#lastGrowth = this.now();
                this.#denseUntil = this.now() + 120000;
                this.log.event('growth', 'start');
            }
        }
        this.#previous = next;
    }
    async tick() {
        if (this.#stopped || this.#busy)
            return;
        this.#busy = true;
        try {
            const seen = new Set<string>();
            const electronRoles: Record<string, Role> = { Browser: 'main', Tab: 'renderer', GPU: 'gpu', Utility: 'utility' };
            const samples: ProcessSample[] = this.metrics().slice(0, 48).map(m => {
                const key = `${m.pid}:${m.creationTime}`;
                seen.add(key);
                return {
                    pid: m.pid, identity: String(m.creationTime), role: electronRoles[m.type] ?? 'other-electron',
                    source: 'electron-working-set', memoryKiB: m.memory.workingSetSize,
                    cpuPercent: this.#seenElectron.has(key) ? m.cpu.percentCPUUsage : undefined,
                    cpuSource: 'electron-interval'
                };
            });
            this.#seenElectron = seen;
            for (const [id, p] of this.#registered) {
                const actual = await this.read(p.pid);
                if (this.#stopped)
                    return;
                if (this.#registered.get(id) !== p)
                    continue;
                const valid = actual && actual.pid === p.pid && actual.ppid === p.owner && Number.isFinite(actual.started) && (p.started !== undefined ? actual.started === p.started : Math.abs(actual.started - p.spawned) < 3000);
                if (valid) {
                    p.started = actual.started;
                    // ps percentage semantics follow the platform recorded in metadata.
                    samples.push({ pid: p.pid, identity: id, role: p.role, source: 'system-rss', memoryKiB: actual.rss, cpuPercent: actual.cpu, cpuSource: actual.cpu === undefined ? 'unavailable' : 'ps-percent' });
                }
                else
                    samples.push({ pid: p.pid, identity: id, role: p.role, source: 'system-rss' });
            }
            this.log.sample(samples);
            this.observe(samples);
        }
        catch {
            this.log.event('process', 'unavailable');
        }
        finally {
            this.#busy = false;
            if (!this.#stopped) {
                this.#timer = setTimeout(() => void this.tick(), this.interval());
                this.#timer.unref();
            }
        }
    }
    stop() {
        this.#stopped = true;
        clearTimeout(this.#timer);
        this.#registered.clear();
    }
}
