"""串行调度已有正式商品的规格更新，保存与回验仍调用原 CLI。"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

from product_state import ProductLock, atomic_json, canonical, digest_file, money

ID = re.compile(r'[A-Za-z0-9_-]{1,64}\Z')
STAGES = {'pending','paused','running','recovering','verified','no_change','needs_reconcile'}


def owned_path(work, value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError('批次路径缺失')
    raw = Path(value).expanduser()
    raw = raw if raw.is_absolute() else work / raw
    path = raw.resolve()
    if path == work or not path.is_relative_to(work):
        raise ValueError('批次文件必须位于同一工作目录内')
    if raw.is_symlink() or any(p.is_symlink() for p in raw.parents if p != work and p.is_relative_to(work)):
        raise ValueError('批次路径不能经过符号链接')
    return path


def read_json(path):
    value = json.loads(Path(path).read_text(encoding='utf-8'))
    if not isinstance(value, dict):
        raise ValueError('批次文件须为 JSON 对象')
    return value


def build_plan(work, manifest):
    work = Path(work).expanduser().resolve()
    data = read_json(owned_path(work, manifest))
    if type(data.get('schema_version')) is not int or data['schema_version'] != 1:
        raise ValueError('批次版本须为 1')
    batch_id = data.get('batch_id')
    if not isinstance(batch_id, str) or not ID.fullmatch(batch_id):
        raise ValueError('批次编号无效')
    jobs = data.get('jobs')
    if not isinstance(jobs, list) or not jobs:
        raise ValueError('批次 jobs 须为非空列表')
    result, ids, runs, products = [], set(), set(), set()
    for job in jobs:
        if not isinstance(job, dict) or set(job) - {'id','config','input','run','enabled','without_spec_images'}:
            raise ValueError('批次任务包含未知字段')
        key = job.get('id')
        if not isinstance(key, str) or not ID.fullmatch(key) or key in ids:
            raise ValueError('任务编号无效或重复')
        enabled, no_images = job.get('enabled', True), job.get('without_spec_images', False)
        if type(enabled) is not bool or type(no_images) is not bool:
            raise ValueError('启用和图片选项须为布尔值')
        if not enabled:
            ids.add(key)
            result.append({'id':key,'enabled':False})
            continue
        config_path, input_path, run = [owned_path(work, job.get(k)) for k in ('config','input','run')]
        browser_root = (work/'promotion-integration/browser').resolve()
        if run == browser_root or not run.is_relative_to(browser_root):
            raise ValueError('原运行目录必须在 promotion-integration/browser 内')
        config, payload = read_json(config_path), read_json(input_path)
        if any(not isinstance(config.get(k), str) or not config[k].strip() for k in ('shop_name','window_id','product_record')):
            raise ValueError('配置缺少明确店铺、窗口或商品')
        product = config.get('product_id') or config.get('submitted_product_id')
        if not isinstance(product, str) or not product.strip():
            raise ValueError('批次仅支持已有正式商品')
        skus = payload.get('skus')
        if not isinstance(skus, list) or not skus or any(not isinstance(s, dict) or not isinstance(s.get('record_id'), str) or not s['record_id'] for s in skus):
            raise ValueError('规格输入须含明确记录ID')
        record_ids = [s['record_id'] for s in skus]
        if len(set(record_ids)) != len(record_ids):
            raise ValueError('规格记录ID重复')
        if str(run) in runs or (config['shop_name'],product) in products:
            raise ValueError('同一商品或运行目录重复')
        ids.add(key); runs.add(str(run)); products.add((config['shop_name'],product))
        result.append({'id':key,'config':str(config_path),'input':str(input_path),'run':str(run),
                       'config_sha256':digest_file(config_path),'input_sha256':digest_file(input_path),
                       'shop_name':config['shop_name'],'window_id':config['window_id'],
                       'product_record':config['product_record'],'product_id':product,
                       'record_ids':record_ids,'enabled':enabled,'without_spec_images':no_images})
    return {'schema_version':1,'batch_id':batch_id,'workdir':str(work),'jobs':result}


def check_inputs(job, work):
    for key in ('config','input','run'):
        if owned_path(work,job[key]) != Path(job[key]):
            raise ValueError('执行前输入路径变化')
    if digest_file(job['config']) != job['config_sha256'] or digest_file(job['input']) != job['input_sha256']:
        raise ValueError('执行前批次输入已变化')


def execute_child(cli, work, job, recover):
    args = [sys.executable,'-B',str(cli),'sku','--workdir',str(work),'--config',job['config'],
            '--run',job['run'],'--mode','recover' if recover else 'commit']
    if not recover:
        args += ['--input',job['input']]
        if job['without_spec_images']:
            args.append('--without-spec-images')
    # 原 CLI 保留正式审计与断点，不把原始输出复制进批次摘要。
    return subprocess.run(args,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL,timeout=1800,check=False).returncode


def outcome(job, recover):
    run = Path(job['run'])
    result = read_json(run/('recovery-result.json' if recover else 'result.json'))
    if not recover and result.get('stage') == 'matched_current' and result.get('saved') is False:
        return {'stage':'no_change','saved':False,'new_saved':0}
    if result.get('stage') != 'verified' or result.get('saved') is not True:
        return {'stage':'needs_reconcile','saved':False,'new_saved':0}
    checkpoint, plan = read_json(run/'sku-checkpoint.json'), read_json(run/'new-sku-plan.json')
    if (plan.get('shop_name') != job['shop_name'] or plan.get('product_id') != job['product_id']
            or plan.get('spec_images', True) is not (not job['without_spec_images'])
            or checkpoint.get('fingerprint') != hashlib.sha256(canonical(plan).encode()).hexdigest()
            or checkpoint.get('stage') != 'verified' or checkpoint.get('saved') is not True):
        raise ValueError('保存回执与冻结范围或断点不符')
    ready, mapping = plan.get('ready'), checkpoint.get('mapping')
    if (not isinstance(ready,list) or not ready or not isinstance(mapping,list) or len(ready) != len(mapping)
            or any(not isinstance(s,dict) for s in ready + mapping)):
        raise ValueError('保存回执缺少完整规格绑定')
    expected = {s['record_id']:s for s in read_json(job['input'])['skus']}
    record_ids = [s.get('record_id') for s in mapping]
    platform_ids = [s.get('platform_sku_id') for s in mapping]
    if (set(record_ids) != {s['record_id'] for s in ready} or len(set(record_ids)) != len(mapping)
            or not all(isinstance(s,str) and s for s in platform_ids) or len(set(platform_ids)) != len(mapping)):
        raise ValueError('规格绑定缺失或重复')
    for item in ready:
        source = expected.get(item['record_id'])
        if (source is None or item.get('name') != source.get('name') or item.get('kind') != source.get('kind')
                or money(item.get('price')) != money(source.get('price'))
                or str(item.get('inventory')) != str(source.get('inventory'))):
            raise ValueError('恢复计划不属于当前规格输入')
    return {'stage':'verified','saved':True,'new_saved':len(mapping)}


def run_batch(work, manifest, phase, apply=False, cli=None, runner=None):
    if phase not in ('plan','status','run','recover') or (phase != 'run' and apply):
        raise ValueError('批次阶段或应用参数不适用')
    if phase == 'run' and not apply:
        raise ValueError('批次提交需明确 --apply')
    work = Path(work).expanduser().resolve()
    plan = build_plan(work, manifest)
    root = owned_path(work, 'runs/batches/'+plan['batch_id'])
    plan_path, state_path = root/'plan.json', root/'state.json'
    fingerprint = hashlib.sha256(canonical(plan).encode()).hexdigest()
    if phase == 'status':
        if read_json(plan_path) != plan:
            raise ValueError('批次输入与冻结清单不符')
        state = read_json(state_path)
        if state.get('fingerprint') != fingerprint:
            raise ValueError('批次状态指纹不符')
        return {**state,'live_platform_checked':False}
    runner = runner or execute_child
    cli = Path(cli or Path(__file__).resolve().parents[1]/'scripts/upload.py').resolve()
    with ProductLock(work/'runs/locks','batch',plan['batch_id']):
        if plan_path.exists() and read_json(plan_path) != plan:
            raise ValueError('批次输入变化，不能覆盖冻结清单')
        if not plan_path.exists():
            if phase != 'plan':
                raise ValueError('先生成本地批次计划')
            atomic_json(plan_path,plan)
        state = (read_json(state_path) if state_path.exists() else
                 {'batch_id':plan['batch_id'],'fingerprint':fingerprint,
                  'jobs':{j['id']:{'stage':'pending','saved':False,'new_saved':0} for j in plan['jobs']}})
        if (state.get('fingerprint') != fingerprint or not isinstance(state.get('jobs'),dict)
                or set(state['jobs']) != {j['id'] for j in plan['jobs']}
                or any(not isinstance(v,dict) or v.get('stage') not in STAGES for v in state['jobs'].values())):
            raise ValueError('批次状态损坏或不属于当前计划')
        checked = 0
        if phase in ('run','recover'):
            for job in plan['jobs']:
                key = job['id']
                prior = state['jobs'][key]
                if not job['enabled']:
                    state['jobs'][key] = {'stage':'paused','saved':False,'new_saved':0}
                    continue
                run = Path(job['run'])
                if prior['stage'] == 'no_change':
                    continue
                recover = phase == 'recover' or prior['stage'] != 'pending' or (run.exists() and any(run.iterdir()))
                if recover and not (run/'sku-checkpoint.json').is_file():
                    state['jobs'][key] = {'stage':'needs_reconcile' if run.exists() or prior['stage'] != 'pending' else 'pending',
                                         'saved':False,'new_saved':0}
                    continue
                state['jobs'][key] = {'stage':'recovering' if recover else 'running','saved':False,'new_saved':0}
                atomic_json(state_path,state)
                try:
                    check_inputs(job,work)
                    code = runner(cli,work,job,recover)
                    check_inputs(job,work)
                    state['jobs'][key] = (outcome(job,recover) if code == 0 else
                                          {'stage':'needs_reconcile','saved':False,'new_saved':0,'child_exit_code':code})
                    checked += int(state['jobs'][key]['stage'] in ('verified','no_change'))
                except (OSError,ValueError,KeyError,TypeError,subprocess.TimeoutExpired):
                    state['jobs'][key] = {'stage':'needs_reconcile','saved':False,'new_saved':0,
                                         'reason':'child-or-receipt-unconfirmed'}
                atomic_json(state_path,state)
        state['phase'] = phase
        state['new_saved'] = sum(v.get('new_saved',0) for v in state['jobs'].values() if v.get('saved') is True)
        state['complete'] = all(v['stage'] in ('verified','no_change','paused') for v in state['jobs'].values())
        atomic_json(state_path,state)
        return {**state,'live_platform_checked':checked > 0}


def main(argv=None, cli=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--workdir',required=True)
    parser.add_argument('--manifest',required=True)
    parser.add_argument('--phase',choices=['plan','status','run','recover'],default='plan')
    parser.add_argument('--apply',action='store_true')
    args = parser.parse_args(argv)
    result = run_batch(args.workdir,args.manifest,args.phase,args.apply,cli=cli)
    print(json.dumps(result,ensure_ascii=False))
    return 0 if args.phase in ('plan','status') or result['complete'] else 2
