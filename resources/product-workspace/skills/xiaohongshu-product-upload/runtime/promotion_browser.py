"""千帆单品特价页面适配；提交后复用当前页核验，不调用私有写接口。"""
from contextlib import contextmanager
from datetime import datetime
import json
from pathlib import Path
import re
import time
import urllib.parse
from collections import Counter

from playwright.sync_api import sync_playwright,expect,Error as PlaywrightError
import optimized_uploader as ui
from product_state import atomic_json,money
from browser_pages import managed_page,assert_page_session

BASE='https://ark.xiaohongshu.com/app-promotion/single-item-special-price/'
TASK_TIMEOUT_MS=120000
BATCH_CONFIRMATION=re.compile(r'上传(\d+)条(?:、删除(\d+)(?:条)?、修改(\d+)条)?规格信息，可在活动管理查看任务结果')


def completed_activity(payload,task_id,activity_id=None):
    task=payload.get('data',{}).get('task',{});result=task.get('result',{})
    if (payload.get('success') is not True or task.get('id')!=task_id or task.get('status')!=3
            or result.get('success') is not True or result.get('code') not in (None,200)):
        raise RuntimeError('活动任务未成功或任务身份不符，保留断点，不重复提交')
    if any(int(n)>0 for n in re.findall(r'失败\s*(\d+)\s*个',result.get('msg',''))):
        raise RuntimeError('活动任务存在失败规格，保留结果并只读核对')
    extra=result.get('extra_json')
    if isinstance(extra,str):
        try:extra=json.loads(extra)
        except json.JSONDecodeError as error:raise RuntimeError('活动任务返回的活动身份无法解析') from error
    actual=extra.get('groupId') if isinstance(extra,dict) else None
    if not isinstance(actual,str) or not re.fullmatch('[a-f0-9]{24}',actual) or (activity_id and actual!=activity_id):
        raise RuntimeError('后台任务返回的活动身份不符，不导航到其他活动')
    return actual


def identity_url(url,activity_id=None,create=False):
    u=urllib.parse.urlsplit(url)
    return u.scheme=='https' and u.hostname=='ark.xiaohongshu.com' and u.path==(
        '/app-promotion/single-item-special-price/create' if create else
        '/app-promotion/single-item-special-price/edit/'+str(activity_id))


def ui_time(value):
    return datetime.fromisoformat(value).strftime('%Y-%m-%d %H:%M:%S')


