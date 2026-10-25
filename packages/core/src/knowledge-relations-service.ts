import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { KnowledgeLibrary, KnowledgeLibraryError, type KnowledgeConnection } from './knowledge-library.js';
import { validateOrdinaryKnowledgeEdit } from './knowledge-page-editor.js';
import { KnowledgeReaderStore } from './knowledge-reader-store.js';
import { verifyEchoPipelineResources } from './echo-content-pipeline.js';

const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const fail = (text: string): never => { throw new KnowledgeLibraryError(text, 'RELATIONS_INVALID'); };
const validPath = (v: unknown): v is string => typeof v === 'string' && !!v && v.length < 1024 && v.endsWith('.md') && !path.isAbsolute(v) && !/[\\\x00-\x1f]/.test(v) && !v.split('/').some(x => !x || x === '.' || x === '..');
export interface KnowledgeRelationsInput { path: string; expectedSourceSha256: string; relatedPaths: string[]; indexPath?: string; l3Candidates?: {targetPath: string; suggestedSection: string; reason: string; risk: string}[] }
export interface KnowledgeRelationSuggestion {
  id: string; level: 'L1' | 'L2' | 'L3' | 'index'; targetPath: string; section: string;
  reason: string; risk: string; originalContent: string; content: string; sourceSha256: string;
  targetLayer: string; attemptedAt?: number; status: 'pending' | 'staging' | 'staged' | 'saved' | 'unknown';
}
export interface KnowledgeRelationsReview { id: string; path: string; createdAt: number; sources: {path: string; sha256: string}[]; suggestions: KnowledgeRelationSuggestion[]; warnings: string[] }
type Stored = { review: KnowledgeRelationsReview; scope: Pick<KnowledgeConnection, 'id' | 'authorizationRevision' | 'activationNonce'> };

