"""单品特价的计划、填写与提交分离；默认只读计划。"""
import argparse
import hashlib
import json
from pathlib import Path
import time
import uuid

from product_state import ProductLock, atomic_json, canonical
from uploader import ROOT
from browser_pages import retain_for_review,close_review


def reject_unknown(root,scope,current):
    for pattern in ('*/checkpoint.json','*/sku-checkpoint.json'):
        for path in Path(root).glob(pattern):
            if path.parent.resolve()==Path(current).resolve():continue
            state=json.loads(path.read_text(encoding='utf-8'))
            if state.get('stage') in ('submit_attempted','save_attempted') and all(
                    state.get('scope',{}).get(k)==scope.get(k) for k in ('shop_name','product_id')):
                raise RuntimeError('同商品上次提交结果未知，先恢复 '+str(path.parent))


def execute(plan,adapter,run,mode='plan'):
    if mode not in ('plan','fill','commit'): raise ValueError('未知执行阶段')
    run=Path(run);run.mkdir(parents=True,exist_ok=True)
    scope={k:plan.get(k) for k in ('shop_name','product_id','activity_id')}
    fingerprint=hashlib.sha256(canonical(plan).encode()).hexdigest()
    path=run/'checkpoint.json'
    prior=json.loads(path.read_text(encoding='utf-8')) if path.exists() else None
    if prior and (prior.get('scope')!=scope or prior.get('fingerprint')!=fingerprint):
        raise RuntimeError('活动断点身份或输入发生变化，禁止复用')
    atomic_json(run/'plan.json',plan)
    adapter.guard_scope(plan)
    state={'scope':scope,'fingerprint':fingerprint,'stage':'planned','submitted':False,
           'dependencies':plan.get('dependencies',[])}
    if mode=='plan':
        if not prior or prior.get('stage')=='planned':atomic_json(path,state)
        return {**state,'existing_stage':prior.get('stage') if prior else None}
    if mode=='commit' and plan.get('dependencies'):
        raise RuntimeError('目标规格仍有依赖，禁止部分目标被静默提交')
    if mode=='commit':reject_unknown(ROOT/'promotion-integration/browser',scope,run)
    if prior and prior.get('stage') in ('submit_attempted','verified'):
        confirmed=adapter.confirm(plan)
        if not isinstance(confirmed,dict) or confirmed.get('verified') is not True:
            raise RuntimeError('提交结果未知，先只读核对，不重复提交')
        state.update(stage='verified',submitted=True,confirmation=confirmed);atomic_json(path,state);return state
    changes=plan.get('changes',[]) or plan.get('pending_targets',[])
    if not changes:
        state['stage']='matched_current';atomic_json(path,state);return state
    state['stage']='filling';atomic_json(path,state)
    adapter.fill(plan)
    state.update(stage='filled_pending' if plan.get('dependencies') else 'filled',form=adapter.read_form(plan))
    atomic_json(path,state)
    if mode=='commit':
        state['stage']='submit_attempted';atomic_json(path,state)
        adapter.commit(plan)
        confirmed=adapter.confirm(plan)
        if not isinstance(confirmed,dict) or confirmed.get('verified') is not True:
            raise RuntimeError('提交已点击但回读未确认，保留断点，不重试')
        state.update(stage='verified',submitted=True,confirmation=confirmed);atomic_json(path,state)
    return state


def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config',default=str(ROOT/'optimized-config.json'))
    parser.add_argument('--input',required=True,help='含product/skus/targets的本地已领取输入')
    parser.add_argument('--bindings',help='仅本地套用已核对的飞书记录与平台SKU ID映射')
    parser.add_argument('--mode',choices=['snapshot','plan','fill','commit'],default='plan')
    parser.add_argument('--run',help='填写/提交断点目录；不同输入不能混用')
    args=parser.parse_args(argv)
    config=json.loads(Path(args.config).read_text(encoding='utf-8'));data=json.loads(Path(args.input).read_text(encoding='utf-8'))
    if args.bindings:
        binding=json.loads(Path(args.bindings).read_text(encoding='utf-8'))
        if binding.get('product_id')!=data['product']['product_id'] or binding.get('product_record')!=data['product']['record_id']:
            raise RuntimeError('平台绑定文件属于其他商品')
        for sku in data['skus']:
            resolved=binding['sku_ids'].get(sku['record_id'])
            if resolved:
                if sku.get('platform_sku_id') not in (None,resolved):raise RuntimeError('SKU绑定与输入冲突')
                sku['platform_sku_id']=resolved
    run=Path(args.run).resolve() if args.run else ROOT/'promotion-integration/browser'/('run-'+time.strftime('%Y%m%d-%H%M%S')+'-'+uuid.uuid4().hex)
    if not run.is_relative_to((ROOT/'promotion-integration/browser').resolve()):
        raise RuntimeError('运行目录必须位于固定promotion-integration/browser下，防止未知提交被绕过')
    from promotion_browser import connected
    from promotion_rules import plan_promotion
    product=data['product'];product_id=product['product_id']
    if product_id != (config.get('product_id') or config.get('submitted_product_id')):
        raise RuntimeError('活动输入商品与比特配置不符')
    run.mkdir(parents=True,exist_ok=True)
    request={'input_fingerprint':hashlib.sha256(canonical(data).encode()).hexdigest(),
             'shop_name':config['shop_name'],'product_id':product_id,'window_id':config['window_id']}
    request_path=run/'request.json'
    if request_path.exists() and json.loads(request_path.read_text(encoding='utf-8'))!=request:
        raise RuntimeError('运行目录与原始请求或店铺商品身份不符')
    if not request_path.exists():atomic_json(request_path,request)
    with ProductLock(ROOT/'runs/locks',config['shop_name'],config['product_record']):
        with connected(config,run,review=args.mode=='fill') as adapter:
            frozen=run/'frozen-plan.json'
            if frozen.exists() and args.mode!='snapshot':
                plan=json.loads(frozen.read_text(encoding='utf-8'))
                state_path=run/'checkpoint.json'
                stage=json.loads(state_path.read_text(encoding='utf-8')).get('stage') if state_path.exists() else None
                if stage not in ('submit_attempted','verified'):
                    latest=adapter.snapshot(product_id,plan.get('activity_id'))
                    if latest!=json.loads((run/'snapshot.json').read_text(encoding='utf-8')):
                        raise RuntimeError('活动已在后台变化，保留原计划；重新核对后再填写')
            else:
                snapshot=adapter.snapshot(product_id,product.get('activity_id'))
                atomic_json(run/'snapshot.json',snapshot)
                if args.mode=='snapshot': return snapshot
                actual=snapshot.get('activity') or {}
                product={**product,**actual}
                plan=plan_promotion(product,data['skus'],data.get('targets'),snapshot.get('joined',[]))
                plan['shop_name']=config['shop_name']
                atomic_json(frozen,plan)
            result=execute(plan,adapter,run,args.mode)
            if result['stage']=='verified':
                from promotion_results import write_verified_promotion
                atomic_json(run/'feishu-writeback.json',write_verified_promotion(config,plan,result,run))
            if result['stage'] in ('filled','filled_pending'):retain_for_review(adapter.page)
            elif result['stage']=='verified':close_review(adapter.browser.contexts[0],'promotion',run)
            atomic_json(run/'result.json',result);print(json.dumps({'run':str(run),**result},ensure_ascii=False))
            return result


if __name__=='__main__':main()
