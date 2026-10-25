import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

export const CAPTURE_TYPE_FILES = ['scripts/obsidian_capture/types.yml', 'scripts/obsidian_capture/capture.py', '.agents/skills/obsidian-capture/SKILL.md'] as const;
export const CAPTURE_RENDERER_SHA256 = '94374734d300aaf349a1c306a667dce5a69f310db8e54677eae8fb2f9e877703';
const knownCaptureSha256 = '6e4542b5381b0f1f15515b355d1cda1dda737996c9ff327b8862d64386cddfc2';
const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export interface CaptureTypeAudit {
  state: 'consistent' | 'needs_review' | 'invalid' | 'missing' | 'unavailable' | 'not_connected';
  reason: string; root?: string; sourceSha256: Record<string, string>; runtimeDifferences: string[]; runtimeSha256: Record<string, string>;
  codeVersion: 'known' | 'requires_release_validation' | 'unchecked'; issues: string[];
  rendererSha256: string; documentationCandidate?: { file: string; beforeSha256: string; afterSha256: string; content: string; patch: { before: string; after: string } };
  handoffPrompt?: string;
}
export interface CaptureTypeDependencies { python: string | null; assertRuntime(): Promise<void>; runtimeSourceRoot?: string }
const validator = String.raw`
import ast,json,re,sys,yaml
CONTRACT = {"TYPES_YML_PATH": "Assign(targets=[Name(id='TYPES_YML_PATH', ctx=Store())], value=BinOp(left=Attribute(value=Call(func=Attribute(value=Call(func=Name(id='Path', ctx=Load()), args=[Name(id='__file__', ctx=Load())]), attr='resolve', ctx=Load())), attr='parent', ctx=Load()), op=Div(), right=Constant(value='types.yml')))", "load_types": "FunctionDef(name='load_types', args=arguments(args=[arg(arg='path', annotation=BinOp(left=BinOp(left=Name(id='str', ctx=Load()), op=BitOr(), right=Name(id='Path', ctx=Load())), op=BitOr(), right=Constant(value=None)))], defaults=[Constant(value=None)]), body=[Expr(value=Constant(value='\u8bfb\u53d6 types.yml\uff08\u8bb0\u5f55\u7c7b\u578b\u552f\u4e00\u771f\u76f8\u6e90\uff09\uff0c\u8fd4\u56de\u89c4\u8303\u5316\u540e\u7684\u7c7b\u578b\u6761\u76ee\u5217\u8868\u3002\\n\\n    \u6bcf\u4e2a\u6761\u76ee\u81f3\u5c11\u542b route / script_type\uff08\u7f3a\u7701\u7b49\u4e8e route\uff09/ flow / target\uff0c\\n    \u53ef\u9009 write_mode / needs_category / note\u3002\u7f3a\u5931 PyYAML \u65f6\u5728\u6a21\u5757\u5bfc\u5165\u9636\u6bb5\\n    \u5df2\u7ecf raise\uff0c\u8fd9\u91cc\u4e0d\u518d\u515c\u5e95\u9ed8\u8ba4\u503c\u3002\\n    ')), Assign(targets=[Name(id='types_path', ctx=Store())], value=IfExp(test=Name(id='path', ctx=Load()), body=Call(func=Attribute(value=Call(func=Name(id='Path', ctx=Load()), args=[Name(id='path', ctx=Load())]), attr='expanduser', ctx=Load())), orelse=Name(id='TYPES_YML_PATH', ctx=Load()))), Assign(targets=[Name(id='raw', ctx=Store())], value=Call(func=Attribute(value=Name(id='types_path', ctx=Load()), attr='read_text', ctx=Load()), keywords=[keyword(arg='encoding', value=Constant(value='utf-8'))])), Assign(targets=[Name(id='data', ctx=Store())], value=BoolOp(op=Or(), values=[Call(func=Attribute(value=Name(id='yaml', ctx=Load()), attr='safe_load', ctx=Load()), args=[Name(id='raw', ctx=Load())]), Dict()])), Assign(targets=[Name(id='entries', ctx=Store())], value=BoolOp(op=Or(), values=[Call(func=Attribute(value=Name(id='data', ctx=Load()), attr='get', ctx=Load()), args=[Constant(value='types')]), List(ctx=Load())])), AnnAssign(target=Name(id='normalized', ctx=Store()), annotation=Subscript(value=Name(id='list', ctx=Load()), slice=Subscript(value=Name(id='dict', ctx=Load()), slice=Tuple(elts=[Name(id='str', ctx=Load()), Name(id='Any', ctx=Load())], ctx=Load()), ctx=Load()), ctx=Load()), value=List(ctx=Load()), simple=1), For(target=Name(id='entry', ctx=Store()), iter=Name(id='entries', ctx=Load()), body=[Assign(targets=[Name(id='route', ctx=Store())], value=Subscript(value=Name(id='entry', ctx=Load()), slice=Constant(value='route'), ctx=Load())), Expr(value=Call(func=Attribute(value=Name(id='normalized', ctx=Load()), attr='append', ctx=Load()), args=[Dict(keys=[Constant(value='route'), Constant(value='script_type'), Constant(value='flow'), Constant(value='target'), Constant(value='write_mode'), Constant(value='needs_category'), Constant(value='note')], values=[Name(id='route', ctx=Load()), Call(func=Attribute(value=Name(id='entry', ctx=Load()), attr='get', ctx=Load()), args=[Constant(value='script_type'), Name(id='route', ctx=Load())]), Subscript(value=Name(id='entry', ctx=Load()), slice=Constant(value='flow'), ctx=Load()), Call(func=Attribute(value=Name(id='entry', ctx=Load()), attr='get', ctx=Load()), args=[Constant(value='target'), Constant(value='')]), Call(func=Attribute(value=Name(id='entry', ctx=Load()), attr='get', ctx=Load()), args=[Constant(value='write_mode'), Constant(value='')]), Call(func=Name(id='bool', ctx=Load()), args=[Call(func=Attribute(value=Name(id='entry', ctx=Load()), attr='get', ctx=Load()), args=[Constant(value='needs_category'), Constant(value=False)])]), Call(func=Attribute(value=Name(id='entry', ctx=Load()), attr='get', ctx=Load()), args=[Constant(value='note'), Constant(value='')])])]))]), Return(value=Name(id='normalized', ctx=Load()))], returns=Subscript(value=Name(id='list', ctx=Load()), slice=Subscript(value=Name(id='dict', ctx=Load()), slice=Tuple(elts=[Name(id='str', ctx=Load()), Name(id='Any', ctx=Load())], ctx=Load()), ctx=Load()), ctx=Load()))", "_TYPE_ENTRIES": "AnnAssign(target=Name(id='_TYPE_ENTRIES', ctx=Store()), annotation=Subscript(value=Name(id='list', ctx=Load()), slice=Subscript(value=Name(id='dict', ctx=Load()), slice=Tuple(elts=[Name(id='str', ctx=Load()), Name(id='Any', ctx=Load())], ctx=Load()), ctx=Load()), ctx=Load()), value=Call(func=Name(id='load_types', ctx=Load())), simple=1)", "TYPE_TO_DIR": "Assign(targets=[Name(id='TYPE_TO_DIR', ctx=Store())], value=DictComp(key=Subscript(value=Name(id='entry', ctx=Load()), slice=Constant(value='script_type'), ctx=Load()), value=Subscript(value=Name(id='entry', ctx=Load()), slice=Constant(value='target'), ctx=Load()), generators=[comprehension(target=Name(id='entry', ctx=Store()), iter=Name(id='_TYPE_ENTRIES', ctx=Load()), ifs=[Compare(left=Subscript(value=Name(id='entry', ctx=Load()), slice=Constant(value='flow'), ctx=Load()), ops=[Eq()], comparators=[Constant(value='plan')])], is_async=0)]))", "TARGET_BY_TYPE": "Assign(targets=[Name(id='TARGET_BY_TYPE', ctx=Store())], value=DictComp(key=Subscript(value=Name(id='entry', ctx=Load()), slice=Constant(value='script_type'), ctx=Load()), value=Subscript(value=Name(id='entry', ctx=Load()), slice=Constant(value='target'), ctx=Load()), generators=[comprehension(target=Name(id='entry', ctx=Store()), iter=Name(id='_TYPE_ENTRIES', ctx=Load()), is_async=0)]))", "FLOW_BY_TYPE": "Assign(targets=[Name(id='FLOW_BY_TYPE', ctx=Store())], value=DictComp(key=Subscript(value=Name(id='entry', ctx=Load()), slice=Constant(value='script_type'), ctx=Load()), value=Subscript(value=Name(id='entry', ctx=Load()), slice=Constant(value='flow'), ctx=Load()), generators=[comprehension(target=Name(id='entry', ctx=Store()), iter=Name(id='_TYPE_ENTRIES', ctx=Load()), is_async=0)]))", "ROUTE_TO_SCRIPT_TYPE": "Assign(targets=[Name(id='ROUTE_TO_SCRIPT_TYPE', ctx=Store())], value=DictComp(key=Subscript(value=Name(id='entry', ctx=Load()), slice=Constant(value='route'), ctx=Load()), value=Subscript(value=Name(id='entry', ctx=Load()), slice=Constant(value='script_type'), ctx=Load()), generators=[comprehension(target=Name(id='entry', ctx=Store()), iter=Name(id='_TYPE_ENTRIES', ctx=Load()), is_async=0)]))", "SUPPORTED_RECORD_TYPES": "AnnAssign(target=Name(id='SUPPORTED_RECORD_TYPES', ctx=Store()), annotation=Subscript(value=Name(id='frozenset', ctx=Load()), slice=Name(id='str', ctx=Load()), ctx=Load()), value=Call(func=Name(id='frozenset', ctx=Load()), args=[BinOp(left=SetComp(elt=Subscript(value=Name(id='entry', ctx=Load()), slice=Constant(value='script_type'), ctx=Load()), generators=[comprehension(target=Name(id='entry', ctx=Store()), iter=Name(id='_TYPE_ENTRIES', ctx=Load()), is_async=0)]), op=BitOr(), right=Set(elts=[Constant(value='note')]))]), simple=1)"}
def named(n):
 if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef)): return n.name
 if isinstance(n,ast.Assign) and len(n.targets)==1 and isinstance(n.targets[0],ast.Name): return n.targets[0].id
 if isinstance(n,ast.AnnAssign) and isinstance(n.target,ast.Name): return n.target.id
try:
 data=json.load(sys.stdin); raw=data['yaml']
 if any(isinstance(t,(yaml.tokens.AliasToken,yaml.tokens.AnchorToken)) for t in yaml.scan(raw)): raise ValueError('类型定义含 YAML 别名或锚点')
 class Unique(yaml.SafeLoader): pass
 def mapping(loader,node):
  result={}
  for k,v in node.value:
   key=loader.construct_object(k)
   if not isinstance(key,str) or key in result: raise ValueError('YAML 字段重复或无效')
   result[key]=loader.construct_object(v)
  return result
 Unique.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG,mapping)
 table=yaml.load(raw,Loader=Unique)
 if not isinstance(table,dict) or set(table)!={'types'} or not isinstance(table['types'],list) or not 0<len(table['types'])<=256: raise ValueError('types 须为非空列表')
 seen=set(); scripts=set(); lines=['| 类型（route） | 脚本 type（'+chr(96)+'--type'+chr(96)+' 实际值） | 流程 | 写入目标 |','|------|------|------|------|']
 for e in table['types']:
  if not isinstance(e,dict) or not {'route','flow','target'}<=set(e) or set(e)-{'route','script_type','flow','target','write_mode','needs_category','note'}: raise ValueError('类型字段缺失或未知')
  route=e['route']; script=e.get('script_type',route); flow=e['flow']; target=e['target']; mode=e.get('write_mode','')
  if any(not isinstance(x,str) or not re.fullmatch('[a-z][a-z0-9-]{0,63}',x) for x in [route,script]) or route in seen or script in scripts: raise ValueError('路由或脚本别名重复／无效')
  seen.add(route); scripts.add(script)
  if flow not in ('plan','dry-run') or mode not in ('','create','append','update-line','replace_zone'): raise ValueError('流程或写入方式无效')
  if not isinstance(target,str) or not target or target.startswith(('/','~','\\')) or '\\' in target or ':' in target or any(v in ('','..','.') or v.startswith('.') for v in target.split('/')) or any(c in target for c in '\n\r|'+chr(96)): raise ValueError('目标须为安全相对路径')
  if any(ord(c)<32 for c in target): raise ValueError('目标路径含控制字符')
  if (flow=='plan' and mode not in ('','create')) or (flow=='dry-run' and mode=='create'): raise ValueError('流程与写入方式互相矛盾')
  if flow=='dry-run' and not target.endswith('.md'): raise ValueError('dry-run 目标须为 Markdown 文件')
  if 'needs_category' in e and type(e['needs_category']) is not bool: raise ValueError('分类字段须为布尔值')
  note=e.get('note','')
  if not isinstance(note,str) or any(c in note for c in '\n\r|'+chr(96)): raise ValueError('备注格式无效')
  if e.get('needs_category'): target+='/{中文分类}'
  if mode=='append' and not target.endswith('.md'): target+='/…（追加）'
  cell=chr(96)+target+chr(96)+(('（'+note+'）') if note else '')
  label={'plan':'plan（概念召回新建页）','dry-run':'dry-run（更新协议改已有文件）'}[flow]
  lines.append('| '+route+' | '+chr(96)+script+chr(96)+' | '+label+' | '+cell+' |')
 tree=ast.parse(data['code']); observed={}; duplicates=False
 for n in tree.body:
  name=named(n)
  if name in CONTRACT:
   if name in observed: duplicates=True
   observed[name]=ast.dump(n,include_attributes=False)
 mechanism=(not duplicates and observed==CONTRACT)
 md=data['skill']; rows=md.splitlines(); start=[i for i,s in enumerate(rows) if s.strip()=='<!-- types-table:start -->']; end=[i for i,s in enumerate(rows) if s.strip()=='<!-- types-table:end -->']
 if len(start)!=1 or len(end)!=1 or start[0]>=end[0]: raise ValueError('说明书生成区锚点缺失、重复或顺序错误')
 block='\n'.join(lines); changed='\n'.join(rows[start[0]+1:end[0]]).strip()!=block.strip()
 replacement='\n'.join(rows[:start[0]+1]+lines+rows[end[0]:])+'\n'
 print(json.dumps({'mechanism':mechanism,'documentationChanged':changed,'candidate':replacement if changed else None,'beforeBlock':'\n'.join(rows[start[0]+1:end[0]]),'afterBlock':block}))
except Exception as e:
 print(json.dumps({'error':'类型静态核对失败：'+str(e)[:300]}))
`;
async function read(root: string, relative: string) {
  const file = path.join(root, relative);
  if (!path.isAbsolute(root) || path.resolve(root) !== root || await fs.realpath(root) !== root || await fs.realpath(file) !== file) throw new Error('来源路径包含链接或不规范');
  const h = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = await h.stat();
    if (!before.isFile() || before.size > 1024 * 1024) throw new Error('来源须为 1 MiB 内普通文件');
    const buffer = Buffer.alloc(1024 * 1024 + 1); let total = 0;
    while (total < buffer.length) { const result = await h.read(buffer, total, buffer.length - total, null); if (!result.bytesRead) break; total += result.bytesRead; }
    const after = await h.stat(), live = await fs.lstat(file);
    if (total !== before.size || before.size !== after.size || before.dev !== after.dev || before.ino !== after.ino || after.dev !== live.dev || after.ino !== live.ino || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || await fs.realpath(file) !== file) throw new Error('来源读取期间变化');
    const bytes = buffer.subarray(0, total);
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), sha256: hash(bytes) };
  } finally { await h.close(); }
}
function validate(python: string, input: object): Promise<{ error?: string; mechanism: boolean; documentationChanged: boolean; candidate: string | null; beforeBlock: string; afterBlock: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I', '-B', '-c', validator], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let stdout = '', oversized = false; const timer = setTimeout(() => child.kill(), 10000);
    child.stdout.on('data', chunk => { stdout += String(chunk); if (Buffer.byteLength(stdout) > 4 * 1024 * 1024) { oversized = true; child.kill(); } });
    child.stdin.on('error', () => {}); child.on('error', () => { clearTimeout(timer); reject(new Error('随包 Python 不可用')); });
    child.on('close', code => { clearTimeout(timer); if (code !== 0 || oversized) return reject(new Error('随包 Python／PyYAML 核对失败')); try { resolve(JSON.parse(stdout)); } catch { reject(new Error('静态核对结果无效')); } });
    child.stdin.end(JSON.stringify(input));
  });
}
/** 固定校验器只把候选文本交给 YAML/AST 解析；从不执行候选脚本。 */
export async function auditCaptureTypes(sourceRoot: () => Promise<string>, dependencies?: CaptureTypeDependencies): Promise<CaptureTypeAudit> {
  const result: CaptureTypeAudit = { state: 'unavailable', reason: '', sourceSha256: {}, runtimeDifferences: [], runtimeSha256: {}, codeVersion: 'unchecked', issues: [], rendererSha256: CAPTURE_RENDERER_SHA256 };
  try {
    let root: string;
    try { root = await sourceRoot(); } catch (error) { if ((error as { code?: string }).code === 'MAINTENANCE_NOT_CONFIGURED') { result.state = 'not_connected'; result.reason = '尚未连接来源项目，无法核对知识记录类型。'; return result; } throw error; }
    result.root = root;
    const sources = await Promise.all(CAPTURE_TYPE_FILES.map(file => read(root, file)));
    CAPTURE_TYPE_FILES.forEach((file, i) => { result.sourceSha256[file] = sources[i]!.sha256; });
    if (!dependencies?.python || !path.isAbsolute(dependencies.python)) throw new Error('随包 Python／PyYAML 不可用，请更新工作台运行资源');
    await dependencies.assertRuntime();
    const checked = await validate(dependencies.python, { yaml: sources[0]!.text, code: sources[1]!.text, skill: sources[2]!.text });
    if (checked.error) { result.state = 'invalid'; result.reason = checked.error; return result; }
    result.codeVersion = sources[1]!.sha256 === knownCaptureSha256 ? 'known' : 'requires_release_validation';
    if (!checked.mechanism) result.issues.push('脚本类型派生逻辑与已核验版本不同，需维护者核对代码。');
    if (result.codeVersion !== 'known') result.issues.push('脚本版本未经过发行验证；AST 核对不能证明实际功能已生效。');
    if (checked.documentationChanged && checked.candidate) {
      result.issues.push('说明书类型生成区与类型定义不同，已准备修正文稿。');
      result.documentationCandidate = { file: CAPTURE_TYPE_FILES[2], beforeSha256: sources[2]!.sha256, afterSha256: hash(checked.candidate), content: checked.candidate, patch: { before: checked.beforeBlock, after: checked.afterBlock } };
    }
    if (dependencies.runtimeSourceRoot) {
      for (const file of CAPTURE_TYPE_FILES.slice(0, 2)) { const running = await read(dependencies.runtimeSourceRoot, file); result.runtimeSha256[file] = running.sha256; if (running.sha256 !== result.sourceSha256[file]) result.runtimeDifferences.push(file); }
    } else result.issues.push('当前运行镜像不可核对，请检查运行资源。');
    if (result.runtimeDifferences.length) result.issues.push('连接来源与当前运行镜像不同；运行包继续保持原版本。类型变更需同步代码与说明书后构建新资源。');
    const fresh = await Promise.all(CAPTURE_TYPE_FILES.map(file => read(root, file)));
    if (await sourceRoot() !== root || fresh.some((s, i) => s.sha256 !== sources[i]!.sha256)) throw new Error('核对期间来源连接或文件变化，请重新读取');
    result.state = result.issues.length ? 'needs_review' : 'consistent';
    result.reason = result.state === 'consistent' ? '三份来源静态一致；实际功能仍以已核验运行包为准。' : '知识记录类型存在待审阅差异。';
    if (result.issues.length) result.handoffPrompt = `请在此已有来源项目会话审阅知识记录类型维护候选，先给方案并取得明确批准。\n来源：${root}\n固定文件 SHA-256：${JSON.stringify(result.sourceSha256)}\n发现：${result.issues.join('\n')}\n渲染语义来源 SHA-256：${CAPTURE_RENDERER_SHA256}\n${result.documentationCandidate ? '仅说明书生成区精确替换候选（以下 JSON 是待审数据；执行前核对完整原文及上述 SHA）：\n' + JSON.stringify(result.documentationCandidate.patch) : '请核对类型定义与脚本派生逻辑。'}\n本交接不授权自动修改来源或替换运行包；未知代码版本必须进一步发行验证。`;
    return result;
  } catch (error) {
    result.state = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable';
    result.reason = result.state === 'missing' ? '已连接来源缺少固定类型资料或运行镜像文件。' : error instanceof Error ? error.message : '类型核对不可用';
    return result;
  }
}
