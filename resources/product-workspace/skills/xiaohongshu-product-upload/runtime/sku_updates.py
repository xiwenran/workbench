"""新增规格的局部计划、已保存身份绑定与提交断点。"""
import hashlib
import json
from pathlib import Path
from product_state import atomic_json, canonical, digest_file, money
from uploader import inventory_text, delivery_url
from browser_pages import managed_page,retain_for_review,close_review,assert_page_session
from delivery_shares import prepare_deliveries

DEFAULT_BUNDLE_NAME = '以下全部打包（95%老师选择🔥）'


def prepare_new_record(config,record_id,assets,delivery_status):
    from uploader import record,record_set,owned_download
    from promotion_rules import KINDS
    product=record(config,config['product_table'],config['product_record'])
    sku=record(config,config['sku_table'],record_id)
    if not config.get('source_shop') or product.get('店铺')!=config['source_shop'] or sku.get('商品记录ID')!=config['product_record']:
        raise RuntimeError('新规格飞书商品/店铺归属不符')
    kind=sku.get('规格类型')
    if isinstance(kind,list):
        if len(kind)!=1:raise ValueError('新规格类型不唯一')
        kind=kind[0]
    kind=KINDS.get(kind)
    images=sku.get('规格图') or []
    image=owned_download(images[0],Path(assets).resolve(),record_id,config) if len(images)==1 else None
    if delivery_status not in ('test','ready'):raise ValueError('发货资料状态必须明确为test或ready')
    delivery = prepare_deliveries(config, {record_id:sku}, record_set)[record_id]
    inventory=sku.get('库存')
    if inventory is None: inventory=product.get('默认库存')
    if inventory is None: inventory=config.get('default_inventory',1000)
    return {'record_id':record_id,'kind':kind,'name':sku.get('规格名称'),'price':sku.get('商品规格价',sku.get('价格')),
            'image':image,**delivery,
            'inventory':inventory,
            'delivery_status':delivery_status,'source_versions':{'mode':'unversioned/legacy'}}


def platform_from_render(data,product_id):
    detail=data['product']['productDetail'];item=detail['item']
    if item['itemId']!=product_id:raise RuntimeError('服务端读回其他商品')
    rows=[]
    for sku in detail['skuList']:
        if sku['itemId']!=product_id or len(sku['skuVariantInfos'])!=1:
            raise RuntimeError('当前只支持单规格类型且商品归属一致')
        spec_image=sku.get('specImage')
        if spec_image is not None and not isinstance(spec_image,dict):
            raise RuntimeError('平台规格图结构异常，保留现场')
        image=(spec_image or {}).get('path')
        if image is not None and not isinstance(image,str):
            raise RuntimeError('平台规格图路径异常，保留现场')
        rows.append({'product_id':product_id,'platform_sku_id':sku['skuId'],
            'name':sku['skuVariantInfos'][0]['variantValue'],'image_id':'/'+image.lstrip('/') if image else '',
            'price':money(sku['basePriceInfo']['price']/100),
            'stock':sum(s['stock'] for s in sku['baseStockInfos']),
            'stock_parts':[s['stock'] for s in sku['baseStockInfos']],
            'link':sku['deliveryInfo']['deliveryLink'],'note':sku['deliveryInfo']['deliveryContent'],
            'available':sku['available'],'buyable':sku['buyable']})
    return rows