// 固定函数集合；stdin 只传选定页的 JSON 字节。上游扫描及追加仅接触一次性镜像。
const BRIDGE = String.raw`
import sys,json,re,tempfile
from pathlib import Path
sys.path.insert(0,str(Path(sys.argv[1])/'scripts'))
from obsidian_relations.weave import suggest_weave,apply_l1_weave,WeavePlan,WeaveLevel,WeaveSuggestion,suggest_l3_compiled_updates,L3CompiledUpdateCandidate
from obsidian_relations.index_update import build_index_update_plan,apply_index_update_plan
p=json.load(sys.stdin); source=p['path']; files=p['files']; rows=[]; warnings=[]
def field(text,name):
 m=re.match(r'^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)',text)
 if not m:return ''
 v=re.search(r'^'+re.escape(name)+r':\s*[\x22\x27]?([^\r\n\x22\x27]+)',m[1],re.M)
 return v[1].strip() if v else ''
def links(text,key):
 front=re.match(r'^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)',text)
 if not front:return []
 section=re.search(r'^related:\s*\n((?:[ \t]+[^\n]*\n?)*)',front[1],re.M)
 if not section:return []
 block=re.search(r'^  '+key+r':[^\n]*(?:\n(?:    .*|\s*))*(?=\n  \S|$)',section[1],re.M)
 if not block:return []
 found=[]
 for raw in re.findall(r'\[\[([^\]]+)\]\]',block[0]):
  target=raw.split('|')[0].split('#')[0].strip(); target=target if target.endswith('.md') else target+'.md'
  if target in files:found.append(target)
 return found
shape=field(files[source],'asset_shape') or field(files[source],'obsidian_layer')
with tempfile.TemporaryDirectory(prefix='workbench-relations-') as folder:
 root=Path(folder)
 for name,text in files.items():
  target=root/name;target.parent.mkdir(parents=True,exist_ok=True);target.write_text(text,encoding='utf-8')
 def row(level,target,section,reason,risk,after):
  if after!=files[target]:rows.append(dict(level=level,targetPath=target,section=section,reason=reason,risk=risk,content=after))
 explicit={k:links(files[source],k) for k in ['topics','drafts','published','sources','projects','decisions']}
 plan=suggest_weave(asset_shape=shape,obsidian_file=source,vault_path=root,**{'related_'+k:v for k,v in explicit.items()})
 for target in p.get('relatedPaths',[]):
  if target!=source and not any(s.from_file==target for s in plan.suggestions):
   plan.suggestions.append(WeaveSuggestion(WeaveLevel.L2,target,source,'backlinks','本人选择此页作为本次关联候选；具体关系仍需核对。',False))
 seen=set()
 for s in plan.suggestions:
  target=s.to_file if s.relation_key=='decisions' else s.from_file
  if target not in files:continue
  # 按页层级识别 compiled，不依赖制作电脑的个人目录。
  compiled=field(files[target],'obsidian_layer')=='compiled'
  if s.relation_key=='compiled_backlinks' and not compiled:
   s.level=WeaveLevel.L2;s.relation_key='backlinks'
  key=(target,s.level.value,s.relation_key)
  if key in seen:continue
  seen.add(key); t=root/target; t.write_text(files[target],encoding='utf-8')
  if compiled or s.level==WeaveLevel.L3:
   warnings.append('涉及跨层判断：'+target+'。请在审阅区补充目标段落、理由和风险，再生成 L3 建议。')
  elif s.level==WeaveLevel.L1:
   apply_l1_weave(WeavePlan([s]),vault_path=root)
   row('L1',target,'往回织 L1 关联',s.description,'仅补充显式资产链条关联；保存前核对目标与来源。',t.read_text(encoding='utf-8'))
  else:
   block=f'- related.{s.relation_key}: [[{s.to_file}]]（{s.description}）'
   if block not in files[target]:row('L2',target,'往回织 L2 关联',s.description,'同主题或引用不等于同一资产链条，需要逐条确认。',files[target].rstrip()+'\n\n## 往回织 L2 关联\n\n'+block+'\n')
 for candidate in p.get('l3Candidates',[]):
  target=candidate['targetPath']
  known=suggest_l3_compiled_updates(source_file=source,candidates=[L3CompiledUpdateCandidate(target,candidate['suggestedSection'],candidate['reason'],candidate['risk'])]).suggestions[0]
  block=f'- 来源: [[{known.source_file}]]\n  建议改段: {known.suggested_section}\n  理由: {known.reason}\n  风险: {known.risk}'
  if block not in files[target]:row('L3',target,known.suggested_section,known.reason,known.risk,files[target]+('' if files[target].endswith('\n') else '\n')+'\n## 往回织 L3 更新\n\n'+block+'\n')
 index=p.get('indexPath')
 if index:
  plan=build_index_update_plan(asset_shape=shape,title=field(files[source],'title') or Path(source).stem,candidate_target=source,obsidian_file=source)
  if not plan.entries:warnings.append('当前资料未声明可识别的资产形态，未生成索引项。')
  if plan.entries:
   # 语义与追加算法复用上游；索引目标由本人选择现有页，不沿用个人目录映射。
   entry=plan.entries[0];entry.index_page=index;plan.entries=[entry]
   (root/index).write_text(files[index],encoding='utf-8')
   apply_index_update_plan(plan,vault_path=root,confirmed_by_user=True)
   row('index',index,entry.section,'将当前资料加入本人选定的现有索引页。','请核对所选页面确实用于此类资料索引。',(root/index).read_text(encoding='utf-8'))
 print(json.dumps(dict(rows=rows,warnings=warnings),ensure_ascii=False))
`;

