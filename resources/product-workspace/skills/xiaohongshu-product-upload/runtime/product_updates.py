"""飞书分项更新：默认只读计划，--apply 才修改表单并保存。"""
import argparse
from copy import deepcopy
from contextlib import contextmanager
import json
from pathlib import Path
import time
import uuid

from playwright.sync_api import sync_playwright, expect
import optimized_uploader as ui
from uploader import ROOT, record, record_set, owned_download, lark
from delivery_shares import prepare_deliveries
from product_state import ProductLock, atomic_json, fingerprints, money, selected_values
from main_assets import MAIN_OPERATIONS, main_contract, verify_main_contract, merge_main_resources
from main_assets import attachment_summary, validate_main_change
from operation_control import operation
from audit_log import record as audit_record

SECTIONS = ('price', 'main', 'detail', 'delivery', 'name')


def image_mappings(config, sections, field_map):
    """仅为本次图片范围解析真实字段；指定映射时缺项直接失败。"""
    selected=[s for s in sections if s in ('main','detail')]
    if not selected or field_map is None: return {}
    for mapped,key in [('base_id','base_id'),('product_table_id','product_table')]:
        if field_map.get(mapped)!=config.get(key):
            raise ValueError('素材字段映射与当前配置不符：'+mapped)
    purposes=field_map.get('purposes')
    if not isinstance(purposes,dict): raise ValueError('素材字段映射缺少 purposes')
    fields=[];offset=0
    while True:
        page=lark(['base','+field-list','--base-token',config['base_id'],
                   '--table-id',config['product_table'],'--limit','100','--offset',str(offset),'--as',config.get('identity','bot')])
        items=page.get('items')
        if not isinstance(items,list): raise ValueError('飞书字段结构不明确')
        fields.extend(items)
        if not page.get('has_more') and (page.get('total',len(fields))<=len(fields)): break
        if not items: raise ValueError('飞书字段分页不完整')
        offset+=len(items)
    result={};used=[]
    for section in selected:
        entry=purposes.get(section)
        if not isinstance(entry,dict) or entry.get('table_id')!=config['product_table']:
            raise ValueError('缺少对应商品表分项映射：'+section)
        resolved={}
        for role,types in [('attachment',('attachment',17)),('version',('text',1)),('ready',('checkbox',7))]:
            field_id=entry.get(role+'_field_id')
            matches=[f for f in fields if field_id and f.get('field_id')==field_id]
            if len(matches)!=1 or matches[0].get('type') not in types or not matches[0].get('field_name'):
                raise ValueError('素材映射缺少有效字段：'+section+'/'+role)
            resolved[role]={'id':field_id,'name':matches[0]['field_name']}
            used.append(field_id)
        result[section]=resolved
    if len(set(used))!=len(used): raise ValueError('不同分项或角色复用了相同字段')
    return result


def image_snapshot(product, mapping, section):
    def value(role):
        spec=mapping[role]
        if spec['id'] in product and spec['name'] in product and product[spec['id']]!=product[spec['name']]:
            raise ValueError('同一字段ID与名称返回混合值：'+section)
        if spec['id'] in product: return product[spec['id']]
        if spec['name'] in product: return product[spec['name']]
        raise ValueError('飞书未提供版本范围字段：'+section+'/'+role)
    version=value('version');ready=value('ready');attachments=value('attachment')
    if (not isinstance(version,str) or not version.strip() or version!=version.strip()
            or version.lower() in ('in-progress','in_progress','mixed','pending','处理中','混合')
            or version.lower().startswith(('in-progress:','in_progress:','mixed:','pending:','处理中:','混合:'))):
        raise ValueError('素材版本未就绪或为混合版本：'+section)
    if ready is not True: raise ValueError('素材版本未就绪：'+section)
    if not isinstance(attachments,list): raise ValueError('附件字段必须为列表：'+section)
    tokens=[a.get('file_token') for a in attachments if isinstance(a,dict)]
    if len(tokens)!=len(attachments) or any(not isinstance(t,str) or not t for t in tokens):
        raise ValueError('素材附件缺少有效 token：'+section)
    if len(tokens)!=len(set(tokens)): raise ValueError('素材附件 token 重复：'+section)
    return {'version':version,'ready':True,'attachment_tokens':tokens},attachments


