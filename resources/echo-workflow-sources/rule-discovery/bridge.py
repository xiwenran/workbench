import sys,json,hashlib,pathlib,types
import yaml
root=pathlib.Path(sys.argv[1]); pin=sys.argv[2]; task=json.loads(sys.argv[3]); query=json.loads(sys.argv[4])
def fail(message): raise ValueError(message)
def raw(name):
 p=root/name
 if p.resolve()!=p or not p.is_file() or p.stat().st_nlink!=1 or p.stat().st_size>262144: fail('发行规则来源类型或路径无效: '+name)
 return p.read_bytes()
manifest_raw=raw('manifest.json')
if hashlib.sha256(manifest_raw).hexdigest()!=pin: fail('发行规则清单不属于已核验版本')
manifest=json.loads(manifest_raw); entries=manifest['entries']
if manifest.get('version')!=1 or manifest.get('adapter')!='portable-v1' or len({e['path'] for e in entries})!=len(entries): fail('发行规则清单冲突')
index={e['path']:e for e in entries}
def read(name):
 if name not in index: fail('专项来源未进入发行清单: '+name)
 e=index[name]; b=raw(name)
 if len(b)!=e['bytes'] or hashlib.sha256(b).hexdigest()!=e['sha256']: fail('发行规则校验失败: '+name)
 return b.decode('utf-8')
read('rule-discovery/bridge.py')
script='rule-discovery/query_rules.py'; matrix_name='rule-discovery/rule-sync-matrix.yml'
m=types.ModuleType('echo_authoritative_query');m.__file__=str(root/script)
exec(compile(read(script),m.__file__,'exec'),m.__dict__)
matrix=yaml.safe_load(read(matrix_name));matrix['_repo_root']=task['cwd'];matrix['_matrix_path']=str(root/matrix_name)
issues=m.validate_matrix(matrix)
if issues: fail('规则发现契约无效: '+'; '.join(issues))
if query=={'describe':True}:
 print(json.dumps({'enums':matrix['rule_discovery_schema']['enums'],'notice':'枚举由权威矩阵提供；分类由当前模型完成'}));sys.exit(0)
if not isinstance(query,dict) or set(query)!={'task_types','risk_signals','file_paths','unclassified'}: fail('规则发现含未知或缺失查询字段')
for k,v in query.items():
 if not isinstance(v,list) or len(v)>32 or any(not isinstance(x,str) or not x or len(x)>4096 for x in v): fail('规则发现查询字段无效: '+k)
for key in ('task_types','risk_signals'):
 if any(x not in matrix['rule_discovery_schema']['enums'][key] for x in query[key]): fail('未知规则发现枚举: '+key)
ids=[r['id'] for r in matrix['rules']]
if len(set(ids))!=len(ids): fail('规则ID冲突')
matched={}
for key,arg in [('task_types','task_type'),('risk_signals','risk_signal'),('file_paths','file_path')]:
 for value in query[key]:
  for r in m.query_rules(matrix,**{arg:value}): matched[r['id']]=r
sources={};results=[];required=[]
known={'id','title','category','canonical_summary','claude','codex','sync_policy','status','trigger','contract','knowledge_route','supervision','maintenance','eval_cases','validation','obsidian','scope','source_of_truth','codex_current_policy','coverage_gap','coverage_gaps','dispatch_detail_owner','endpoint_differences','protection_evidence_boundary'}
def section(text,heading):
 lines=text.splitlines();starts=[i for i,line in enumerate(lines) if line.lstrip('#').strip()==heading]
 if len(starts)!=1: return None
 start=starts[0];level=len(lines[start])-len(lines[start].lstrip('#'))
 if not level: return None
 end=next((i for i in range(start+1,len(lines)) if lines[i].startswith('#') and len(lines[i])-len(lines[i].lstrip('#'))<=level),len(lines))
 return '\n'.join(lines[start:end])
for r in sorted(matched.values(),key=lambda r:(m._supervision_rank(m._deep_merge_defaults(matrix['rule_discovery_schema']['defaults'],r)),r['id'])):
 data=m._deep_merge_defaults(matrix['rule_discovery_schema']['defaults'],r);codex=r.get('codex',{});name=codex.get('agents_file');heading=codex.get('agents_section');snippet=None
 if name in ('config/AGENTS.md','config/CLAUDE.md') and isinstance(heading,str): snippet=section(read(name),heading)
 if not snippet: required.append({'ruleId':r['id'],'source':name,'section':heading,'reason':'专项章节未随发行包提供或章节定位缺失/冲突，请先取得当前使用者明确提供的适用资料'})
 else: sources[name+'#'+heading]={'path':name,'section':heading,'sha256':index[name]['sha256'],'source':index[name].get('source'),'content':snippet}
 detail={'id':r['id'],'title':r['title'],'contract':data['contract'],'supervision':data['supervision'],'source':{'path':name,'section':heading},'snippetRef':name+'#'+heading if snippet else None,'unknownFields':sorted(set(r)-known)}
 for field in ('source_of_truth','knowledge_route'):
  if r.get(field): required.append({'ruleId':r['id'],'reference':r[field],'reason':'矩阵声明的专项资料引用，仅作依赖说明；未读取私人目录，也不构成授权'})
 results.append(detail)
print(json.dumps({'taskSha256':task['sha256'],'taskSource':task['source'],'classification':query,'status':'matched' if results else 'unclassified','rules':results,'sources':[{'path':n,'sha256':index[n]['sha256'],'source':index[n].get('source')} for n in (script,matrix_name)]+list(sources.values()),'requiredMaterials':required,'notice':'通用核持续有效。匹配、未命中、资料引用及监督等级均不授予业务权限；此结果不是完整机制覆盖证明。'},ensure_ascii=False))