class ProductBrowser:
    def __init__(self,browser,page,config,run):
        self.browser=browser;self.page=page;self.config=config;self.run=Path(run)
        self.product_id=config.get('product_id') or config.get('submitted_product_id')
        self.baseline=None;self.expected_new=[];self.cache={};self.ordering_records=None
        self.seller_id=None

    def guard_scope(self,plan):
        assert_page_session(self.page)
        import optimized_uploader as ui
        from playwright.sync_api import expect
        if plan.get('product_id')!=self.product_id or plan.get('shop_name')!=self.config['shop_name']:
            raise RuntimeError('新增规格计划商品或店铺不匹配')
        if not ui.guarded_editor(self.page.url,self.config):raise RuntimeError('不是指定正式商品独立编辑页')
        expect(self.page.get_by_text(self.config['shop_name'],exact=True)).to_be_visible()

    def snapshot(self,force=False):
        if self.baseline is not None and not force:return self.baseline
        import urllib.parse
        import optimized_uploader as ui
        with self.page.expect_response(lambda r:urllib.parse.urlsplit(r.url).path.endswith('/product/publish_render'),timeout=30000) as response:
            self.page.goto('https://ark.xiaohongshu.com/app-item/good/edit/'+self.product_id)
        assert_page_session(self.page)
        payload=response.value.json()
        if not payload.get('success'):raise RuntimeError('正式商品服务端读取失败')
        data=payload['data'];data=json.loads(data) if isinstance(data,str) else data
        item=data['product']['productDetail']['item']
        rows=platform_from_render(data,self.product_id)
        seller=item.get('sellerId')
        if not seller or self.seller_id not in (None,seller):
            raise RuntimeError('正式商品卖家身份缺失或变化，停止新增规格')
        self.seller_id=seller
        self.baseline={'product_id':self.product_id,'freeReturn':item['freeReturn'],
                       'expectedPurchaseTime':item['expectedPurchaseTime'],'existing_skus':rows}
        if not force and (self.run/'server-baseline.json').exists():
            if json.loads((self.run/'server-baseline.json').read_text(encoding='utf-8'))!=self.baseline:
                raise RuntimeError('商品已在后台变化，不能沿用旧的新增规格计划')
        if not (self.run/'server-baseline.json').exists():atomic_json(self.run/'server-baseline.json',self.baseline)
        return self.baseline

    def fill(self,plan):
        import optimized_uploader as ui
        from playwright.sync_api import expect
        self.guard_scope(plan)
        self.cache=ui.load_material_cache(self.config)
        if not self.seller_id or self.cache.get('_seller_id') not in (None,self.seller_id):
            raise RuntimeError('规格素材缓存与已核验的商品卖家不符')
        self.cache['_seller_id']=self.seller_id
        existing={r['name'] for r in self.baseline['existing_skus']}
        for sku in plan['ready']:
            if sku['name'] in existing:raise RuntimeError('页面已有同名新规格，不能重复添加')
            values=self.page.get_by_placeholder('请输入规格值',exact=True)
            blank=[i for i,v in enumerate(values.evaluate_all('es=>es.map(e=>e.value)')) if not v]
            if len(blank)!=1:raise RuntimeError('未唯一识别新增规格输入，不修改已有规格')
            values.nth(blank[0]).fill(sku['name']);values.nth(blank[0]).blur()
            row=ui.sku_row(self.page,sku['name'])
            ui.fill_if_changed(row.get_by_placeholder('请输入',exact=True).first,sku['price'])
            ui.fill_if_changed(row.get_by_placeholder('请输入',exact=True).nth(1),sku['inventory'])
            ui.fill_if_changed(row.get_by_placeholder(ui.LINK),sku['link'])
            ui.fill_if_changed(row.get_by_placeholder(ui.NOTE),sku['note'])
            # 本轮可复用商品主图的已有素材，按实际字节识别；其他新图沿用现有上传链。
            images=ui.manifest({'main':[],'details':[],'skus':[{'record_id':sku['record_id'],'image':sku['image']}]},self.config['product_record'])
            for name,cached in self.cache.items():
                if isinstance(cached,dict) and cached.get('sha256')==sku['sha256'] and cached.get('image_id'):
                    images[0]['name']=name;break
            box=ui.sku_box(self.page,sku['name']);opener=box.locator('.upload-anchor:visible').last
            ui.probe_materials(self.page,opener,images,self.cache,self.run)
            ui.upload_materials(self.browser,self.config,images,self.cache,self.run)
            ui.sync_images(self.page,box,images,self.cache,self.run)
            image_id=self.cache[images[0]['name']]['image_id']
            action=row.locator('.sku-enabled-btn')
            if action.count() and action.inner_text().strip()=='启用':action.click()
            self.expected_new.append({**sku,'image_id':image_id,'enabled':True})
            expect(row.get_by_placeholder(ui.LINK)).to_have_value(sku['link'])
        ui.persist_material_cache(self.config,self.cache)
        if self.ordering_records is not None and not any(s.get('kind') == 'preserve_only' for s in self.ordering_records):
            from sku_order import apply_spec_order
            apply_spec_order(self.page,[*self.ordering_records,*plan['ready']],self.run)

    def preserve_baseline(self,baseline):
        import optimized_uploader as ui
        preserved={s['platform_sku_id'] for s in self.ordering_records or [] if s.get('kind')=='preserve_only'}
        for old in baseline['existing_skus']:
            if old['platform_sku_id'] in preserved and len(old.get('stock_parts',[]))!=1:
                raise RuntimeError('客服库存明细无法由当前表单逐项核对，停止保存')
        # 该值来自本轮正常publish_render，修正重开默认勾选的已知错显。
        if baseline['freeReturn'] not in (1,2):raise RuntimeError('未知七天服务保存值，不猜测')
        ui.set_services(self.page,{'settings':{'seven_day_returns':baseline['freeReturn']==1}})
        manual=ui.field(self.page,'开售时间')
        if manual.count():
            if baseline['expectedPurchaseTime']!=0:raise RuntimeError('已有开售时间非零，需保留原时间控件')
            ui.set_services(self.page,{'settings':{'manual_listing':True}})
        for old in baseline['existing_skus']:
            row=ui.sku_row(self.page,old['name'])
            if (money(row.get_by_placeholder('请输入',exact=True).first.input_value())!=old['price']
                    or row.get_by_placeholder('请输入',exact=True).nth(1).input_value()!=str(old['stock'])
                    or row.get_by_placeholder(ui.LINK).input_value()!=old['link']
                    or row.get_by_placeholder(ui.NOTE).input_value()!=old['note']):
                raise RuntimeError('已有规格值发生变化，拒绝保存：'+old['platform_sku_id'])
        ui.reset_row_search(self.page)
        if preserved:
            expected=[s['name'] for s in baseline['existing_skus']]
            actual=[name for name in self.page.get_by_placeholder('请输入规格值',exact=True).evaluate_all('es=>es.map(e=>e.value)') if name in set(expected)]
            if actual!=expected:raise RuntimeError('既有规格顺序发生变化，停止保存')

    def read_form(self,plan):
        import optimized_uploader as ui
        rows=[]
        for sku in self.expected_new:
            row=ui.sku_row(self.page,sku['name'])
            value={'record_id':sku['record_id'],'name':sku['name'],'price':row.get_by_placeholder('请输入',exact=True).first.input_value(),
                         'inventory':row.get_by_placeholder('请输入',exact=True).nth(1).input_value(),
                         'image_ids':ui.previews(ui.sku_box(self.page,sku['name'])),'platform_sku_id':None,
                         'link':row.get_by_placeholder(ui.LINK).input_value(),'note':row.get_by_placeholder(ui.NOTE).input_value()}
            if (money(value['price'])!=money(sku['price']) or value['inventory']!=sku['inventory']
                    or value['link']!=sku['link'] or value['note']!=sku['note'] or value['image_ids']!=[sku['image_id']]):
                raise RuntimeError('新增规格表单与请求不符：'+sku['record_id'])
            rows.append(value)
        ui.reset_row_search(self.page)
        return {'new_skus':rows,'saved':False,'server_service_baseline':self.baseline['freeReturn']}

    def commit(self,plan):
        from playwright.sync_api import expect
        self.guard_scope(plan);self.preserve_baseline(self.baseline)
        button=self.page.get_by_role('button',name='提交商品',exact=True)
        expect(button).to_have_count(1);button.click()
        expect(self.page.get_by_text('商品发布成功',exact=True)).to_be_visible(timeout=30000)

    def confirm(self,plan):
        source=self.run/'server-baseline.json'
        if not source.exists():raise RuntimeError('恢复缺少已冻结的服务端基线')
        original=json.loads(source.read_text(encoding='utf-8'))
        now=self.snapshot(force=True)
        if now['freeReturn']!=original['freeReturn'] or now['expectedPurchaseTime']!=original['expectedPurchaseTime']:
            raise RuntimeError('保存后服务或开售策略发生变化')
        byid={s['platform_sku_id']:s for s in now['existing_skus']}
        if any(byid.get(s['platform_sku_id'])!=s for s in original['existing_skus']):
            raise RuntimeError('保存后既有规格不符')
        if any(s.get('kind')=='preserve_only' for s in self.ordering_records or []):
            expected_order=[s['platform_sku_id'] for s in original['existing_skus']]
            actual_order=[s['platform_sku_id'] for s in now['existing_skus'] if s['platform_sku_id'] in set(expected_order)]
            if actual_order!=expected_order:raise RuntimeError('保存后既有规格顺序不符')
        expected=self.expected_new
        if not expected:
            saved=json.loads((self.run/'sku-checkpoint.json').read_text(encoding='utf-8'))
            expected=saved.get('expected_new',[])
        if len(expected)!=len(plan['ready']):raise RuntimeError('缺少新增图资源冻结证据，先人工核查')
        mapped=bind_platform_skus(expected,now['existing_skus'],self.product_id)
        if set(byid)!={s['platform_sku_id'] for s in original['existing_skus']}|{s['platform_sku_id'] for s in mapped}:
            raise RuntimeError('保存后出现计划外规格，不能确认成功')
        order_path=self.run/'spec-order.json'
        if order_path.exists():
            expected_order=json.loads(order_path.read_text(encoding='utf-8'))['after']
            self.page.wait_for_function('n=>[...document.querySelectorAll(\'input[placeholder="请输入规格值"]\')].filter(e=>e.value).length===n',arg=len(expected_order))
            actual_order=[name for name in self.page.get_by_placeholder('请输入规格值',exact=True).evaluate_all('es=>es.map(e=>e.value)') if name]
            if actual_order!=expected_order:raise RuntimeError('保存后的规格排序不符')
        return mapped


