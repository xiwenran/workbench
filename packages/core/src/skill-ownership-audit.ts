import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { NativeSkill, SkillOwnershipAudit } from './conversation-types.js';

const relative = 'config/skill-end-registry.yml';
const limit = 256 * 1024;
const parser = String.raw`
import sys,json,re,yaml
try:
 text=sys.stdin.read()
 if any(isinstance(t,(yaml.tokens.AliasToken,yaml.tokens.AnchorToken)) for t in yaml.scan(text)): raise ValueError()
 class Unique(yaml.SafeLoader): pass
 def mapping(loader,node):
  result={}
  for k,v in node.value:
   key=loader.construct_object(k)
   if not isinstance(key,str) or key in result: raise ValueError()
   result[key]=loader.construct_object(v)
  return result
 Unique.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG,mapping)
 value=yaml.load(text,Loader=Unique)
 if not isinstance(value,dict) or type(value.get('version')) is not int or value['version']!=1 or not isinstance(value.get('skills'),list) or len(value['skills'])>512: raise ValueError()
 rows=[]; seen=set()
 for row in value['skills']:
  if not isinstance(row,dict) or not isinstance(row.get('name'),str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}',row['name']) or row['name'] in seen: raise ValueError()
  ends=row.get('ends')
  if not isinstance(ends,list) or any(not isinstance(e,str) or e not in ('claude','codex','grok') for e in ends) or len(set(ends))!=len(ends): raise ValueError()
  seen.add(row['name']); rows.append({'name':row['name'],'ends':ends})
 print(json.dumps(rows))
except Exception:
 sys.exit(2)
`;
function parse(python: string, text: string): Promise<Array<{name: string; ends: string[]}>> {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I', '-B', '-c', parser], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let output = ''; let oversized = false;
    const timer = setTimeout(() => child.kill(), 10_000);
    child.stdout.on('data', chunk => { output += String(chunk); if (output.length > limit) { oversized = true; child.kill(); } });
    child.stdin.on('error', () => {});
    child.on('error', () => { clearTimeout(timer); reject(new Error('随包解析器不可用')); });
    child.on('close', code => { clearTimeout(timer); if (code !== 0 || oversized) reject(new Error('声明格式无效或解析器不可用')); else { try { resolve(JSON.parse(output)); } catch { reject(new Error('声明解析结果无效')); } } });
    child.stdin.end(text);
  });
}
async function readRegistry(root: string) {
  if (!path.isAbsolute(root) || path.resolve(root) !== root || root.includes('\0') || root.split(/[\\/]/).some(p => /^(?:\.git|\.ssh|\.env.*)$|credentials|secrets|\.(key|pem)$/i.test(p))) throw new Error('来源路径无效');
  const file = path.join(root, relative);
  if (await fs.realpath(root) !== root || await fs.realpath(file) !== file) throw new Error('来源包含链接');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > limit) throw new Error('声明不是限额内普通文件');
    const buffer = Buffer.alloc(limit + 1); let size = 0;
    while (size < buffer.length) { const read = await handle.read(buffer, size, buffer.length - size, null); if (!read.bytesRead) break; size += read.bytesRead; }
    const after = await handle.stat(), live = await fs.lstat(file);
    if (size !== before.size || size > limit || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.dev !== live.dev || after.ino !== live.ino || await fs.realpath(file) !== file) throw new Error('声明读取期间变化');
    const bytes = buffer.subarray(0, size);
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), sha256: createHash('sha256').update(bytes).digest('hex'), fileIdentity: `${after.dev}:${after.ino}` };
  } finally { await handle.close(); }
}

/** 仅核对用户已连接来源中的固定声明与实际 inventory，不扫描声明中的路径。 */
export class SkillOwnershipAuditor {
  constructor(private readonly sourceRoot: () => Promise<string>, private readonly python: string | null, private readonly assertRuntime: () => Promise<void> = async () => {}) {}
  async audit(skills: NativeSkill[]): Promise<SkillOwnershipAudit> {
    const base = { currentEnd: 'codex' as const, sourceFile: relative, candidates: [] };
    let root: string;
    try { root = await this.sourceRoot(); }
    catch (error) { return { ...base, state: (error as {code?: string}).code === 'MAINTENANCE_NOT_CONFIGURED' ? 'not_connected' : 'unavailable', reason: '尚未连接或无法核验规则维护来源，请在现有来源设置中检查连接。' }; }
    try {
      const source = await readRegistry(root);
      if (!this.python || !path.isAbsolute(this.python)) throw new Error('随包解析器不可用');
      await this.assertRuntime();
      const rows = await parse(this.python, source.text);
      const fresh = await readRegistry(root);
      if (await this.sourceRoot() !== root || fresh.sha256 !== source.sha256 || fresh.fileIdentity !== source.fileIdentity) throw new Error('来源读取后变化');
      const declarations = new Map(rows.map(row => [row.name, row.ends]));
      const names = new Set([...declarations.keys(), ...skills.map(skill => skill.name)]);
      const candidates: SkillOwnershipAudit['candidates'] = [...names].map(name => {
        const actual = skills.filter(skill => skill.name === name), ends = declarations.get(name);
        const sources = actual.map(skill => ({ path: skill.path, enabled: skill.enabled, identity: skill.identity?.status ?? 'unchecked' }));
        const identities = actual.flatMap(skill => skill.identity?.status === 'checked' ? [skill.identity.sourceKey] : []);
        const conflict = new Set(identities).size > 1;
        const state = conflict ? 'source_conflict' : actual.some(skill => skill.identity?.status !== 'checked') ? 'unverified' : actual.length > 1 ? 'duplicate_source' : !ends ? 'undeclared' : !actual.length ? 'not_discovered' : ends.includes('codex') ? 'supported' : 'other_end';
        const reasons = { duplicate_source: '多个入口指向同一实际技能来源，请复用现有入口并核对登记。', source_conflict: '同名技能指向不同实际来源，请先核对来源再选择。', unverified: '实际技能来源未核验，暂不能判断声明是否一致。', undeclared: '声明未登记该技能；第三方技能可能无需登记，请核对来源。', not_discovered: '声明已有登记，当前项目未发现实际技能；请检查已有技能位置后登记。', supported: '声明支持当前端；实际启停与工具使用条件分别核对。', other_end: '声明未支持当前端；请核对来源后按需使用现有启停操作。' };
        return { name, state, ...(ends ? { declaredEnds: ends } : {}), sources, reason: reasons[state] };
      });
      return { ...base, state: 'checked', reason: '已核对声明与当前项目实际清单，未改变技能配置。', sha256: source.sha256, fileIdentity: source.fileIdentity, candidates };
    } catch (error) {
      return { ...base, state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable', reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? '已连接来源缺少技能端归属声明文件。' : '声明或随包解析器未通过安全核验，请检查来源文件与应用运行资源。' };
    }
  }
}
