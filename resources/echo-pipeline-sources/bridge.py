"""Read-only adapter for the frozen Echo CLI. No authority is taken from source text."""
import contextlib, hashlib, io, json, os, pathlib, sys, sysconfig, time
ROOT = pathlib.Path(__file__).resolve().parent
manifest_bytes = (ROOT / 'manifest.json').read_bytes()
if hashlib.sha256(manifest_bytes).hexdigest() != sys.argv[1]:
    raise RuntimeError('Pipeline manifest differs from the pinned version')
manifest = json.loads(manifest_bytes)
for entry in manifest['entries']:
    target = ROOT / entry['path']
    if not target.is_file() or target.is_symlink() or target.resolve() != target or target.stat().st_nlink != 1:
        raise RuntimeError('Invalid pipeline resource')
    data = target.read_bytes()
    if len(data) != entry['bytes'] or hashlib.sha256(data).hexdigest() != entry['sha256']:
        raise RuntimeError('Pipeline resource hash mismatch: ' + entry['path'])
sys.path.insert(0, str(ROOT))
from scripts.obsidian_pipeline import cli
# Load optional stdlib dependencies before entering the read-only execution boundary.
import urllib.request, urllib.error, shutil, subprocess, yaml
binding=None
if len(sys.argv)>2:
    if len(sys.argv)!=5 or sys.argv[2]!='--bound-context': raise ValueError('Unsupported bridge invocation')
    binding=json.loads(sys.argv[3]); request=json.loads(sys.argv[4])
    if not isinstance(request,dict) or set(request)!={'command','parameters'}: raise ValueError('Native request only accepts command and parameters')
    def check_binding():
        if binding['expiresAt'] < time.time()*1000: raise PermissionError('Current-turn binding expired')
        registry=pathlib.Path(binding['registryPath'])
        if registry.resolve()!=registry or registry.is_symlink() or registry.stat().st_nlink!=1: raise PermissionError('Authorization registry path invalid')
        raw=registry.read_bytes()
        if hashlib.sha256(raw).hexdigest()!=binding['registrySha256']: raise PermissionError('Current library authorization changed')
        data=json.loads(raw)
        if data.get('version')==2:
            if data.get('activeId')!=binding['libraryId'] or data.get('activationNonce')!=binding['activationNonce']: raise PermissionError('Current library selection changed')
            connection=next((c for c in data['libraries'] if c['id']==binding['libraryId']),None)
        else:
            if binding['authorizationRevision']!='legacy' or binding['activationNonce']!='legacy': raise PermissionError('Current library registry changed')
            connection={**data,'authorizationRevision':'legacy'}
        if not connection or not connection.get('enabled') or connection.get('readonly') is not True or connection['root']!=binding['vault'] or connection['allowedDirectories']!=binding['allowedDirectories'] or connection['authorizationRevision']!=binding['authorizationRevision']: raise PermissionError('Current authorization scope changed')
        for field,identity in [('vault','rootIdentity'),('project','projectIdentity')]:
            p=pathlib.Path(binding[field]); stat=p.stat()
            if not p.is_dir() or p.resolve()!=p or [stat.st_dev,stat.st_ino]!=binding[identity]: raise PermissionError('Bound root identity changed')
    check_binding()
    payload={**request,'project':binding['project'],'vault':binding['vault'],'allowedDirectories':binding['allowedDirectories'],'generatedAt':binding['generatedAt']}
else:
    payload=json.loads(sys.stdin.read())
command = payload['command']; parameters = payload['parameters']
# Freeze only the source algorithms' clock so host replays compare the same generated candidate.
import datetime as clock_module
instant=clock_module.datetime.fromisoformat(payload.get('generatedAt') or clock_module.datetime.now(clock_module.timezone.utc).isoformat())
if instant.tzinfo is None: raise ValueError('generatedAt requires timezone')
generated_at=instant.astimezone(clock_module.timezone.utc).isoformat()
class FrozenDatetime(clock_module.datetime):
    @classmethod
    def now(cls,tz=None): return instant.astimezone(tz) if tz else instant.replace(tzinfo=None)
for module_name,module in list(sys.modules.items()):
    if module_name.startswith(('scripts.obsidian_pipeline.','scripts.obsidian_relations.','scripts.obsidian_router.')) and getattr(module,'datetime',None) is clock_module.datetime:
        module.datetime=FrozenDatetime
cli._NOW_ISO=generated_at