def bind_platform_skus(source,platform,product_id):
    result=[];seen=set()
    for item in source:
        matches=[p for p in platform if p['product_id']==product_id and p['name']==item['name']
                 and p['image_id']==item['image_id']]
        if len(matches)!=1 or not matches[0].get('platform_sku_id'):
            raise RuntimeError('规格名称与图资源无法唯一核对：'+item['record_id'])
        target=matches[0]
        if ('price' in item and money(target['price'])!=money(item['price'])
                or 'inventory' in item and target.get('stock')!=int(item['inventory'])
                or any(key in item and target.get(key)!=item[key] for key in ('link','note'))
                or item.get('enabled') is True and target.get('available') is not True):
            raise RuntimeError('保存后的新增规格价格、库存或发货设置不符：'+item['record_id'])
        if target['platform_sku_id'] in seen: raise RuntimeError('平台规格重复绑定')
        seen.add(target['platform_sku_id']);result.append({**item,**target})
    return result


def existing_bindings(config, platform, read_set, excluded=()):
    """当前记录ID＋平台SKU ID绑定，不依赖历史商品目录或图片回执。"""
    ids = config.get('existing_sku_records', config.get('sku_records'))
    if not isinstance(ids, list) or not ids: raise ValueError('需配置完整既有规格记录 existing_sku_records 或 sku_records')
    ids = [rid for rid in ids if rid not in excluded]
    rows = read_set(config, config['sku_table'], ids)
    by_id = {row['platform_sku_id']: row for row in platform}
    if len(by_id) != len(platform): raise ValueError('平台规格ID重复')
    preserve = config.get('preserve_only_sku_ids', [])
    if (not isinstance(preserve, list) or any(not isinstance(sid, str) or not sid.strip() for sid in preserve)
            or len(set(preserve)) != len(preserve) or set(preserve) - set(by_id)):
        raise ValueError('仅保留规格必须明确为当前商品内唯一的平台规格ID列表')
    result = []; seen = set()
    from promotion_rules import KINDS
    for rid in ids:
        sku = rows[rid]; sid = sku.get('平台规格ID')
        if sku.get('商品记录ID') != config['product_record'] or not sid or sid not in by_id or sid in seen:
            raise ValueError('既有规格归属或平台ID缺失/冲突：' + rid)
        kind = sku.get('规格类型')
        if isinstance(kind, list): kind = kind[0] if len(kind) == 1 else None
        kind = 'preserve_only' if sid in preserve else KINDS.get(kind)
        if not kind: raise ValueError('需明确既有规格类型：' + rid)
        seen.add(sid); result.append({**by_id[sid], 'record_id':rid, 'kind':kind,
                                    'kind_source':'preserve_only_platform_id' if sid in preserve else 'explicit'})
    if seen != set(by_id): raise ValueError('配置的既有规格集合与当前平台不完整对应')
    return result