export class KnowledgeRelationsService {
  private queue: Promise<unknown> = Promise.resolve();
  private root: string;
  constructor(private library: KnowledgeLibrary, private reader: KnowledgeReaderStore, appData: string, private resources: string, private python: string | null, private assertRuntime: () => Promise<void> = async () => {}) { this.root = path.join(appData, 'knowledge-relations'); }
  private exclusive<T>(fn: () => Promise<T>) { const next = this.queue.then(fn); this.queue = next.catch(() => undefined); return next; }
  private async connection(scope?: Stored['scope']) {
    const {connection, health} = await this.library.status();
    if (!connection?.enabled || !health.ok || scope && (connection.id !== scope.id || connection.authorizationRevision !== scope.authorizationRevision || connection.activationNonce !== scope.activationNonce)) return fail('知识库授权已变化，请重新生成关系建议');
    await this.library.assertConnection(connection); return connection;
  }
  private file(id: unknown) { if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) return fail('请选择已有关系审阅'); return path.join(this.root, `${id}.json`); }
  private async ready() { await fs.mkdir(this.root, {recursive: true, mode: 0o700}); if (await fs.realpath(this.root) !== this.root) fail('关系审阅目录不能包含链接'); }
  private async write(value: Stored) { const file = this.file(value.review.id), temporary = path.join(this.root, `${randomUUID()}.tmp`); await fs.writeFile(temporary, JSON.stringify(value), {flag:'wx', mode:0o600}); await fs.rename(temporary,file); }
  private async load(id: unknown): Promise<Stored> { const file = this.file(id), stat = await fs.lstat(file); if (!stat.isFile() || stat.nlink !== 1 || await fs.realpath(file) !== file || stat.size > 8 * 1024 * 1024) fail('关系审阅记录无效'); return JSON.parse(await fs.readFile(file,'utf8')); }
  private async run(input: unknown): Promise<{ rows: Omit<KnowledgeRelationSuggestion,'id'|'originalContent'|'sourceSha256'|'status'|'targetLayer'>[]; warnings: string[] }> {
    await this.assertRuntime(); await verifyEchoPipelineResources(this.resources);
    if (!this.python || !path.isAbsolute(this.python)) return fail('关系维护缺少随包 Python');
    const raw = await new Promise<string>((resolve,reject) => {
      const child = spawn(this.python!, ['-I','-B','-c',BRIDGE,this.resources], {env:{...process.env,PYTHONNOUSERSITE:'1'},windowsHide:true,stdio:['pipe','pipe','pipe']});
      let stdout='', stderr='', settled=false;
      const finish = (error?: Error) => { if (settled) return; settled=true; clearTimeout(timer); error ? reject(error) : resolve(stdout); };
      const timer=setTimeout(()=>{child.kill();finish(new Error('关系建议生成超时'));},30_000);
      child.stdout.on('data', chunk=>{stdout+=chunk;if(Buffer.byteLength(stdout)>4*1024*1024){child.kill();finish(new Error('关系建议结果过大'));}});
      child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-4000);});child.on('error',finish);child.on('close',code=>finish(code===0?undefined:new Error(`关系建议生成失败：${stderr.split('\n').filter(Boolean).slice(-1)[0]||code}`)));
      child.stdin.on('error',error=>{if((error as NodeJS.ErrnoException).code!=='EPIPE')finish(error);}); child.stdin.end(JSON.stringify(input));
    }); return JSON.parse(raw);
  }
  prepare(input: unknown) { return this.exclusive(async () => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('请选择当前知识页');
    const p=input as KnowledgeRelationsInput;
    if(Object.keys(p).some(k=>!['path','expectedSourceSha256','relatedPaths','indexPath','l3Candidates'].includes(k)) || !validPath(p.path) || !/^[a-f0-9]{64}$/.test(p.expectedSourceSha256) || !Array.isArray(p.relatedPaths) || p.relatedPaths.length>10 || p.relatedPaths.some(v=>!validPath(v)) || p.indexPath!==undefined&&!validPath(p.indexPath)) return fail('关系建议只接受本人选定的现有知识页');
    if (p.l3Candidates !== undefined && (!Array.isArray(p.l3Candidates) || p.l3Candidates.length > 3 || p.l3Candidates.some(c => !c || Object.keys(c).sort().join(',') !== 'reason,risk,suggestedSection,targetPath' || !validPath(c.targetPath) || [c.suggestedSection,c.reason,c.risk].some(v => typeof v !== 'string' || !v.trim() || v.length > 2000 || /[\r\n\x00]/.test(v))))) return fail('L3 需要目标页、建议改段、理由和风险，每次最多三条');
    const connection=await this.connection(), files: Record<string,string>={}, sources: KnowledgeRelationsReview['sources']=[];
    for(const target of new Set([p.path,...p.relatedPaths,...(p.indexPath?[p.indexPath]:[]),...(p.l3Candidates??[]).map(c=>c.targetPath)])) {
      const snapshot=await this.library.snapshotAppendTarget(target,connection), sha256=hash(snapshot.bytes);
      if(target===p.path&&sha256!==p.expectedSourceSha256) return fail('当前资料已变化，请刷新后重新生成建议');
      files[target]=snapshot.content;sources.push({path:target,sha256});
    }
    if(Buffer.byteLength(JSON.stringify(files))>1024*1024) return fail('选定资料过大，请减少本次选择');
    const output=await this.run({path:p.path,files,relatedPaths:p.relatedPaths,indexPath:p.indexPath,l3Candidates:p.l3Candidates??[]});
    await this.library.assertConnection(connection); await this.ready();
    const suggestions=output.rows.map(row=>{
      if(!validPath(row.targetPath)||files[row.targetPath]===undefined||!['L1','L2','L3','index'].includes(row.level)||!row.content.startsWith(files[row.targetPath]!.trimEnd())||Buffer.byteLength(row.content)>1024*1024) return fail('关系建议与实际来源不一致');
      validateOrdinaryKnowledgeEdit(files[row.targetPath]!, row.content);
      const front = files[row.targetPath]!.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
      const targetLayer = front?.match(/^obsidian_layer:\s*["']?([A-Za-z_]+)/m)?.[1] ?? 'unknown';
      return {...row,targetLayer,id:randomUUID(),originalContent:files[row.targetPath]!,sourceSha256:hash(files[row.targetPath]!),status:'pending' as const};
    });
    const review: KnowledgeRelationsReview={id:randomUUID(),path:p.path,createdAt:Date.now(),sources,suggestions,warnings:output.warnings};
    await this.write({review,scope:{id:connection.id,authorizationRevision:connection.authorizationRevision,activationNonce:connection.activationNonce}});return review;
  }); }
  status(input: unknown) { return this.exclusive(async()=>{
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).join(',')!=='reviewId')return fail('请选择关系审阅');
    const stored=await this.load((input as {reviewId:unknown}).reviewId); await this.connection(stored.scope);
    for(const row of stored.review.suggestions.filter(s=>s.status!=='pending')) {
      const snapshot=await this.reader.snapshot(row.targetPath);
      if(snapshot.document.sha256===hash(row.content))row.status='saved';
      else if(snapshot.document.sha256===row.sourceSha256&&snapshot.state.draft?.content===row.content)row.status='staged';
      else row.status='unknown';
    }
    await this.write(stored);return stored.review;
  }); }
  stage(input: unknown) { return this.exclusive(async()=>{
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).sort().join(',')!=='reviewId,suggestionId')return fail('请选择一条已审阅的建议');
    const p=input as {reviewId:string;suggestionId:string}, stored=await this.load(p.reviewId), connection=await this.connection(stored.scope), row=stored.review.suggestions.find(s=>s.id===p.suggestionId);
    if(!row)return fail('关系建议不存在');
    if(Date.now()-stored.review.createdAt>30*60_000)return fail('关系建议已过期，请重新生成');
    if(row.status!=='pending') {
      const current=await this.reader.snapshot(row.targetPath);
      if(current.document.sha256===hash(row.content)){row.status='saved';await this.write(stored);return {path:row.targetPath,status:row.status};}
      if(current.document.sha256===row.sourceSha256&&current.state.draft?.content===row.content){row.status='staged';await this.write(stored);return {path:row.targetPath,status:row.status};}
      return fail('上次交接结果需要核对，请打开原审阅记录；本次不会重复载入');
    }
    for(const source of stored.review.sources)if(hash((await this.library.snapshotAppendTarget(source.path,connection)).bytes)!==source.sha256)return fail('来源正文已变化，请重新生成关系建议');
    if (row.level === 'L3') {
      let count = 0; const day = new Date().toISOString().slice(0,10);
      for (const file of await fs.readdir(this.root)) if (/^[a-f0-9-]{36}\.json$/.test(file)) {
        const prior = await this.load(file.slice(0,-5));
        if (prior.scope.id === stored.scope.id && prior.review.suggestions.some(s => s.attemptedAt && new Date(s.attemptedAt).toISOString().slice(0,10) === day)) count += prior.review.suggestions.filter(s => s.level === 'L3' && s.status !== 'pending' && s.attemptedAt && new Date(s.attemptedAt).toISOString().slice(0,10) === day).length;
      }
      if (count >= 3) return fail('L3 每日最多三条，请先核对已有审阅记录');
    }
    row.status='staging';row.attemptedAt=Date.now();await this.write(stored);
    try {
      await this.reader.stagePipelineDraft(row.targetPath,row.sourceSha256,row.content,stored.scope);
      const readback=await this.reader.snapshot(row.targetPath);
      if(readback.state.draft?.content!==row.content||readback.state.draft.baseSha256!==row.sourceSha256)throw new Error('关系草稿读回不一致');
      row.status='staged';await this.write(stored);return {path:row.targetPath,status:row.status};
    } catch(error) {row.status='unknown';await this.write(stored);throw error;}
  }); }
}