class PromotionBrowser:
    def __init__(self,browser,page,config,run):
        self.browser=browser;self.page=page;self.config=config;self.run=Path(run)
        self.run.mkdir(parents=True,exist_ok=True);self.active_plan=None;self.saved_snapshot=None
        self._pricing_scroller=None

    def shop(self):
        assert_page_session(self.page)
        expect(self.page.get_by_text(self.config['shop_name'],exact=True)).to_be_visible(timeout=20000)

    def guard_scope(self,plan):
        expected=self.config.get('product_id') or self.config.get('submitted_product_id')
        if plan.get('product_id')!=expected or plan.get('shop_name')!=self.config['shop_name']:
            raise RuntimeError('活动计划商品或店铺不匹配')
        changes=plan.get('changes',[])
        if any(c.get('product_id',expected)!=expected or c.get('activity_id')!=plan.get('activity_id') for c in changes):
            raise RuntimeError('活动变化跨商品或活动身份')
        targets=set(plan.get('targets',[]))
        if any(c.get('record_id') not in targets for c in changes):raise RuntimeError('活动变化超出显式目标范围')

    def query_activities(self,product_id):
        self.page.goto(BASE+'list');self.shop()
        field=self.page.get_by_placeholder('请输入商品/规格ID/名称',exact=True);field.fill(product_id)
        with self.page.expect_response(lambda r:urllib.parse.urlsplit(r.url).path.endswith('/promotion/groups') and
                (product_id in (r.request.post_data or '') or product_id in r.url),timeout=25000) as response:
            self.page.get_by_role('button',name='查询',exact=True).click()
        payload=response.value.json()
        data=payload.get('data',{})
        rows=data.get('groups')
        if payload.get('success') is not True or not isinstance(rows,list) or data.get('total')!=len(rows):
            raise RuntimeError('活动查询返回失败或分页未读完，禁止猜选')
        matches=[]
        for row in rows:
            identity=row.get('id')
            if not isinstance(identity,str) or not re.fullmatch('[a-f0-9]{24}',identity):
                raise RuntimeError('活动查询缺少稳定身份')
            matches.append({'activity_id':identity,'name':row.get('name')})
        if len({r['activity_id'] for r in matches})!=len(matches):raise RuntimeError('活动身份重复')
        atomic_json(self.run/'activity-query.json',{'product_id':product_id,'url':self.page.url,'rows':matches})
        return matches

    def snapshot(self,product_id,activity_id=None):
        matches=self.query_activities(product_id)
        if activity_id:
            matches=[entry for entry in matches if entry['activity_id']==activity_id]
        if len(matches)>1:raise RuntimeError('目标商品有多个活动，需明确冲突归属，不能选最新')
        if not matches:
            if activity_id:raise RuntimeError('指定活动未在当前商品精确搜索中出现')
            result={'product_id':product_id,'activity':None,'joined':[],'activities':[]}
        else:
            actual=matches[0]['activity_id']
            if activity_id and activity_id!=actual:raise RuntimeError('活动ID与商品查询结果不符')
            with self.page.expect_response(lambda r:urllib.parse.urlsplit(r.url).path.endswith('/promotion/selected/skus'),timeout=25000) as members:
                self.page.goto(BASE+'edit/'+actual)
            payload=members.value.json().get('data',{})
            server_rows=payload.get('targets')
            if (not isinstance(server_rows,list) or payload.get('total')!=len(server_rows)
                    or payload.get('response',{}).get('success') is not True):
                raise RuntimeError('活动规格读取不完整，禁止把未渲染成员当作新增')
            self.shop()
            inputs=self.page.get_by_placeholder('请输入活动名称',exact=True);expect(inputs).to_have_count(1)
            dates=self.page.locator('.d-daterangepicker-content input')
            expect(dates).to_have_count(2)
            start=dates.nth(0).input_value();end=dates.nth(1).input_value()
            renew=self.page.locator('input[type=checkbox]').first.is_checked()
            joined=[]
            for v in server_rows:
                pid,sid=v.get('itemId'),v.get('skuId')
                if (pid!=product_id or v.get('groupId')!=actual
                        or not isinstance(sid,str) or not re.fullmatch('[a-f0-9]{24}',sid)):
                    raise RuntimeError('活动SKU商品或活动身份无法核对；不使用其他商品成员')
                joined.append({'activity_id':actual,'product_id':pid,'platform_sku_id':sid,'promo_price':money(v['promotionPrice'])})
            if len({s['platform_sku_id'] for s in joined})!=len(joined):raise RuntimeError('活动成员身份重复')
            result={'product_id':product_id,'activity':{'activity_id':actual,'start_at':start,'end_at':end,
                      'auto_renew':renew,'name':inputs.input_value()},'joined':joined,'activities':matches}
        self.saved_snapshot=result;return result

    def _select_new(self,plan,changes):
        if not changes:return
        self.page.get_by_role('button',name='添加商品',exact=True).click()
        search=self.page.get_by_placeholder('搜索商品名称/商品ID',exact=True);search.fill(plan['product_id'])
        with self.page.expect_response(lambda r:plan['product_id'] in (r.request.post_data or '') or plan['product_id'] in r.url,timeout=25000) as response:
            search.press('Enter')
        if not isinstance(response.value.json(),dict):raise RuntimeError('商品选择查询返回格式不符')
        expect(self.page.locator('.goods-cell-id')).to_have_count(1)
        product=self.page.locator('.ths-row').filter(has=self.page.get_by_text('商品ID：'+plan['product_id'],exact=True))
        expect(product).to_have_count(1)
        product.get_by_role('button',name='Expand',exact=True).click()
        remaining={c['platform_sku_id'] for c in changes}
        viewport=self.page.locator('.ths-table-body:visible')
        expect(viewport).to_have_count(1)
        viewport.evaluate('(e)=>{e.scrollTop=0}')
        self.page.wait_for_timeout(100)
        for turn in range(100):
            visible=viewport.evaluate('''e=>{const box=e.getBoundingClientRect();return [...e.querySelectorAll('.ths-row')]
                .filter(r=>{let b=r.getBoundingClientRect();return b.top>=box.top&&b.bottom<=box.bottom})
                .map(r=>r.innerText.match(/规格ID：([a-f0-9]{24})/)?.[1]).filter(Boolean)}''')
            for sid in visible:
                if sid not in remaining:continue
                row=self.page.locator('.ths-row').filter(has=self.page.get_by_text('规格ID：'+sid,exact=True))
                if not row.count():continue
                expect(row).to_have_count(1)
                # 只勾稳定SKU ID，整商品与表头的checkbox均不操作。
                checkbox=row.locator('input[type=checkbox]');expect(checkbox).to_have_count(1)
                if not checkbox.is_enabled():raise RuntimeError('目标规格不可加入，保留页面校验提示：'+sid)
                if not checkbox.is_checked():row.locator('label.custom-checkbox').click()
                expect(checkbox).to_be_checked();remaining.remove(sid)
            if not remaining:break
            movement=viewport.evaluate('''e=>{let old=e.scrollTop;
                e.scrollTop+=Math.max(84,e.clientHeight*.6);return {old,now:e.scrollTop}}''')
            if not movement or movement['old']==movement['now']:
                raise RuntimeError('选品列表未找到全部指定SKU：'+','.join(sorted(remaining)))
            self.page.wait_for_timeout(100)
        button=self.page.get_by_role('button',name=re.compile(r'^\s*确认选择\s*\('+str(len(changes))+r'\)\s*$'))
        expect(button).to_have_count(1)
        try:
            button.click(timeout=5000)
        except Exception:
            button.evaluate('(el)=>el.click()')

    def _price_input(self,product_id,sku_id):
        wrapper=self.page.locator('[name='+json.dumps(product_id+'_'+sku_id)+']')
        target=wrapper.get_by_placeholder('请输入促销价',exact=True)
        if target.count()==1 and target.is_visible():return target
        viewport=self._pricing_viewport(product_id)
        viewport.evaluate('(e)=>{e.scrollTop=0}')
        for _ in range(200):
            row=self.page.locator('tr:visible').filter(has=self.page.get_by_text('规格ID：'+sku_id,exact=True))
            if row.count()==1:
                target=row.get_by_placeholder('请输入促销价',exact=True)
                if target.count()==1 and target.is_visible():
                    box=target.bounding_box(); vbox=viewport.bounding_box()
                    if box and vbox and box['y']>=vbox['y'] and box['y']+box['height']<=vbox['y']+vbox['height']:
                        return target
            movement=viewport.evaluate('(e)=>{let old=e.scrollTop;e.scrollTop+=Math.max(80,e.clientHeight*.35);return {old,now:e.scrollTop}}')
            if movement['old']==movement['now']:
                row=self.page.locator('tr:visible').filter(has=self.page.get_by_text('规格ID：'+sku_id,exact=True))
                if row.count()==1:
                    target=row.get_by_placeholder('请输入促销价',exact=True)
                    expect(target).to_be_visible();return target
                break
            self.page.wait_for_timeout(120)
        raise RuntimeError('促销价列表未找到指定规格：'+sku_id)

    def _product_row(self,product_id):
        group=self.page.locator('tr:visible').filter(has=self.page.get_by_text('商品ID：'+product_id,exact=True)).filter(
            has_not=self.page.get_by_text(re.compile('^规格ID：')))
        expect(group).to_have_count(1)
        return group

    def _pricing_viewport(self,product_id):
        if self._pricing_scroller is not None and self._pricing_scroller.evaluate('(e)=>e.isConnected'):
            return self._pricing_scroller
        rows=self.page.locator('tr:visible').filter(has=self.page.get_by_text('商品ID：'+product_id,exact=True)).filter(
            has=self.page.get_by_text(re.compile('^规格ID：')))
        if rows.count():
            anchor=rows.first
        else:
            group=self._product_row(product_id)
            group.locator('td').first.locator('span.d-icon').last.click()
            anchor=group
        viewport=anchor.evaluate_handle('''e=>{let p=e.parentElement;while(p){
            if(['auto','scroll'].includes(getComputedStyle(p).overflowY)&&p.scrollHeight>p.clientHeight)return p;
            p=p.parentElement;}return null}''').as_element()
        if viewport is None:raise RuntimeError('未识别促销价表格滚动容器')
        self._pricing_scroller=viewport
        return viewport

    def _collect_prices(self,plan):
        wanted={c['platform_sku_id'] for c in plan['changes']}
        if not wanted:return {}
        viewport=self._pricing_viewport(plan['product_id'])
        values={}
        def scan_rows():
            rows=viewport.evaluate('''e=>[...e.querySelectorAll('tr')].map(r=>({
                sku:r.innerText.match(/规格ID：([a-f0-9]{24})/)?.[1],
                product:r.innerText.match(/商品ID：([a-f0-9]{24})/)?.[1],
                price:r.querySelector('input[placeholder="请输入促销价"]')?.value})).filter(r=>r.sku)''')
            for row in rows:
                if row['product']!=plan['product_id']:raise RuntimeError('促销价行属于其他商品')
                if row['sku'] in wanted:
                    value=money(row['price'])
                    if row['sku'] in values and values[row['sku']]!=value:
                        raise RuntimeError('核对期间促销价发生变化')
                    values[row['sku']]=value
        # 第 1 轮：从顶到底；如因虚拟列表渲染延迟仍有缺失，第 2 轮从底到顶补扫
        for direction in (1, -1):
            if direction == 1:
                viewport.evaluate('(e)=>{e.scrollTop=0;e.dispatchEvent(new Event("scroll"))}')
            else:
                viewport.evaluate('(e)=>{e.scrollTop=e.scrollHeight;e.dispatchEvent(new Event("scroll"))}')
            self.page.wait_for_timeout(250)
            for _ in range(240):
                self.page.wait_for_timeout(120)
                scan_rows()
                if set(values)==wanted:return values
                movement=viewport.evaluate(
                    '(e,d)=>{const old=e.scrollTop;const step=Math.max(100,Math.min(180,e.clientHeight*.35));e.scrollTop=old+d*step;e.dispatchEvent(new Event("scroll"));return {old,now:e.scrollTop}}',
                    direction
                )
                if movement['old']==movement['now']:
                    self.page.wait_for_timeout(200)
                    scan_rows()
                    if set(values)==wanted:return values
                    break
        raise RuntimeError('促销价回读不完整，不能把未渲染规格当作已核对')

    def _safe_screenshot(self, filename):
        try:
            self.page.screenshot(path=str(self.run/filename), full_page=False, timeout=5000)
        except Exception as error:
            atomic_json(self.run/(filename.replace('.png', '')+'-screenshot-status.json'),
                        {'status':'unavailable','reason':str(error)[:500]})

    def fill(self,plan):
        self.guard_scope(plan);self.active_plan=plan
        self._pricing_scroller=None
        self.page.set_viewport_size({'width': 1600, 'height': 1100})
        activity_id=plan.get('activity_id')
        self.page.goto(BASE+('edit/'+activity_id if activity_id else 'create'));self.shop()
        self._safe_screenshot('before-fill.png')
        if not identity_url(self.page.url,activity_id,not bool(activity_id)):raise RuntimeError('活动编辑页身份不符')
        if not activity_id:
            name=plan.get('activity_name') or ('英语读后续写专题特价-'+self.run.name[-12:])
            self.page.get_by_placeholder('请输入活动名称',exact=True).fill(name)
            dates=self.page.locator('.d-daterangepicker-content input');expect(dates).to_have_count(2)
            for i,key in enumerate(('start_at','end_at')):
                dates.nth(i).fill(ui_time(plan['activity'][key]));dates.nth(i).press('Enter');dates.nth(i).blur()
            self.page.get_by_placeholder('请输入活动名称',exact=True).click()
            renew=self.page.locator('input[type=checkbox]').first
            if renew.is_checked()!=plan['activity']['auto_renew']:
                if not renew.is_enabled():raise RuntimeError('自动续期设置无法修改')
                renew.locator('..').locator('.d-checkbox-simulator').click()
            confirmation=self.page.locator('.d-modal:visible').filter(has_text='确认关闭自动续期？')
            if confirmation.count():
                expect(confirmation).to_have_count(1)
                confirmation.get_by_role('button',name='确定',exact=True).click()
                expect(confirmation).not_to_be_visible()
            expect(renew).to_be_checked(checked=plan['activity']['auto_renew'])
        else:
            self.page.get_by_text('新增商品',exact=True).click() if any(c['operation']=='join' for c in plan['changes']) else None
        joins=[c for c in plan['changes'] if c.get('operation',c.get('action'))=='join']
        self._select_new(plan,joins)
        changes=plan['changes']
        bulk=None
        if not activity_id and changes:
            bulk=Counter(c['promo_price'] for c in changes).most_common(1)[0][0]
            target=self._product_row(plan['product_id']).get_by_placeholder('请输入促销价',exact=True)
            target.fill(bulk);target.blur()
        for change in changes:
            if bulk==change['promo_price']:continue
            target=self._price_input(plan['product_id'],change['platform_sku_id'])
            target.fill(change['promo_price']);target.blur()
            if money(target.input_value())!=money(change['promo_price']):raise RuntimeError('促销价填写回读不符')
        form=self.read_form(plan);atomic_json(self.run/'filled-form.json',form)
        self._safe_screenshot('after-fill.png')

    def read_form(self,plan):
        self.shop();dates=self.page.locator('.d-daterangepicker-content input')
        values=self._collect_prices(plan)
        if any(values.get(c['platform_sku_id'])!=money(c['promo_price']) for c in plan['changes']):
            raise RuntimeError('促销价与冻结计划不符')
        actual={'start_at':dates.nth(0).input_value(),'end_at':dates.nth(1).input_value(),
                'auto_renew':self.page.locator('input[type=checkbox]').first.is_checked(),
                'activity_name':self.page.get_by_placeholder('请输入活动名称',exact=True).input_value(),
                'prices':values,'submitted':False,'dependencies':plan.get('dependencies',[])}
        for i,key in enumerate(('start_at','end_at')):
            if actual[key]!=ui_time(plan['activity'][key]):raise RuntimeError('活动时间与冻结计划不符')
        if actual['auto_renew']!=plan['activity']['auto_renew']:raise RuntimeError('自动续期与冻结计划不符')
        return actual

    def commit(self,plan):
        self.guard_scope(plan)
        if plan.get('dependencies'):raise RuntimeError('尚有未加入目标，禁止提交部分活动')
        self.read_form(plan)
        if not identity_url(self.page.url,plan.get('activity_id'),not bool(plan.get('activity_id'))):raise RuntimeError('提交目标活动不符')
        button=self.page.get_by_role('button',name='提交' if plan.get('activity_id') else '创建',exact=True)
        expect(button).to_have_count(1);button.click()
        modal=self.page.locator('.d-modal:visible')
        expect(modal).to_have_count(1,timeout=8000)
        text=modal.inner_text()
        if re.search(r'您设置的(?:优惠|店铺优惠)折扣低于5折',text):
            atomic_json(self.run/'discount-warning.json',{'text':text,'prices':plan['changes']})
            modal.get_by_role('button',name='确定',exact=True).click()
        elif not BATCH_CONFIRMATION.search(text):
            raise RuntimeError('未知活动提交提示，保留页面：'+text)
        confirmation=self.page.locator('.d-modal:visible').filter(has_text=BATCH_CONFIRMATION)
        expect(confirmation).to_have_count(1,timeout=8000)
        text=confirmation.inner_text();counts=BATCH_CONFIRMATION.search(text)
        uploads,deletes,updates=(int(n or 0) for n in counts.groups())
        joins=sum(c.get('operation',c.get('action'))=='join' for c in plan['changes'])
        reprices=sum(c.get('operation',c.get('action'))=='reprice' for c in plan['changes'])
        if deletes or uploads>joins or updates>reprices or (not plan.get('activity_id') and uploads!=len(plan['changes'])):
            raise RuntimeError('批量确认的新增、修改或删除数量超出计划，不确认提交')
        atomic_json(self.run/'batch-confirmation.json',{'text':text,'uploads':uploads,'deletes':deletes,'updates':updates})
        observations={};errors=[]
        def observe(response):
            if not urllib.parse.urlsplit(response.url).path.endswith('/long_task/task/detail'):return
            try:
                payload=response.json()
                task=payload.get('data',{}).get('task',{})
                if not isinstance(task.get('id'),str):raise ValueError('任务回执缺少ID')
                previous=observations.get(task['id'],{}).get('data',{}).get('task',{})
                if previous.get('status')!=3:
                    observations[task['id']]=payload
            except (ValueError,AttributeError,TypeError,PlaywrightError) as error:
                errors.append(str(error))
        self.page.on('response',observe)
        try:
            with self.page.expect_response(lambda r:urllib.parse.urlsplit(r.url).path.endswith('/long_task/task/submit'),timeout=25000) as submitted:
                confirmation.get_by_role('button',name='确定',exact=True).click()
            payload=submitted.value.json()
            atomic_json(self.run/'submitted-task.json',payload)
            task_id=payload.get('data',{}).get('task_id')
            if payload.get('success') is not True or not isinstance(task_id,str) or not task_id:
                raise RuntimeError('活动任务提交未确认，先查后台任务，不重复创建')
            deadline=time.monotonic()+TASK_TIMEOUT_MS/1000
            while time.monotonic()<deadline:
                result=observations.get(task_id)
                if result:
                    task=result['data']['task']
                    if result.get('success') is not True or task.get('result',{}).get('success') is False:
                        atomic_json(self.run/'completed-task.json',result)
                        raise RuntimeError('后台活动任务失败，保留断点，不重复提交')
                    if task.get('status')==3:
                        atomic_json(self.run/'completed-task.json',result)
                        completed_activity(result,task_id,plan.get('activity_id'))
                        return
                self.page.wait_for_timeout(100)
            atomic_json(self.run/'task-pending.json',{'task_id':task_id,'observations':observations,'errors':errors})
            raise RuntimeError('活动任务结果未知，保留断点，先只读核验，不重复提交')
        finally:
            self.page.remove_listener('response',observe)

    def confirm(self,plan):
        activity_id=plan.get('activity_id')
        completed=self.run/'completed-task.json'
        if completed.exists():
            submitted=json.loads((self.run/'submitted-task.json').read_text(encoding='utf-8'))
            activity_id=completed_activity(json.loads(completed.read_text(encoding='utf-8')),submitted['data']['task_id'],activity_id)
        snapshot=self.snapshot(plan['product_id'],activity_id)
        activity=snapshot.get('activity')
        if not activity:return {'verified':False}
        if not plan.get('activity_id'):
            expected=json.loads((self.run/'filled-form.json').read_text(encoding='utf-8'))['activity_name']
            if activity['name']!=expected:raise RuntimeError('新活动名称与冻结提交表单不符')
        prices={s['platform_sku_id']:s['promo_price'] for s in snapshot['joined']}
        if any(prices.get(c['platform_sku_id'])!=money(c['promo_price']) for c in plan['changes']):return {'verified':False}
        before_path=self.run/'snapshot.json'
        if before_path.exists() and plan.get('activity_id'):
            before=json.loads(before_path.read_text(encoding='utf-8'))
            changed={c['platform_sku_id'] for c in plan['changes']}
            untouched={s['platform_sku_id']:s['promo_price'] for s in before['joined'] if s['platform_sku_id'] not in changed}
            if any(prices.get(sid)!=value for sid,value in untouched.items()):
                raise RuntimeError('已有活动的非目标规格发生变化，不能确认成功')
            expected_ids={s['platform_sku_id'] for s in before['joined']}|changed
            if set(prices)!=expected_ids:raise RuntimeError('活动成员集合超出本次增量范围')
        for key in ('start_at','end_at'):
            if ui_time(activity[key])!=ui_time(plan['activity'][key]):return {'verified':False}
        if activity['auto_renew']!=plan['activity']['auto_renew']:return {'verified':False}
        return {'verified':True,'activity_id':activity['activity_id'],'joined':snapshot['joined']}


@contextmanager
def connected(config,run,review=False):
    with sync_playwright() as pw:
        browser=ui.connect(pw,config)
        with managed_page(browser.contexts[0],'promotion',run,review=review) as page:
            yield PromotionBrowser(browser,page,config,run)