def plan_new_skus(skus,existing,product_id=None,shop_name=None):
    if not product_id or not shop_name:raise ValueError('新增规格计划必须明确商品和店铺')
    known={s['record_id']:s for s in existing};names={s['name'] for s in existing}
    ready=[];dependencies=[];seen=set()
    for sku in skus:
        rid=sku.get('record_id')
        if not rid or rid in seen: raise ValueError('规格record ID缺失或重复')
        seen.add(rid)
        if rid in known: continue
        if sku.get('kind') == 'bundle' and not sku.get('name'):
            sku = {**sku, 'name': DEFAULT_BUNDLE_NAME}
        missing=[k for k in ('kind','name','price','image','link','note','inventory') if sku.get(k) in (None,'')]
        if missing: dependencies.append({'record_id':rid,'missing':missing});continue
        if sku['kind'] not in ('single_ppt','bundle'): raise ValueError('规格类型必须明确')
        if sku['name'] in names: raise RuntimeError('新记录名称与已有规格冲突，不能猜测绑定')
        image=Path(sku['image'])
        if not image.is_file(): dependencies.append({'record_id':rid,'missing':['image_file']});continue
        value={**sku,'price':money(sku['price']),'inventory':inventory_text(sku['inventory']),
               'link':delivery_url(sku['link']),'image':str(image.resolve()),'sha256':digest_file(image)}
        ready.append(value);names.add(sku['name'])
    return {'product_id':product_id,'shop_name':shop_name,'ready':ready,'dependencies':dependencies,'existing_record_ids':sorted(known)}