def prepare_selected(config, sections, assets, clear=(), field_map=None, main_change=None, main_operation=None):
    """仅下载/校验本次需要的数据，未提供与明确空值分别处理。"""
    assets=Path(assets).resolve()
    product = record(config, config['product_table'], config['product_record'])
    expected_shop = config.get('source_shop')
    if not expected_shop: raise ValueError('需明确配置 source_shop')
    if product.get('店铺') != expected_shop:
        raise ValueError('飞书商品店铺与配置不符')
    mappings=image_mappings(config,sections,field_map)
    result = {}
    snapshots={}
    for section,mapping in mappings.items():
        snapshots[section]=image_snapshot(product,mapping,section)
    change=None
    if 'main' in sections and main_operation in ('append','replace_cover'):
        if main_change is None: raise ValueError('补图或换首图需要 --main-change 成功同步回执，不能猜测本轮新素材')
        change_path=Path(main_change) if isinstance(main_change,(str,Path)) else None
        change=validate_main_change(json.loads(change_path.read_text(encoding='utf-8')) if change_path else main_change)
        if ((change['base_id'],change['product_table_id'],change['product_record'],change['operation'])!=
                (config['base_id'],config['product_table'],config['product_record'],main_operation)):
            raise ValueError('主图变更回执目标或操作与本次配置不符')
        if 'main' not in snapshots: raise ValueError('增量主图需要完整素材源版本映射')
        snapshot,attachments=snapshots['main']
        if snapshot['version']!=change['source_version'] or attachment_summary(attachments)!=change['final_attachments']:
            raise ValueError('主图变更回执与完整飞书源版本或附件顺序不符')
        result['main_change']=change
        if change_path: result['main_change_path']=str(change_path.resolve())
    for section, field, key, maximum in [('main','主图','main',10),('detail','详情图','details',100)]:
        if section not in sections: continue
        if section in snapshots:
            attachments=snapshots[section][1]
        else:
            if field not in product: raise ValueError('飞书未提供本次字段：' + field)
            attachments=product[field]
        if not isinstance(attachments, list): raise ValueError('附件字段必须为列表：' + field)
        if not attachments and section not in clear:
            raise ValueError('清空图片需要明确 --clear ' + section)
        if section == 'main' and not attachments:
            raise ValueError('平台主图至少一张，不能清空')
        if len(attachments) > maximum: raise ValueError('图片数量超限：' + field)
        if section=='main' and change:
            by_token={a['file_token']:a for a in attachments}
            attachments=[by_token[a['file_token']] for a in change['incoming_assets']]
        result[key] = [owned_download(a, assets, config['product_record']+'-'+key, config) for a in attachments]
        if section=='main' and change:
            from product_state import digest_file
            if [digest_file(path) for path in result[key]]!=[a['sha256'] for a in change['incoming_assets']]:
                raise ValueError('本轮新素材下载内容与变更回执SHA不符')
        result.setdefault('source_versions',{})[section]={'mode':'unversioned/legacy'}
    if any(s in sections for s in ('price', 'delivery', 'name')):
        rows = record_set(config, config['sku_table'], config['sku_records'])
        deliveries = prepare_deliveries(config, rows, record_set) if 'delivery' in sections and 'delivery' not in clear else {}
        result['skus'] = []
        for rid in config['sku_records']:
            row = rows[rid]
            if row.get('商品记录ID') != config['product_record']:
                raise ValueError('规格属于其他商品：' + rid)
            sku = {'record_id':rid}
            if 'price' in sections:
                sku['price'] = money(row.get('商品规格价', row.get('价格', product.get('价格'))))
            if 'delivery' in sections:
                sku.update({'link':'','note':''} if 'delivery' in clear else deliveries[rid])
            if 'name' in sections:
                name = row.get('规格名称')
                if not isinstance(name,str) or not name.strip(): raise ValueError('规格名称缺失：'+rid)
                sku['name'] = name
            result['skus'].append(sku)
        if 'name' in sections and len({s['name'] for s in result['skus']}) != len(result['skus']):
            raise ValueError('规格名称重复')
    if snapshots:
        # 全部本次下载结束后复读同一范围；任何版本、ready 或 token 顺序变化都不放行。
        after=record(config,config['product_table'],config['product_record'])
        if after.get('店铺')!=expected_shop: raise ValueError('下载期间飞书商品店铺变化')
        for section,mapping in mappings.items():
            final,_=image_snapshot(after,mapping,section)
            initial=snapshots[section][0]
            if final!=initial: raise ValueError('下载期间素材版本或附件顺序变化：'+section)
            result['source_versions'][section]={**initial,'mode':'versioned',
                'table_id':config['product_table'],'record_id':config['product_record'],
                **{role+'_field_id':mapping[role]['id'] for role in ('attachment','version','ready')},
                **{role+'_field_name':mapping[role]['name'] for role in ('attachment','version','ready')}}
    if change: result['source_versions']['main']['main_change_fingerprint']=change['fingerprint']
    return result


def normalize_readback(current, sections):
    # 兼容具名的浏览器读回，同时按 record_id 建立比较键。
    if 'skus' not in current: return current
    return {s:{row['record_id']:money(row['price']) if s=='price' else row['name'] if s=='name' else
                   {k:row[k] for k in ('link','note')} for row in current['skus']}
            for s in sections}