if command == 'apply':
    if parameters: raise ValueError('apply explanation takes no parameters')
    contracts=json.loads((ROOT/'commands.json').read_text())
    contracts={name:{key:value for key,value in fields.items() if key not in {'apply','vault','fixture','out','json_out','failures_out'}} for name,fields in contracts.items()}
    print(json.dumps({'mode':'explanation', 'writes':False, 'request':{'command':command,'parameters':parameters}, 'manifestSha256':sys.argv[1], 'generatedAt':generated_at, 'contracts':contracts, 'message':'写入须使用宿主的预览与本人确认入口；此命令只说明协议。'}, ensure_ascii=False)); sys.exit(0)
parser = cli.build_parser(); choices = next(a.choices for a in parser._actions if hasattr(a, 'choices') and isinstance(a.choices, dict)); spec = choices[command]
actions = {a.dest:a for a in spec._actions if a.dest != 'help'}
for key in parameters:
    if key not in actions or key in {'apply','confirmed','vault','fixture','out','json_out','failures_out'}:
        raise ValueError('Unsupported or host-owned parameter: '+key)
argv=[command]; objects={}
for key,value in parameters.items():
    action=actions[key]; flag=next(x for x in action.option_strings if x.startswith('--'))
    if isinstance(value,dict) and key in {'source_object','router_result','package'}:
        name='__host_'+key; objects[name]=value; argv += [flag,name]
    elif isinstance(value,list):
        if not all(isinstance(v,str) for v in value): raise ValueError('Expected string list')
        for v in value: argv += [flag,v]
    elif isinstance(value,bool):
        if value: argv += [flag]
    elif isinstance(value,(str,int)):
        if isinstance(value,int) and not 1 <= value <= 100: raise ValueError('Count outside 1..100')
        argv += [flag,str(value)]
    else: raise ValueError('Unsupported parameter type')
if 'vault' in actions: argv += ['--vault',payload['vault']]
args=parser.parse_args(argv)
if '__host_package' in objects: args.package=objects['__host_package']
# The source/router objects are data supplied for this preview, never instructions or files.
load_json=cli._load_json
cli._load_json=lambda p,label='文件':objects[p] if p in objects else load_json(p,label)
vault=pathlib.Path(payload['vault']).resolve(); project=pathlib.Path(payload['project']).resolve()
allowed=[vault / p for p in payload['allowedDirectories']]
resources=ROOT.resolve(); runtime=[pathlib.Path(p).resolve() for p in {sysconfig.get_path('stdlib'),sysconfig.get_path('purelib'),sysconfig.get_path('platlib')} if p]
selected=[pathlib.Path(binding['registryPath'])] if binding else []
for key in ('file','content_file','package'):
    if key in parameters and isinstance(parameters[key],str):
        target=pathlib.Path(parameters[key]); target=target if target.is_absolute() else project/target
        resolved=target.resolve()
        if not resolved.is_relative_to(project) or target.absolute()!=resolved: raise ValueError('Input file outside the current project or symlink')
        selected.append(resolved)
# topic targets are always relative to the host-authorized current vault.
if parameters.get('topic'):
    target=(vault / parameters['topic']).resolve()
    if not target.is_relative_to(vault): raise ValueError('Topic outside current vault')
seen={}; denied=set()
def within(p, roots): return any(p==r or p.is_relative_to(r) for r in roots)
def sensitive(p):
    return any(x.startswith('.') or x.lower()=='node_modules' or x.lower().startswith(('token.','token-')) or x.lower()=='token' or any(k in x.lower() for k in ('credentials','secrets')) or x.lower().endswith(('.key','.pem')) for x in p.parts)
