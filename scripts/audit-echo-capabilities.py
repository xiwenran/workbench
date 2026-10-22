#!/usr/bin/env python3
"""只读索引 Echo 来源与工作台接线，输出静态清单；不执行来源脚本或业务动作。

依赖现有 Python 3 与 PyYAML。输出和基线路径限定在本仓库，真实执行验收另行记录。
"""
import argparse
from datetime import datetime
from zoneinfo import ZoneInfo
from pathlib import Path
from collections import Counter
import ast
import hashlib
import json
import os
import re
import subprocess



def build_inventory(echo_root, work_root, output_dir, baseline_file, yaml):
    ROOT = echo_root
    WORK = work_root
    OUT = output_dir
    SKIP_DIRS = {'.git', '.echo', '.tmp', '__pycache__', 'node_modules', 'dist', 'build', '.venv', 'venv', 'qa', 'logs', 'npm-cache', 'coverage'}
    SUFFIXES = {'.py', '.sh', '.ts', '.tsx', '.js', '.mjs', '.md', '.yml', '.yaml', '.json', '.toml', '.tpl', '.txt'}
    EXACT = {'pre-commit', 'post-commit', 'pre-push', 'post-checkout', 'post-merge', 'run.sh', 'tt', 'LICENSE', 'NOTICE'}
    tracked = set(subprocess.check_output(['git', '-C', str(ROOT), 'ls-files', '-z']).decode().split('\0'))
    records, excluded, links = [], [], []
    def group(rel):
        p = Path(rel).parts
        return '/'.join(p[:3]) if p[:2] == ('.agents', 'skills') else '/'.join(p[:2]) if len(p) > 2 else p[0]
    def inspect(file, rel):
        raw = file.read_bytes()
        row = {'path': rel, 'group': group(rel), 'sha256': hashlib.sha256(raw).hexdigest(), 'bytes': len(raw), 'tracked': rel in tracked}
        text = raw.decode('utf-8', errors='strict')
        if file.suffix == '.py':
            tree = ast.parse(text, filename=rel)
            row['functions'] = [{'name': n.name, 'line': n.lineno} for n in tree.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))]
            row['imports'] = []
            commands = []
            for n in ast.walk(tree):
                if isinstance(n, ast.Import): row['imports'].extend(a.name for a in n.names)
                elif isinstance(n, ast.ImportFrom): row['imports'].append('.' * n.level + (n.module or ''))
                elif isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == 'add_parser' and n.args and isinstance(n.args[0], ast.Constant) and isinstance(n.args[0].value, str): commands.append(n.args[0].value)
            row['commands'] = commands
        row['local_references'] = sorted(set(re.findall(r'(?:scripts|tools|config|templates|\.agents/skills|\.codex/agent-prompts)/[A-Za-z0-9_./-]+', text)))
        return row

    for base in ['config', 'scripts', 'tools', 'templates', '.agents/skills', '.codex/agent-prompts', '.codex/agents']:
        start = ROOT / base
        if not start.is_dir(): raise RuntimeError('Missing source directory: ' + base)
        for directory, dirs, files in os.walk(start, followlinks=False):
            for d in list(dirs):
                path = Path(directory) / d
                if path.is_symlink():
                    links.append({'path': path.relative_to(ROOT).as_posix(), 'target_exists': path.exists(), 'target': str(path.resolve()).replace(str(Path.home()), '~')})
                    dirs.remove(d)
                elif d in SKIP_DIRS or d.startswith('.'):
                    excluded.append({'path': path.relative_to(ROOT).as_posix(), 'reason': 'runtime_or_hidden_directory'})
                    dirs.remove(d)
            for name in sorted(files):
                file = Path(directory) / name
                rel = file.relative_to(ROOT).as_posix()
                if file.is_symlink():
                    links.append({'path': rel, 'target_exists': file.exists(), 'target': str(file.resolve()).replace(str(Path.home()), '~')})
                    continue
                if name.startswith('.') or re.search(r'(?i)(?:credentials|secrets)|^\.env|\.(?:pem|key)$', name):
                    excluded.append({'path': rel, 'reason': 'protected_or_hidden_filename'}); continue
                if '.bak' in name or file.suffix not in SUFFIXES and name not in EXACT:
                    excluded.append({'path': rel, 'reason': 'backup_or_non_source_asset'}); continue
                if file.stat().st_size > 2 * 1024 * 1024:
                    excluded.append({'path': rel, 'reason': 'large_asset_not_runtime_entry'}); continue
                if file.suffix == '.py' or file.suffix in SUFFIXES or name in EXACT:
                    row = inspect(file, rel)
                    row['kind'] = 'test_or_fixture' if any(x in Path(rel).parts for x in ['tests', 'test', 'fixtures', '__tests__']) or file.name.startswith('test_') or '.test.' in file.name else 'source_or_document'
                    records.append(row)

    for rel in ['.codex/hooks.json', 'docs/obsidian-sync-map.yml']:
        records.append({**inspect(ROOT / rel, rel), 'kind': 'source_or_document'})

    registries = {}
    for name in ['project-registry', 'skill-end-registry', 'work-output-registry']:
        data = yaml.safe_load((ROOT / 'config' / (name + '.yml')).read_text())
        registries[name] = data

    skills = []
    for item in registries['skill-end-registry']['skills']:
        name = item['name']
        candidates = [ROOT / '.agents' / 'skills' / name / 'SKILL.md', Path.home() / '.codex' / 'skills' / name / 'SKILL.md', Path.home() / '.claude' / 'skills' / name / 'SKILL.md']
        source = next((p for p in candidates if p.is_file()), None)
        skills.append({'name': name, 'ends': item['ends'], 'source_found': source is not None, 'source_path': str(source.resolve()).replace(str(Path.home()), '~') if source else None, 'execution_verified': False})
        row = skills[-1]
        if source:
            text = source.read_text()
            front = text.split('---', 2)[1] if text.startswith('---') else ''
            metadata = yaml.safe_load(front) or {}
            row['description'] = str(metadata.get('description', ''))
            row['source_sha256'] = hashlib.sha256(source.read_bytes()).hexdigest()
            row['declared_state'] = 'disabled' if '已停用' in row['description'] or not row['ends'] else 'registered'
        else:
            row['declared_state'] = 'disabled' if not row['ends'] else 'missing'

    workbench = []
    for base in ['packages/core/src', 'server/src', 'web/src', 'scripts']:
        for f in sorted((WORK / base).rglob('*')):
            if not f.is_file() or f.suffix not in {'.ts', '.tsx', '.py', '.mjs'} or '.test.' in f.name or f.name.startswith('test_'): continue
            rel = f.relative_to(WORK).as_posix()
            if any(w in rel for w in ['echo-', 'knowledge-', 'Knowledge', 'Echo', 'skill-', 'Skills', 'NativeSkills', 'conversation', 'Conversation', 'wechat', 'lark', 'github', 'build-desktop', 'local-service', 'codex-runtime']):
                raw = f.read_bytes()
                workbench.append({'path': rel, 'sha256': hashlib.sha256(raw).hexdigest(), 'bytes': len(raw)})

    matrix = yaml.safe_load((ROOT / 'config/rule-sync-matrix.yml').read_text())
    discovery_fields = {'trigger', 'contract', 'knowledge_route', 'supervision', 'maintenance', 'eval_cases'}
    rule_index = [{'id': r['id'], 'category': r.get('category'), 'sync_policy': r.get('sync_policy'), 'source_of_truth': r.get('source_of_truth'), 'has_discovery_metadata': bool(discovery_fields.intersection(r)), 'workbench_runtime_verified': False} for r in matrix['rules']]
    sync = yaml.safe_load((ROOT / 'docs/obsidian-sync-map.yml').read_text())
    summary = {'date': datetime.now(ZoneInfo('Asia/Shanghai')).date().isoformat(), 'method': 'static_source_inventory_not_runtime_acceptance', 'echo_head': subprocess.check_output(['git','-C',str(ROOT),'rev-parse','HEAD']).decode().strip(), 'workbench_head': subprocess.check_output(['git','-C',str(WORK),'rev-parse','HEAD']).decode().strip(), 'inventory_files': len(records), 'source_or_document_files': sum(r['kind']=='source_or_document' for r in records), 'test_or_fixture_files': sum(r['kind']=='test_or_fixture' for r in records), 'untracked_files': sum(not r['tracked'] for r in records), 'groups': dict(sorted(Counter(r['group'] for r in records).items())), 'skills_registered': len(skills), 'skills_source_missing': [s['name'] for s in skills if not s['source_found']], 'matrix_rule_count': len(matrix.get('rules', [])), 'pipeline_commands': next(r['commands'] for r in records if r['path']=='scripts/obsidian_pipeline/cli.py'), 'workbench_files_fingerprinted': len(workbench), 'out_of_scope': ['credential contents', 'other repository git internals', 'private session contents', 'private business documents', 'runtime execution and network side effects']}
    live_skills, extras = [], {}
    known = {s['name'] for s in skills}
    for platform, dirname in [('codex', '.codex'), ('claude', '.claude'), ('shared', '.agents')]:
        directory = Path.home() / dirname / 'skills'
        if not directory.is_dir(): continue
        for entry in sorted(directory.iterdir()):
            if entry.name.startswith('.') or not (entry / 'SKILL.md').is_file(): continue
            source = (entry / 'SKILL.md').resolve()
            origin = 'echo' if source.is_relative_to(ROOT) else 'business_project' if any(source.is_relative_to(Path.home() / name) for name in ['teacher', 'rongjing', 'IP内容实操', 'zhifa', 'lark-knowledge']) else 'external_or_unclassified'
            item = {'platform': platform, 'name': entry.name, 'origin': origin, 'registered': entry.name in known, 'source': str(source).replace(str(Path.home()), '~', 1)}
            live_skills.append(item)
            if origin in ['echo', 'business_project'] and entry.name not in known:
                content = source.read_text()
                metadata = yaml.safe_load(content.split('---', 2)[1]) if content.startswith('---') else {}
                extras[entry.name] = {**item, 'source_sha256': hashlib.sha256(source.read_bytes()).hexdigest(), 'description': str((metadata or {}).get('description', '')), 'state': 'live_unregistered', 'execution_verified': False}
    summary.update({'rules_indexed': len(rule_index), 'rules_with_discovery_metadata': sum(r['has_discovery_metadata'] for r in rule_index), 'rules_without_discovery_metadata': [r['id'] for r in rule_index if not r['has_discovery_metadata']], 'sync_mapping_count': len(sync.get('mappings', [])), 'approved_living_docs': len(sync.get('approved_living_docs', [])), 'skills_disabled': sum(s['declared_state']=='disabled' for s in skills), 'live_unregistered_local_skills': sorted(extras), 'live_catalog_unique_names': len({s['name'] for s in live_skills})})
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / 'inventory.json').write_text(json.dumps({'summary':summary,'files':sorted(records,key=lambda x:x['path']),'links':links,'excluded':excluded,'skills':skills,'rules':rule_index,'workbench':workbench,'live_skill_catalog':live_skills,'unregistered_local_skills':list(extras.values())},ensure_ascii=False,indent=2)+'\n')
    (OUT / 'live-skills.json').write_text(json.dumps(live_skills, ensure_ascii=False, indent=2)+'\n')
    (OUT / 'summary.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2)+'\n')
    if baseline_file is not None:
        baseline = {'schema_version': 1, 'method': summary['method'], 'summary': summary, 'files': [{key: row[key] for key in ['path','group','sha256','kind','tracked']} for row in records], 'workbench': workbench, 'skills': [{key: row.get(key) for key in ['name','ends','source_found','source_path','source_sha256','declared_state']} for row in skills], 'unregistered_local_skills': [{key: row.get(key) for key in ['name','source','source_sha256','state']} for row in extras.values()], 'rules': rule_index}
        baseline_file.parent.mkdir(parents=True, exist_ok=True)
        baseline_file.write_text(json.dumps(baseline, ensure_ascii=False, indent=2)+'\n')
    print(json.dumps(summary,ensure_ascii=False,indent=2))


def main():
    work_root = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--echo-root', type=Path, default=Path.home() / 'Echo')
    parser.add_argument('--output-dir', type=Path, default=work_root / '.tmp/echo-capability-audit')
    parser.add_argument('--baseline', type=Path, help='显式更新本仓库内的精简基线文件')
    args = parser.parse_args()
    output_dir = args.output_dir.resolve()
    baseline_file = args.baseline.resolve() if args.baseline else None
    for target in [output_dir, *([baseline_file] if baseline_file else [])]:
        if not target.is_relative_to(work_root):
            parser.error('输出和基线必须位于当前工作台仓库内')
    echo_root = args.echo_root.expanduser().resolve()
    if not echo_root.is_dir(): parser.error('Echo 来源目录不存在')
    try:
        import yaml
    except ImportError:
        parser.error('缺少 PyYAML，需使用已有提供该库的 Python 环境；本工具不自动安装依赖')
    build_inventory(echo_root, work_root, output_dir, baseline_file, yaml)


if __name__ == '__main__':
    main()