def plan_changes(data, current, sections, wanted=None):
    wanted = wanted if wanted is not None else selected_values(data, sections)
    observed = normalize_readback(current, sections)
    changes = []
    names = {s['record_id']:s.get('platform_name') for s in current.get('skus',[])}
    for section in sections:
        if section not in observed: raise RuntimeError('页面未能回读：'+section)
        if isinstance(wanted[section],dict):
            if set(wanted[section]) != set(observed[section]): raise RuntimeError('规格ID集合不一致')
            for rid,value in wanted[section].items():
                old = observed[section][rid]
                if section == 'price': old = money(old)
                if old != value:
                    changes.append({'section':section,'record_id':rid,'platform_name':names.get(rid),
                                    'before':old,'after':value})
        elif wanted[section] != observed[section]:
            changes.append({'section':section,'before':observed[section],'after':wanted[section]})
    return {'sections':list(sections),'changes':changes,'expected':wanted,
            'source_versions':{s:v for s,v in data.get('source_versions',{}).items() if s in sections}}


def verify_current_main_approval(data, candidate):
    if data.get('main_operation') in ('append','replace_cover') and not data.get('main_change'):
        raise ValueError('增量主图缺少成功同步变更回执')
    verify_main_contract(data.get('approved_main'),candidate)
    if data.get('approved_main_path'):
        approved=json.loads(Path(data['approved_main_path']).read_text(encoding='utf-8'))
        verify_main_contract(approved,candidate)
    if data.get('main_change'):
        change=validate_main_change(data['main_change'])
        if (change['operation']!=data.get('main_operation') or change['product_record']!=data['main_target']['product_record']
                or change['source_version']!=data.get('source_versions',{}).get('main',{}).get('version')
                or change['fingerprint']!=data.get('source_versions',{}).get('main',{}).get('main_change_fingerprint')):
            raise ValueError('主图变更回执与本次操作或源版本不符')
        from product_state import digest_file
        if [digest_file(path) for path in data['main']]!=[a['sha256'] for a in change['incoming_assets']]:
            raise ValueError('主图执行文件与变更回执incoming不符')
        if data.get('main_change_path'):
            reread=validate_main_change(json.loads(Path(data['main_change_path']).read_text(encoding='utf-8')))
            if reread!=change: raise ValueError('执行期间主图变更回执发生变化')


def execute_update(data, sections, adapter, run, apply=False, writeback=None):
    run=Path(run); run.mkdir(parents=True,exist_ok=True)
    checkpoint_path=run/'checkpoint.json'
    if checkpoint_path.exists():
        state=json.loads(checkpoint_path.read_text(encoding='utf-8'))
        if state.get('stage') in ('save_attempted','platform_saved','writeback_done'):
            if state.get('applied_fingerprints') != fingerprints(data,state['sections']):
                raise RuntimeError('本轮恢复输入与保存断点不一致')
            if 'main' in state['sections']:
                approved=state.get('approved_main')
                verify_current_main_approval(data,approved)
                verify_main_contract(approved,main_contract(data['main'],data.get('main_target'),data.get('main_operation'),
                    data.get('source_versions',{}),approved['previous']))
            return resume_writeback(checkpoint_path,adapter,writeback)
        raise RuntimeError('本轮存在未完成编辑断点，先核对，不重复写入')
    atomic_json(run/'input.json',data)
    current=adapter.read(sections)
    candidate=None
    if 'main' in sections:
        if data.get('source_versions',{}).get('main',{}).get('mode')!='versioned':
            raise ValueError('主图操作需要已固定的素材源版本')
        candidate=main_contract(data['main'],data.get('main_target'),data.get('main_operation'),
                                data.get('source_versions',{}),current['main'])
        atomic_json(run/'main-approval-candidate.json',candidate)
        if apply: verify_current_main_approval(data,candidate)
    comparable=adapter.expected_values(data,sections,current)
    if not isinstance(comparable,dict): comparable=None
    plan=plan_changes(data,current,sections,comparable)
    atomic_json(run/'plan.json',plan)
    if not apply:
        return {'stage':'planned','sections':list(sections),'changes':len(plan['changes']),
                'source_versions':plan['source_versions']}
    changed=[s for s in sections if any(c['section']==s for c in plan['changes'])]
    if not changed: return {'stage':'matched_current','sections':[],'applied_fingerprints':{},'source_versions':{}}
    adapter.preflight(changed)
    checkpoint={'stage':'editing','sections':changed,'expected':{s:plan['expected'][s] for s in changed},
                'applied_fingerprints':fingerprints(data,changed),'changed':True,
                'source_versions':{s:v for s,v in data.get('source_versions',{}).items() if s in changed},
                'commit_mode':getattr(adapter,'commit_mode','save') if isinstance(getattr(adapter,'commit_mode','save'),str) else 'save'}
    if 'main' in changed: checkpoint['approved_main']=candidate
    atomic_json(run/'checkpoint.json',checkpoint)
    expected=adapter.apply(data,changed,plan)
    if candidate is not None:
        # 再算实际文件；确认记录始终来自调用端，apply 不升级候选为已批准。
        verify_current_main_approval(data,main_contract(data['main'],data['main_target'],
                             data['main_operation'],data.get('source_versions',{}),current['main']))
    guard=getattr(adapter,'before_commit',None)
    if callable(guard): guard(data,changed,current)
    # 实际适配器返回目标图片资源ID，以重开后的平台资源ID复核。
    if not isinstance(expected,dict): expected={s:plan['expected'][s] for s in changed}
    with operation('write', 'save_product', count=1):
        checkpoint.update(stage='save_attempted',expected=expected)
        atomic_json(run/'checkpoint.json',checkpoint)
        adapter.save()
        with operation('read', 'verify_saved_product', recovery=True):
            adapter.reopen()
            if normalize_readback(adapter.read(changed),changed) != expected:
                raise RuntimeError('保存后重新打开的分项结果不符；保留断点，不重复保存')
        checkpoint['stage']='platform_saved'
        atomic_json(run/'checkpoint.json',checkpoint)
        audit_record('product_save_verified', count=1)
    if writeback:
        writeback(checkpoint)
        checkpoint['stage']='writeback_done'
        atomic_json(run/'checkpoint.json',checkpoint)
    return checkpoint