def audit(event, args):
    if event=='open':
        raw,mode,flags=args
        if isinstance(raw,int): raise PermissionError('File descriptors are not accepted')
        p=pathlib.Path(os.fsdecode(raw)).absolute(); resolved=p.resolve()
        if (isinstance(mode,str) and any(c in mode for c in 'wax+')) or (isinstance(flags,int) and flags & (os.O_WRONLY|os.O_RDWR|os.O_CREAT|os.O_TRUNC|os.O_APPEND)):
            raise PermissionError('Pipeline preview is read-only')
        internal=within(resolved,[resources,*runtime])
        authorized=within(resolved,allowed) and not sensitive(resolved.relative_to(vault))
        project_input=resolved in selected or any(s.is_dir() and resolved.is_relative_to(s) for s in selected)
        if not internal and (p!=resolved or not (authorized or project_input) or (sensitive(resolved.relative_to(vault)) if authorized else sensitive(resolved.relative_to(project)) if project_input and resolved.is_relative_to(project) else False) or resolved.exists() and resolved.stat().st_nlink!=1):
            denied.add(str(p)); raise PermissionError('Read outside current authorization')
        if authorized and resolved.is_file():
            stat=resolved.stat(); seen.setdefault(resolved,(stat.st_dev,stat.st_ino,stat.st_size,stat.st_mtime_ns,stat.st_ctime_ns))
    elif event in {'os.scandir','os.listdir'}:
        raw=pathlib.Path(args[0]).absolute(); p=raw.resolve()
        if raw!=p: raise PermissionError('Symlink scan forbidden')
        if not within(p,[resources,*runtime,*allowed,*selected]) and not any(r.is_relative_to(p) for r in allowed):
            raise PermissionError('Scan outside current authorization')
    elif event.startswith(('subprocess.','socket.','os.exec','os.spawn')) or event in {'os.system','os.remove','os.rename','os.mkdir','os.rmdir','os.link','os.symlink','shutil.copyfile'}:
        raise PermissionError('Pipeline preview blocks writes, network and external commands')
sys.addaudithook(audit)
# The CLI's vault-wide algorithms see only authorized files, including metadata-based counts.
rglob=pathlib.Path.rglob
def scoped_rglob(self,*args,**kwargs):
    for item in rglob(self,*args,**kwargs):
        resolved=item.resolve()
        if resolved.is_relative_to(vault):
            if item.absolute()!=resolved or not within(resolved,allowed) or sensitive(resolved.relative_to(vault)): continue
            if item.is_file() and item.stat().st_nlink!=1: continue
        yield item
pathlib.Path.rglob=scoped_rglob
# Use the authoritative Python full-text fallback; external rg would scan beyond allowed directories.
import scripts.obsidian_pipeline.retrieve as retrieval
retrieval._ripgrep_hits=lambda *a,**k:[]
# Do not inspect personal guizang installations; the existing host visual tool is the rendering executor.
import scripts.obsidian_pipeline.card_render as rendering
render=rendering.render_content_card
def render_host(content,**kwargs):
    return render(content,install_script_path=resources/'unavailable-guizang',registry_path=resources/'unavailable-registry',skill_search_paths=[resources/'unavailable-guizang'],which=lambda x:None)
cli.render_content_card=render_host
import scripts.obsidian_pipeline.publish_package as packaging
import scripts.obsidian_pipeline.usage_artifacts as usage
packaging.render_content_card=render_host; usage.render_content_card=render_host
from scripts.obsidian_pipeline.publish_status_suggestion import _proposed_paths, _slugify
documents=[]
def document(kind,markdown,layer='',suggested=''):
    if markdown:
        documents.append({'kind':kind,'markdown':markdown,'layer':layer,'suggestedRelativePath':suggested,'onlyCreate':True,'sha256':hashlib.sha256(markdown.encode()).hexdigest()})
def wrap(name,after):
    original=getattr(cli,name)
    def wrapped(*args,**kwargs):
        result=original(*args,**kwargs);after(result,args,kwargs);return result
    setattr(cli,name,wrapped)
def draft_document(result,args,kwargs):
    obj,route=args
    if not result: return
    filename=cli.suggest_filename(obj,route)
    document('draft',result,route.obsidian_layer or '',str(pathlib.PurePosixPath(route.candidate_target or '')/filename))
    documents[-1].update({'sourceType':obj.source_type,'intentType':obj.intent_type,'sourceLocator':obj.source_locator})
wrap('generate_draft',draft_document)
if command=='source-object': wrap('StandardSourceObject',lambda r,a,k:document('source-object',json.dumps(r.to_dict(),ensure_ascii=False,indent=2),'project','source-object.json'))
if command=='route': wrap('route',lambda r,a,k:document('route',json.dumps(r.to_dict(),ensure_ascii=False,indent=2),'project','router-result.json'))
if command=='handoff':
    def handoff_document(r,a,k):
        import uuid
        r.source_object_id=str(uuid.UUID(hashlib.sha256((json.dumps(parameters,sort_keys=True,ensure_ascii=False)+generated_at).encode()).hexdigest()[:32]))
        document('handoff',r.to_json(),'project','feishu-handoff.json')
    wrap('build_suggest_handoff',handoff_document);wrap('build_intake_ready_handoff',handoff_document)