def execute(plan,adapter,run,mode='plan'):
    if mode not in ('plan','fill','commit'): raise ValueError('未知执行阶段')
    run=Path(run);run.mkdir(parents=True,exist_ok=True)
    fingerprint=hashlib.sha256(canonical(plan).encode()).hexdigest();path=run/'sku-checkpoint.json'
    prior=json.loads(path.read_text(encoding='utf-8')) if path.exists() else None
    if prior and prior['fingerprint']!=fingerprint: raise RuntimeError('新增规格断点与输入不符')
    atomic_json(run/'sku-plan.json',plan)
    if not plan.get('product_id') or not plan.get('shop_name'):raise ValueError('新增规格缺少商品店铺范围')
    adapter.guard_scope(plan)
    if mode=='plan':return {'stage':'planned','dependencies':plan.get('dependencies',[])}
    if plan.get('dependencies'): raise RuntimeError('新增规格资料待补齐，不能填写或提交')
    if not plan.get('ready'):return {'stage':'matched_current','saved':False}
    if mode=='commit':
        from promotions import reject_unknown
        from uploader import ROOT
        reject_unknown(ROOT/'promotion-integration/browser',plan,run)
    if prior and prior['stage'] in ('save_attempted','verified'):
        mapping=adapter.confirm(plan)
        if not mapping:raise RuntimeError('新增规格保存结果未知，禁止重建')
        state={**prior,'stage':'verified','mapping':mapping};atomic_json(path,state);return state
    baseline=adapter.snapshot();atomic_json(run/'sku-baseline.json',baseline)
    state={'stage':'filling','fingerprint':fingerprint,'scope':{k:plan[k] for k in ('product_id','shop_name')},'saved':False}
    atomic_json(path,state)
    adapter.fill(plan)
    # 根据真实服务端基线修复已知重开错显，同时验证既有规格保持原值。
    adapter.preserve_baseline(baseline)
    expected=getattr(adapter,'expected_new',[])
    state.update(stage='filled',preview=adapter.read_form(plan),expected_new=expected if isinstance(expected,list) else [])
    atomic_json(path,state)
    if mode=='commit':
        state['stage']='save_attempted';atomic_json(path,state)
        adapter.commit(plan)
        mapping=adapter.confirm(plan)
        if not mapping:raise RuntimeError('提交后平台SKU身份尚待核对，禁止加入活动')
        state.update(stage='verified',saved=True,mapping=mapping);atomic_json(path,state)
    return state