def resume_writeback(path, adapter, writeback=None):
    checkpoint=json.loads(Path(path).read_text(encoding='utf-8'))
    if checkpoint['stage'] not in ('save_attempted','platform_saved','writeback_done'):
        raise RuntimeError('结果尚未核验，先人工检查平台；不自动重试保存')
    with operation('read', 'verify_saved_product', recovery=True):
        adapter.reopen()
        current=normalize_readback(adapter.read(checkpoint['sections']),checkpoint['sections'])
    if current != checkpoint['expected']:
        raise RuntimeError('平台当前结果与断点不符，禁止补回写')
    input_path=Path(path).parent/'input.json'
    if 'main' in checkpoint['sections'] and input_path.exists():
        data=json.loads(input_path.read_text(encoding='utf-8'))
        verify_current_main_approval(data,checkpoint.get('approved_main'))
        guard=getattr(adapter,'verify_saved_source',None) or getattr(adapter,'before_commit',None)
        if callable(guard):
            with operation('read','verify_saved_product_source',recovery=True):
                guard(data,checkpoint['sections'],checkpoint['expected'])
    if checkpoint['stage']=='save_attempted':
        checkpoint['stage']='platform_saved'; atomic_json(path,checkpoint)
    if checkpoint['stage']=='platform_saved' and writeback:
        writeback(checkpoint)
        checkpoint['stage']='writeback_done'; atomic_json(path,checkpoint)
    return checkpoint


def load_bindings(config, path=None):
    if path:
        rows=json.loads(Path(path).read_text(encoding='utf-8'))
    elif config.get('sku_bindings'):
        return config['sku_bindings']
    else:
        # 只复用有商品归属证据的保存读回，不按新名字猜测；当前页面仍须唯一匹配。
        evidence=ROOT/'optimized/latest.json'
        report=json.loads(evidence.read_text(encoding='utf-8')) if evidence.exists() else {}
        if report.get('draft_id') != config.get('draft_id') or not report.get('saved'):
            raise RuntimeError('缺少规格record ID与平台名称绑定；请提供 --bindings')
        rows=report.get('saved_skus',[])
    if isinstance(rows,dict): return rows
    bindings={r['record_id']:r.get('platform_name',r.get('name')) for r in rows}
    if len(bindings)!=len(rows) or any(not v for v in bindings.values()):
        raise ValueError('规格绑定重复或名称缺失')
    return bindings