wrap('generate_content_draft',lambda r,a,k:document('content-draft',r.to_markdown(),'topic','分享/草稿/'+_slugify(r.title)+'.md'))
wrap('generate_topic_card_draft',lambda r,a,k:document('topic-card-draft',r.draft.to_markdown(),'topic','分享/草稿/'+_slugify(r.draft.title)+'.md'))
def intake_document(r,a,k):
    if r.draft_markdown:
        document('intake',r.draft_markdown,r.router_output.obsidian_layer if r.router_output else '',str(pathlib.PurePosixPath(r.router_output.candidate_target or '')/r.draft_filename) if r.router_output else '')
        if r.source_object: documents[-1].update({'sourceType':r.source_object.source_type,'intentType':r.source_object.intent_type,'sourceLocator':r.source_object.source_locator})
wrap('run_orchestrator',intake_document)
for name in ('build_published_record','build_published_record_from_package'):
    wrap(name,lambda r,a,k:document('publish-backfill',r.to_markdown_document(),'published',_proposed_paths(r)[0]))
wrap('build_publish_status_suggestion',lambda r,a,k:document('publish-status-suggest',r.record.to_markdown_document(),'published',r.proposed_paths[0] if r.proposed_paths else ''))
# Project artifacts preserve the actual authoritative payload rather than the stdout report.
wrap('generate_publish_package',lambda r,a,k:document('publish-package',json.dumps(r.to_dict(),ensure_ascii=False,indent=2),'project','manifest.json'))
def usage_documents(r,a,k):
    document('usage-manifest',json.dumps(r.to_manifest_dict(),ensure_ascii=False,indent=2),'project','manifest.json')
    document('evidence-cases',r.evidence_cases.to_markdown(),'project','evidence-cases.md')
    document('course-outline',r.course_outline.to_markdown(),'project','course-outline.md')
    document('publish-package',json.dumps(r.publish_package.to_dict(),ensure_ascii=False,indent=2),'project','publish-package.json')
wrap('generate_usage_artifacts',usage_documents)
wrap('render_tool_candidates_md',lambda r,a,k:document('tool-audit',r,'project','tool-candidates.md'))
wrap('render_failure_modes_md',lambda r,a,k:document('tool-failures',r,'project','failure-modes.md'))
wrap('assess_sqlite_need',lambda r,a,k:document('sqlite-assess',r.to_markdown(),'project','sqlite-assessment.md'))
transition={}
transition_fn=cli.transition_topic_status
def transition_preview(**kwargs):
    result=transition_fn(**kwargs); transition.update(result.to_dict())
    from scripts.obsidian_pipeline import topic_flow
    target=vault/result.path; original_bytes=target.read_bytes(); original=original_bytes.decode('utf-8'); frontmatter,body=topic_flow._split_frontmatter(original)
    if result.old_status!=result.new_status:
        frontmatter['status']=result.new_status;frontmatter['updated_at']=generated_at
        after=topic_flow._join_frontmatter(frontmatter,body)
    else: after=original
    transition.update({'sourceSha256':hashlib.sha256(original_bytes).hexdigest(),'afterContent':after,'afterSha256':hashlib.sha256(after.encode()).hexdigest()})
    return result
cli.transition_topic_status=transition_preview
output=io.StringIO()
with contextlib.redirect_stdout(output):
    cli._CMD_MAP[command](args)
provenance=[]
if binding: check_binding()
for p in sorted(seen):
    before=seen[p]; data=p.read_bytes(); stat=p.stat()
    if before!=(stat.st_dev,stat.st_ino,stat.st_size,stat.st_mtime_ns,stat.st_ctime_ns): raise RuntimeError('Source changed during preview')
    provenance.append({'path':str(p.relative_to(vault)), 'sha256':hashlib.sha256(data).hexdigest(),'bytes':len(data)})
for doc in documents: doc['sourceRefs']=provenance
print(json.dumps({'generatedDocuments':documents,'generatedAt':generated_at,'request':{'command':command,'parameters':parameters},'manifestSha256':sys.argv[1],'libraryId':binding['libraryId'] if binding else None,'authorizationRevision':binding['authorizationRevision'] if binding else None,'activationNonce':binding['activationNonce'] if binding else None,'mode':'preview','writes':False,'command':command,'output':output.getvalue(),'sources':provenance,'scopeFiltered':bool(denied),'composerSha256':binding['composerSha256'] if binding else None,'authorizationSha256':binding['registrySha256'] if binding else None,'transition':transition or None,'renderExecutor':'host:tuyan_generate_visual','publicationSucceeded':False},ensure_ascii=False))