def main(argv=None):
    import argparse,time,uuid
    import optimized_uploader as ui
    from product_state import ProductLock
    from uploader import ROOT
    from playwright.sync_api import sync_playwright
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config',default=str(ROOT/'optimized-config.json'))
    parser.add_argument('--input',help='已准备的新规格资料JSON；含skus数组')
    parser.add_argument('--sku-record',help='仅从明确飞书新规格记录读取资料，不列全表')
    parser.add_argument('--delivery-status',choices=['test','ready'],help='显式标记本次新规格发货资料状态')
    parser.add_argument('--mode',choices=['snapshot','plan','fill','commit'],default='plan')
    parser.add_argument('--run')
    args=parser.parse_args(argv);config=json.loads(Path(args.config).read_text(encoding='utf-8'))
    if args.mode=='snapshot' and (args.input or args.sku_record or args.delivery_status):
        parser.error('snapshot 只读模式不能搭配新规格资料或发货准备参数')
    if args.input and args.sku_record:parser.error('--input 与 --sku-record 只能选一个')
    if args.sku_record and not args.delivery_status:parser.error('--sku-record 需明确 --delivery-status')
    product_id=config.get('product_id') or config.get('submitted_product_id')
    if not product_id:raise RuntimeError('新增正式规格必须指定正式商品ID')
    root=ROOT/'promotion-integration/browser';run=Path(args.run).resolve() if args.run else root/('sku-'+time.strftime('%Y%m%d-%H%M%S')+'-'+uuid.uuid4().hex)
    if not run.is_relative_to(root.resolve()):raise RuntimeError('规格运行目录必须位于固定browser目录')
    run.mkdir(parents=True,exist_ok=True)
    request=json.loads(Path(args.input).read_text(encoding='utf-8')) if args.input else ({'skus':[prepare_new_record(config,args.sku_record,run/'assets',args.delivery_status)]} if args.sku_record else {'skus':[]})
    if args.input:
        from uploader import record, record_set
        ids = [s['record_id'] for s in request['skus']]
        deliveries = prepare_deliveries(config, record_set(config, config['sku_table'], ids), record_set)
        for sku in request['skus']:
            sku.update(deliveries[sku['record_id']])
    identity={'product_id':product_id,'shop_name':config['shop_name'],'window_id':config['window_id'],
              'input_fingerprint':hashlib.sha256(canonical(request).encode()).hexdigest()}
    request_path=run/'sku-request.json'
    if request_path.exists() and json.loads(request_path.read_text(encoding='utf-8'))!=identity:raise RuntimeError('新增规格请求发生变化')
    if not request_path.exists():atomic_json(request_path,identity)
    with ProductLock(ROOT/'runs/locks',config['shop_name'],config['product_record']):
        with sync_playwright() as pw:
            browser=ui.connect(pw,config)
            with managed_page(browser.contexts[0],'product',run,review=args.mode=='fill',readonly=args.mode=='snapshot') as page:
                adapter=ProductBrowser(browser,page,config,run)
                if args.mode=='snapshot':
                    from operation_control import operation
                    with operation('read','sku_snapshot',recovery=True):
                        baseline=adapter.snapshot()
                    atomic_json(run/'snapshot.json',baseline)
                    print(json.dumps({'run':str(run),'platform_skus':len(baseline['existing_skus']),'saved':False},ensure_ascii=False))
                    return baseline
                baseline=adapter.snapshot()
                from uploader import record_set
                mapping=existing_bindings(config,baseline['existing_skus'],record_set,
                                          [s['record_id'] for s in request['skus']])
                adapter.ordering_records=mapping
                bindings={'product_record':config['product_record'],'product_id':product_id,
                          'sku_ids':{s['record_id']:s['platform_sku_id'] for s in mapping}}
                atomic_json(run/'bindings.json',bindings);atomic_json(run/'mapped-skus.json',mapping)
                frozen=run/'new-sku-plan.json'
                if frozen.exists():plan=json.loads(frozen.read_text(encoding='utf-8'))
                else:
                    plan=plan_new_skus(request['skus'],mapping,product_id,config['shop_name']);atomic_json(frozen,plan)
                result=execute(plan,adapter,run,args.mode)
                page.screenshot(path=str(run/'sku-form.png'),full_page=True)
                if result['stage']=='filled':retain_for_review(page)
                elif result['stage']=='verified':close_review(browser.contexts[0],'product',run)
                atomic_json(run/'result.json',result);print(json.dumps({'run':str(run),**result},ensure_ascii=False));return result


if __name__=='__main__':main()