class BrowserAdapter:
    def __init__(self,browser,page,config,run,bindings=None,bindings_path=None):
        self.browser=browser; self.page=page; self.config=config; self.run=run; self.bindings=deepcopy(bindings)
        self.cache={}; self.items=[]; self.url=page.url
        self.formal=bool(config.get('product_id') or config.get('submitted_product_id'))
        self.commit_mode='submit_review' if config.get('_submit_review') else 'save'
        if self.commit_mode=='submit_review' and not self.formal:
            raise ValueError('提交审核模式只允许明确正式商品ID')
        self.bindings_path=bindings_path
        self.cache=ui.load_material_cache(config)
        self._baseline_bindings=None
        self._fresh_readback=False; self._recovery_readback=False

    def persist_materials(self):
        ui.persist_material_cache(self.config,self.cache)

    def save_button(self):
        name='提交商品' if self.commit_mode=='submit_review' else ('保存' if self.formal else '保存草稿')
        return self.page.get_by_role('button',name=name,exact=True)

    def expected_values(self,data,sections,current):
        if 'main' in sections:
            identity={'shop_name':self.config['shop_name'],'product_record':self.config['product_record'],
                      'product_id':self.config.get('product_id') or self.config.get('submitted_product_id'),
                      'draft_id':self.config.get('draft_id')}
            if data.get('main_target')!=identity: raise ValueError('主图确认目标与实际编辑商品不符')
        values=selected_values(data,sections)
        image_data={'main':data.get('main',[]),'details':data.get('details',[]),'skus':[]}
        for section in sections:
            if section not in ('main','detail'): continue
            items=[i for i in ui.manifest(image_data,self.config['product_record']) if i['kind']==section]
            targets=[]
            for item in items:
                cached=ui.cached_material(item,self.cache) or {}
                resource=cached.get('image_id')
                # 当前表单真的引用该资源且预览可加载，才把旧关联作为可比值。
                if cached.get('sha256')==item['sha256'] and resource in current[section]:
                    container=ui.image_field(self.page,section)
                    loaded=container.locator('.upload-image img').evaluate_all(
                        'es=>es.every(i=>i.complete&&i.naturalWidth>0)')
                    targets.append(resource if loaded else 'sha256:'+item['sha256'])
                else: targets.append('sha256:'+item['sha256'])
            values[section]=targets
            if section=='main':
                values[section]=merge_main_resources(current['main'],targets,data.get('main_operation'))
        return values

    def before_commit(self,data,sections,previous,recovery=False):
        """独立页面回读持久状态，避免拿编辑表单中新图冒充服务器旧图。"""
        self.check_identity()
        if any(s in sections for s in ('main','detail')):
            fresh=record(self.config,self.config['product_table'],self.config['product_record'])
            if fresh.get('店铺')!=self.config['source_shop']: raise RuntimeError('提交前源商品店铺变化')
            for section,snapshot in data.get('source_versions',{}).items():
                if section not in sections: continue
                if snapshot.get('mode')!='versioned':
                    if section=='main': raise RuntimeError('提交前缺少可验证的素材源版本：'+section)
                    continue
                mapping={role:{'id':snapshot[role+'_field_id'],'name':snapshot[role+'_field_id']}
                         for role in ('attachment','version','ready')}
                # CLI 可返回字段名；准备时固定该名字，不能临时猜测。
                for role in mapping:
                    mapping[role]['name']=snapshot.get(role+'_field_name',mapping[role]['id'])
                observed,_=image_snapshot(fresh,mapping,section)
                if any(observed[k]!=snapshot[k] for k in observed):
                    raise RuntimeError('提交前素材源版本变化：'+section)
        fresh=self.fresh_fields(sections,recovery=recovery)
        if normalize_readback(fresh,sections)!=normalize_readback(previous,sections):
            raise RuntimeError('提交前服务器原字段变化或身份无法核实，禁止覆盖')

    def fresh_fields(self,sections,recovery=False):
        from browser_pages import managed_page
        bindings=self.bindings if recovery else self._baseline_bindings
        if any(s in sections for s in ('price','delivery','name')) and bindings is None:
            raise RuntimeError('提交前缺少编辑前的规格recordID绑定快照')
        with operation('read','read_fresh_product_fields',recovery=recovery):
            with managed_page(self.browser.contexts[0],'product',self.run) as page:
                ui.observe_product_reads(page,self.config)
                page.goto(self.url)
                fresh=BrowserAdapter(self.browser,page,self.config,self.run,bindings=deepcopy(bindings),bindings_path=self.bindings_path)
                fresh.cache=deepcopy(self.cache)
                fresh._baseline_bindings=deepcopy(bindings)
                result=fresh.read(sections,fresh=True,recovery=recovery)
                if 'main' in sections:
                    result['main']=fresh._last_persisted_product['main']
                return result

    def verify_saved_source(self,data,sections,expected):
        return self.before_commit(data,sections,expected,recovery=True)

    def check_identity(self):
        ui.assert_page_session(self.page)
        if not ui.guarded_editor(self.page.url,self.config):
            ui.invalidate_persisted_product(self.page)
            raise RuntimeError('当前页面不是指定商品')
        expect(self.page.get_by_text(self.config['shop_name'],exact=True)).to_be_visible()
        expect(self.page.get_by_placeholder(ui.TITLE,exact=True)).to_be_visible()

    def read(self,sections,fresh=False,recovery=False):
        self.check_identity(); result={}
        if sections:
            force=fresh or self._fresh_readback
            recover=recovery or self._recovery_readback
            persisted=ui.read_persisted_product(self.page,self.config,fresh=force,recovery=recover)
            self._fresh_readback=False;self._recovery_readback=False
            seller=persisted.get('seller_id')
            if not seller: raise RuntimeError('平台商品未返回可验证店铺身份')
            if self.cache.get('_seller_id') not in (None,seller):
                raise RuntimeError('素材缓存与当前商品店铺身份不符')
            self.cache['_seller_id']=seller
            self._last_persisted_product=deepcopy(persisted)
        if any(s in sections for s in ('price','delivery','name')):
            if self.bindings is None: self.bindings=load_bindings(self.config,self.bindings_path)
            ids=self.config['sku_records']
            if set(ids)!=set(self.bindings) or len(set(self.bindings.values()))!=len(ids):
                raise RuntimeError('规格绑定集合不符或平台名称重复')
            if self._baseline_bindings is None:
                self._baseline_bindings=deepcopy(self.bindings)
                atomic_json(self.run/'bindings-before.json',self._baseline_bindings)
            for section in sections:
                if section not in ('price','delivery','name'): continue
                result[section]={}
                for rid in ids:
                    if section=='name':
                        box=ui.sku_box(self.page,self.bindings[rid])
                        result[section][rid]=box.get_by_placeholder('请输入规格值',exact=True).input_value()
                        continue
                    row=ui.sku_row(self.page,self.bindings[rid])
                    if section=='price':
                        result[section][rid]=money(row.get_by_placeholder('请输入',exact=True).first.input_value())
                    else:
                        result[section][rid]={k:row.get_by_placeholder(p).input_value()
                                             for k,p in [('link',ui.LINK),('note',ui.NOTE)]}
            # 搜索是只读的页面筛选；恢复全部行，避免影响后续用户查看。
            ui.reset_row_search(self.page)
        for section in sections:
            if section in ('main','detail'):
                result[section]=ui.previews(ui.image_field(self.page,section))
        return result

    def preflight(self,sections):
        self.check_identity()
        button=self.save_button()
        if button.count()!=1 or not button.is_visible() or not button.is_enabled():
            raise RuntimeError('未唯一识别可用的保存按钮；正式页若只有「提交商品」，需明确 --apply --submit-review，可能重新审核')
        for section in sections:
            if section in ('main','detail'):
                if ui.image_field(self.page,section).locator('.upload-anchor:visible').count()==0:
                    raise RuntimeError('当前图片控件不支持安全替换；停止修改')
        # 规格行由 read() 已按唯一名称定位，apply 内不改名称/库存/服务。

    def apply(self,data,sections,plan):
        self.check_identity()
        image_data={'main':data.get('main',[]) if 'main' in sections else [],
                    'details':data.get('details',[]) if 'detail' in sections else [],'skus':[]}
        self.items=ui.manifest(image_data,self.config['product_record'])
        # 无论缓存有无，都先实时查询唯一素材名。找不到才上传；重复/失败立即停。
        for section in sections:
            group=[i for i in self.items if i['kind']==section]
            if group:
                container=ui.image_field(self.page,section)
                ui.probe_materials(self.page,container.locator('.upload-anchor:visible').last,
                                   group,self.cache,self.run)
        if self.items:
            ui.upload_materials(self.browser,self.config,self.items,self.cache,self.run)
            self.persist_materials()
        completed=[]
        if 'name' in sections:
            names=self.page.get_by_placeholder('请输入规格值',exact=True).evaluate_all('es=>es.map(e=>e.value)')
            for change in plan['changes']:
                if change['section']=='name' and change['after'] in names and change['after']!=self.bindings[change['record_id']]:
                    raise ValueError('新规格名称与当前其他规格冲突：'+change['after'])
        for change in plan['changes']:
            section=change['section']
            if section=='name':
                rid=change['record_id'];box=ui.sku_box(self.page,self.bindings[rid])
                name=box.get_by_placeholder('请输入规格值',exact=True)
                ui.fill_if_changed(name,change['after']);name.blur()
                self.bindings[rid]=change['after']
                atomic_json(self.run/'bindings-after.json',self.bindings)
                completed.append({'section':section,'record_id':rid})
                atomic_json(self.run/'editing-progress.json',{'saved':False,'completed':completed})
            elif section in ('price','delivery'):
                row=ui.sku_row(self.page,self.bindings[change['record_id']])
                if section=='price':
                    ui.fill_if_changed(row.get_by_placeholder('请输入',exact=True).first,change['after'])
                else:
                    for k,p in [('link',ui.LINK),('note',ui.NOTE)]:
                        ui.fill_if_changed(row.get_by_placeholder(p),change['after'][k])
                completed.append({'section':section,'record_id':change['record_id']})
                atomic_json(self.run/'editing-progress.json',{'saved':False,'completed':completed})
        expected=selected_values(data,sections)
        for section in sections:
            if section not in ('main','detail'): continue
            items=[i for i in self.items if i['kind']==section]
            if section=='main':
                old=next(c['before'] for c in plan['changes'] if c['section']=='main')
                targets=merge_main_resources([{'image_id':value} for value in old],items,data['main_operation'])
                ui.sync_main_images(self.page,ui.image_field(self.page,section),targets,self.cache,self.run)
                expected[section]=merge_main_resources(old,[self.cache[i['name']]['image_id'] for i in items],data['main_operation'])
            else:
                ui.sync_images(self.page,ui.image_field(self.page,section),items,self.cache,self.run)
                expected[section]=[self.cache[i['name']]['image_id'] for i in items]
            completed.append({'section':section})
            atomic_json(self.run/'editing-progress.json',{'saved':False,'completed':completed})
        if self.items: self.persist_materials()
        if any(s in sections for s in ('price','delivery')): ui.reset_row_search(self.page)
        return expected

    def save(self):
        self.check_identity()
        # 只点击已预检的界面按钮；不猜测或调用私有写 API。
        self.page._product_progress={'step':'submit','submit_clicked':True,
                                     'commit_mode':self.commit_mode,'expected_product':self.config['product_record']}
        ui.invalidate_persisted_product(self.page)
        try:
            self.save_button().click()
            # 等待页面明确的成功反馈；没反馈视为结果未知，禁止自动补点。
            expect(self.page.get_by_text('商品发布成功' if self.commit_mode=='submit_review' else '保存成功',exact=True)).to_be_visible(timeout=30000)
        finally:
            ui.invalidate_persisted_product(self.page)

    def reopen(self):
        ui.invalidate_persisted_product(self.page)
        with operation('read','reopen_saved_product',recovery=True):
            self.page.goto(self.url)
            self.check_identity()
            self._fresh_readback=True;self._recovery_readback=True


@contextmanager
def connected_adapter(config,run,bindings_path=None):
    from browser_pages import managed_page
    with sync_playwright() as playwright:
        browser=ui.connect(playwright,config)
        target=config.get('product_id') or config.get('submitted_product_id') or config.get('draft_id')
        if not target: raise RuntimeError('分项更新必须有明确正式商品或草稿ID')
        url='https://ark.xiaohongshu.com/app-item/good/edit/'+target
        if not (config.get('product_id') or config.get('submitted_product_id')): url+='?isDraft=true'
        if not ui.guarded_editor(url,config): raise RuntimeError('编辑地址与配置身份不符')
        # 独立页面只读载入服务端状态，既有编辑页与未保存输入不覆盖。
        with managed_page(browser.contexts[0],'product',run) as page:
            ui.observe_product_reads(page,config)
            page.goto(url)
            page.set_default_timeout(15000)
            yield BrowserAdapter(browser,page,config,run,bindings_path=bindings_path)


def writeback_selected(config,checkpoint):
    # 回写仅说明本次分项；不改执行状态、素材版本、审核/上下架状态。
    fields=lark(['base','+field-list','--base-token',config['base_id'],
                 '--table-id',config['product_table'],'--as',config.get('identity','bot')])
    if not any(f.get('field_name')=='处理结果' and f.get('type')=='text' for f in fields.get('items',[])):
        raise RuntimeError('处理结果文本字段不存在或不可写')
    message=('已保存并重新打开核对本次修改项：'+','.join(checkpoint['sections'])
             +'。本次分项指纹：'+json.dumps(checkpoint['applied_fingerprints'],ensure_ascii=False)
             +'。本次素材源版本：'+json.dumps(checkpoint.get('source_versions',{}),ensure_ascii=False)
             +'。其余字段及审核、上架状态未纳入本次核对。')
    lark(['base','+record-upsert','--base-token',config['base_id'],'--table-id',config['product_table'],
          '--record-id',config['product_record'],'--json',json.dumps({'处理结果':message},ensure_ascii=False),'--as',config.get('identity','bot')])
    if record(config,config['product_table'],config['product_record']).get('处理结果')!=message:
        raise RuntimeError('飞书处理结果回读不符；保留待回写断点')


def reject_unresolved_save(root,identity):
    for path in Path(root).glob('*/checkpoint.json'):
        state=json.loads(path.read_text(encoding='utf-8'))
        if state.get('stage')!='save_attempted': continue
        owner=path.parent/'identity.json'
        if owner.exists() and json.loads(owner.read_text(encoding='utf-8'))==identity:
            raise RuntimeError('上次保存结果待核查，请先 --resume '+str(path)+'，不重复保存或提交')


def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config',default=str(ROOT/'optimized-config.json'))
    parser.add_argument('--sections',nargs='+',choices=SECTIONS)
    parser.add_argument('--clear',nargs='*',choices=('detail','delivery'),default=[])
    parser.add_argument('--apply',action='store_true')
    parser.add_argument('--submit-review',action='store_true',help='正式修改明确提交审核；可能重新审核，必须同时 --apply')
    parser.add_argument('--writeback',action='store_true')
    parser.add_argument('--resume',help='仅补回写的checkpoint.json；仍先读当前平台')
    parser.add_argument('--bindings',help='record ID到平台名称的JSON映射')
    parser.add_argument('--field-map',help='图片版本/ready/附件字段映射；指定后严格核对，无降级')
    parser.add_argument('--main-operation',choices=MAIN_OPERATIONS,help='换首图、补图或明确换整组')
    parser.add_argument('--approved-main',help='由已授权预览/确认边界提供的主图确认记录；apply 不自动创建')
    parser.add_argument('--main-change',help='补图/换首图所需的成功素材同步回执；只消费本轮incoming')
    parser.add_argument('--prepare-only',action='store_true',help='仅固定飞书输入与版本快照，不连接浏览器')
    parser.add_argument('--runs',default=str(ROOT/'runs'))
    args=parser.parse_args(argv)
    if args.prepare_only and (args.apply or args.writeback or args.resume or args.submit_review):
        parser.error('--prepare-only 只固定输入，不与应用、回写或恢复一起使用')
    config=json.loads(Path(args.config).read_text(encoding='utf-8'))
    if args.submit_review and (not args.apply or not (config.get('product_id') or config.get('submitted_product_id'))):
        parser.error('--submit-review 必须同时 --apply 且配置明确正式商品ID')
    config['_submit_review']=args.submit_review
    if args.resume and not (args.apply and args.writeback): parser.error('恢复回写需要 --apply --writeback')
    if not args.resume and not args.sections: parser.error('必须明确 --sections')
    if set(args.clear)-set(args.sections or []): parser.error('--clear 必须属于本次修改项')
    if 'main' in (args.sections or []) and not args.main_operation:
        parser.error('主图必须明确 --main-operation')
    if 'main' in (args.sections or []) and args.main_operation in ('append','replace_cover') and not args.main_change:
        parser.error('补图或换首图需要 --main-change 成功同步回执')
    if args.apply and 'main' in (args.sections or []) and (not args.approved_main or not args.field_map):
        parser.error('主图执行需要 --approved-main 和 --field-map')
    identity={'shop_name':config['shop_name'],'product_record':config['product_record'],
              'product_id':config.get('product_id') or config.get('submitted_product_id'),
              'draft_id':config.get('draft_id')}
    with ProductLock(ROOT/'runs/locks',config['shop_name'],config['product_record']):
        if args.apply and not args.resume:
            reject_unresolved_save(ROOT/'runs',identity)
            if Path(args.runs).resolve() != (ROOT/'runs').resolve():
                reject_unresolved_save(args.runs,identity)
        if args.resume:
            checkpoint=Path(args.resume).resolve(); run=checkpoint.parent
            if json.loads((run/'identity.json').read_text(encoding='utf-8'))!=identity:
                raise RuntimeError('恢复目录属于其他店铺或商品')
        else:
            run=Path(args.runs).resolve()/(time.strftime('%Y%m%d-%H%M%S')+'-'+uuid.uuid4().hex)
            run.mkdir(parents=True,exist_ok=False); atomic_json(run/'identity.json',identity)
        if args.resume:
            with connected_adapter(config,run,args.bindings) as adapter:
                result=resume_writeback(checkpoint,adapter,lambda c:writeback_selected(config,c))
        else:
            field_map=(json.loads(Path(args.field_map).read_text(encoding='utf-8')) if args.field_map
                       and any(s in args.sections for s in ('main','detail')) else None)
            data=prepare_selected(config,args.sections,run/'assets',args.clear,field_map,args.main_change,args.main_operation)
            if 'main' in args.sections:
                data.update(main_operation=args.main_operation,main_target=identity)
                if args.approved_main:
                    data['approved_main']=json.loads(Path(args.approved_main).read_text(encoding='utf-8'))
                    data['approved_main_path']=str(Path(args.approved_main).resolve())
            atomic_json(run/'input.json',data)
            if args.prepare_only:
                result={'stage':'prepared','sections':args.sections,
                        'source_versions':data.get('source_versions',{}),
                        'fingerprints':fingerprints(data,args.sections)}
            else:
                with connected_adapter(config,run,args.bindings) as adapter:
                    result=execute_update(data,args.sections,adapter,run,args.apply,
                                          (lambda c:writeback_selected(config,c)) if args.writeback else None)
        atomic_json(run/'result.json',result)
        print(json.dumps({'run':str(run),**result},ensure_ascii=False))
        return result


if __name__=='__main__': main()
