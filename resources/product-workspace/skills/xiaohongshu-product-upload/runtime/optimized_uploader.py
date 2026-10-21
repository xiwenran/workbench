"""按素材唯一名选择图片、批量填共用值；仅创建／修改草稿，不提交商品。"""
import argparse
from collections import Counter
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import time
import urllib.parse
import urllib.request
import uuid

from playwright.sync_api import sync_playwright, expect
from uploader import ROOT, bit_json, close_upload_drawers, field, log, prepare, price_text
from product_state import atomic_json, ProductLock, assert_no_terminal

BOXES = '[id^="anchor-cell-variantValue"][id$="-value"]'
TITLE = '系统已自动在商品标题前拼接品牌名称，请勿重复填写品牌名称。'
LINK = re.compile('请输入准确的发货内容链接')
NOTE = re.compile('请输入准确的发货内容说明')


class MaterialNotFound(RuntimeError):
    pass


def write_json(path, data):
    atomic_json(path, data)


def draft_ledger(config):
    owner = json.dumps([config['shop_name'], config['product_record']], ensure_ascii=False)
    return ROOT / 'runs' / ('draft-ledger-' + hashlib.sha256(owner.encode()).hexdigest() + '.json')


def material_scope(config):
    return hashlib.sha256(json.dumps([config['shop_name'], config['window_id']],
                                    ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def load_material_cache(config):
    scope={'window_id':config['window_id'],'shop_name':config['shop_name']}
    cache={}
    legacy=ROOT/'optimized/material-cache.json'
    if legacy.exists():
        old=json.loads(legacy.read_text(encoding='utf-8'))
        if old.get('_scope')==scope: cache.update(old)
    index=ROOT/'runs/material-index.json'
    if index.exists(): cache.update(json.loads(index.read_text(encoding='utf-8')).get(material_scope(config),{}))
    cache['_scope']=scope
    if config.get('seller_id'):
        if cache.get('_seller_id') not in (None, config['seller_id']):
            raise RuntimeError('素材缓存 seller 与当前店铺不符')
        cache['_seller_id'] = config['seller_id']
    return cache


def persist_material_cache(config, cache):
    with ProductLock(ROOT/'runs/locks',config['shop_name'],'material-index'):
        path=ROOT/'runs/material-index.json'
        index=json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}
        key=material_scope(config)
        index[key]={**index.get(key,{}),**cache}
        write_json(path,index)


def probe_materials(page, opener, items, cache, evidence):
    for item in items:
        try:
            _select_material_batch(page,opener,[item],cache,evidence,resolve_only=True)
        except MaterialNotFound:
            close_upload_drawers(page)
            if item['name'] in cache:
                raise RuntimeError('已上传素材尚未唯一查到，保留断点，禁止重复上传：' + item['name'])
            cache.pop(item['name'],None)


def image_id(url):
    parsed = urllib.parse.urlsplit(url)
    if not parsed.path.startswith('/arkgoods/'):
        raise ValueError('未识别的商品图片资源地址')
    return parsed.path


def observe_product_reads(page, config):
    """仅在初次进入编辑页前安装；请求对象只保留在当前页面内存。"""
    product_id = config.get('product_id') or config.get('submitted_product_id') or config.get('draft_id')
    if not product_id:
        raise RuntimeError('只读商品回验需要明确商品ID')
    def observed(response):
        parsed = urllib.parse.urlsplit(response.url)
        request = response.request
        if (parsed.scheme == 'https' and parsed.hostname == 'ark.xiaohongshu.com'
                and parsed.path.endswith('/product/publish_render') and request.method in ('GET', 'POST')):
            # 不把会话凭据、请求头或请求体写入任何回执或磁盘。
            payload = response.json()
            parsed_product(payload, product_id)
            page._product_read_request = request
    page.on('response', observed)


def parsed_product(payload, product_id):
    if payload.get('success') is not True:
        raise RuntimeError('商品只读回验失败')
    data = payload.get('data')
    if isinstance(data, str):
        data = json.loads(data)
    if not isinstance(data, dict):
        raise RuntimeError('商品只读响应结构异常')
    item = data.get('product', {}).get('productDetail', {}).get('item', {})
    if item.get('itemId') != product_id or not item.get('sellerId'):
        raise RuntimeError('商品只读响应的商品或卖家身份不符')
    images = item.get('images')
    if not isinstance(images, list):
        raise RuntimeError('商品只读响应缺少主图列表')
    main = []
    for value in images:
        path = value.get('path')
        if not isinstance(path, str) or not path.lstrip('/').startswith('arkgoods/'):
            raise RuntimeError('商品只读主图资源异常')
        main.append('/' + path.lstrip('/'))
    return {'main': main, 'seller_id': item['sellerId']}


def read_persisted_product(page, config):
    """重放已观察的官方只读请求，保持当前编辑表单与导航位置。"""
    if not guarded_editor(page.url, config):
        raise RuntimeError('只读回验页面不是指定商品')
    request = getattr(page, '_product_read_request', None)
    if request is None:
        raise RuntimeError('未观察到官方商品只读请求；保留表单，禁止导航或使用旧缓存代替')
    parsed = urllib.parse.urlsplit(request.url)
    if (parsed.scheme != 'https' or parsed.hostname != 'ark.xiaohongshu.com'
            or not parsed.path.endswith('/product/publish_render') or request.method not in ('GET', 'POST')):
        raise RuntimeError('商品只读请求身份异常')
    response = page.context.request.fetch(request, timeout=30000, max_redirects=0)
    try:
        if not response.ok:
            raise RuntimeError('官方商品只读请求失败，保留当前表单')
        return parsed_product(response.json(), config.get('product_id') or
                              config.get('submitted_product_id') or config.get('draft_id'))
    finally:
        response.dispose()


def manifest(data, product_id):
    items = []
    groups = [('main', str(i), p) for i, p in enumerate(data['main'])]
    groups += [('detail', str(i), p) for i, p in enumerate(data['details'])]
    groups += [('sku', s['record_id'], s['image']) for s in data['skus']]
    for kind, owner, path in groups:
        path = Path(path)
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        key = f'{kind}:{owner}'
        # 即使不同附件原名相同，也按商品、用途、规格记录及内容指纹区分。
        name = f'{product_id}_{kind}_{owner}_{digest[:16]}{path.suffix.lower()}'
        items.append(dict(key=key, kind=kind, owner=owner, path=str(path), sha256=digest, name=name))
    if len({i['name'] for i in items}) != len(items):
        raise ValueError('素材唯一名发生重复')
    return items


def connect(playwright, config):
    port = bit_json(config, '/browser/ports').get(config['window_id'])
    if not port or not 0 < int(port) < 65536:
        raise RuntimeError('指定比特窗口未打开')
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(f'http://127.0.0.1:{port}/json/version', timeout=10) as response:
        ws = json.load(response)['webSocketDebuggerUrl']
    if urllib.parse.urlsplit(ws).hostname not in ('localhost', '127.0.0.1'):
        raise RuntimeError('调试连接不是本机地址')
    browser = playwright.chromium.connect_over_cdp(ws, timeout=15000)
    return browser


def guarded_editor(url, config):
    u = urllib.parse.urlsplit(url)
    if u.scheme != 'https' or u.hostname != 'ark.xiaohongshu.com':
        return False
    query = urllib.parse.parse_qs(u.query)
    product_id = config.get('product_id') or config.get('submitted_product_id')
    if product_id:
        return u.path == '/app-item/good/edit/' + product_id and not query.get('isDraft')
    if config.get('draft_id'):
        return u.path == '/app-item/good/edit/' + config['draft_id'] and query.get('isDraft') == ['true']
    return (u.path == '/app-item/good/create'
            and query.get('similarSpuId') == [config.get('template_product_id')]
            and bool(config.get('template_product_id')))


def editor_page(browser, config):
    pages = [p for c in browser.contexts for p in c.pages if guarded_editor(p.url, config)]
    if len(pages) > 1:
        raise RuntimeError('同一目标有多个编辑页，停止选择')
    if not pages:
        raise RuntimeError('请先打开指定草稿或发布相似品页面')
    page = pages[0]
    page.set_default_timeout(15000)
    expect(page.get_by_text(config['shop_name'], exact=True)).to_be_visible()
    expect(page.get_by_placeholder(TITLE, exact=True)).to_be_visible()
    if '电子资源 > 课件/教案/手抄报' not in page.locator('body').first.inner_text():
        raise RuntimeError('类目与样机不一致')
    return page


def sku_box(page, name):
    inputs = page.get_by_placeholder('请输入规格值', exact=True)
    indexes = [i for i, value in enumerate(inputs.evaluate_all('es=>es.map(e=>e.value)')) if value == name]
    if len(indexes) != 1:
        raise RuntimeError('规格名称无法唯一对应：' + name)
    return inputs.nth(indexes[0]).locator('xpath=ancestor::div[starts-with(@id,"anchor-cell-variantValue")][1]')


def sku_row(page, name):
    # 首列精确匹配，避免「动作」误命中「动作描写」等规格。
    rows = page.locator('tbody tr').filter(has=page.locator('td').get_by_text(name, exact=True))
    if rows.count() != 1:
        # 大规格表按需渲染行，用页面自己的搜索定位，而不是依赖滚动位置。
        search = page.get_by_placeholder('条形码/规格ID/规格名称', exact=True)
        search.fill(name)
        search.press('Enter')
    expect(rows).to_have_count(1)
    return rows


def reset_row_search(page):
    search = page.get_by_placeholder('条形码/规格ID/规格名称', exact=True)
    if search.input_value():
        search.fill('')
        search.press('Enter')
        total = page.get_by_placeholder('请输入规格值', exact=True).evaluate_all('es=>es.filter(e=>e.value).length')
        if total > 1:
            expect(page.locator('tbody tr').first).to_be_visible()
            expect(page.locator('tbody tr')).not_to_have_count(1)


def previews(container):
    return [image_id(u) for u in container.locator('.upload-image img').evaluate_all(
        'es=>es.map(e=>e.getAttribute("data-src")||e.src)')]


def image_field(page, kind):
    if kind == 'main':
        # 主图和透明图属于同一个表单行，选择正式主图上传器。
        return field(page, '商品主图').locator('.product-images-container .material-space').first
    return field(page, '详情页图片')


def remove_previews(page, container):
    images = container.locator('.upload-image')
    for n in range(images.count(), 0, -1):
        images.last.hover()
        action = page.locator('.trigger-opera__item:visible').filter(has=page.get_by_text('删除', exact=True))
        expect(action).to_have_count(1)
        action.click()
        expect(images).to_have_count(n - 1)


def file_batches(paths, max_bytes=20 * 1024 * 1024, max_count=50):
    if max_bytes <= 0 or max_count <= 0:
        raise ValueError('批次数量和字节上限必须大于零')
    batches = []; current = []; size = 0
    for path in paths:
        amount = Path(path).stat().st_size
        if amount > max_bytes:
            raise ValueError('单个文件超过传输批次限制')
        if current and (size + amount > max_bytes or len(current) >= max_count):
            batches.append(current); current = []; size = 0
        current.append(path); size += amount
    if current:
        batches.append(current)
    return batches


def platform_name_pattern(name):
    path = Path(name)
    if path.suffix.lower() in ('.jpg', '.jpeg'):
        return re.compile('^' + re.escape(path.stem) + r'\.(?:jpg|jpeg)$')
    return re.compile('^' + re.escape(name) + '$')


def upload_materials(browser, config, items, cache, evidence):
    """从独立图片空间一次上传，不把所有素材误带入某个商品字段。"""
    checkpoint = Path(evidence) / 'material-cache.json'
    if checkpoint.exists():
        prior = json.loads(checkpoint.read_text(encoding='utf-8'))
        if prior.get('_scope') != cache.get('_scope'):
            raise RuntimeError('素材断点所属店铺或窗口不符')
        for item in items:
            if item['name'] in prior:
                cached = prior[item['name']]
                if cached.get('sha256') != item['sha256']:
                    raise RuntimeError('素材断点SHA冲突')
                cache[item['name']] = cached
    missing = [i for i in items if i['name'] not in cache]
    unresolved = [i for i in items if i['name'] in cache and not cache[i['name']].get('image_id')]
    if unresolved:
        raise RuntimeError('已有上传断点尚未解析资源ID，先在原编辑页只读查询，禁止再次上传')
    if not missing:
        return
    from browser_pages import managed_page
    with managed_page(browser.contexts[0], 'product', evidence) as page:
        page.goto('https://ark.xiaohongshu.com/app-system/pictureSpace')
        _upload_missing(page, config, missing, cache, evidence)
    editors = [p for p in browser.contexts[0].pages if not p.is_closed() and guarded_editor(p.url, config)]
    if len(editors) != 1:
        raise RuntimeError('上传成功，但原编辑页不唯一；保留断点先只读核对')
    for item in missing:
        editor = editors[0]
        _select_material_batch(editor, image_field(editor, item['kind'] if item['kind'] != 'sku' else 'main')
                               .locator('.upload-anchor:visible').last, [item], cache, evidence, resolve_only=True)
        persist_material_cache(config, cache)


def _upload_missing(page, config, missing, cache, evidence):
    page.set_default_timeout(15000)
    expect(page.get_by_text(config['shop_name'], exact=True)).to_be_visible()
    if not cache.get('_seller_id'):
        raise RuntimeError('上传前缺少已核验的卖家身份；请先通过该店正式商品只读核验建立素材索引，或配置已核实的 seller_id 后重试')
    upload = page.get_by_role('dialog').filter(visible=True)
    if not upload.count():
        page.get_by_role('button', name='上传本地图片', exact=True).click()
    expect(upload).to_be_visible()
    staging = evidence / 'upload-files'; staging.mkdir(exist_ok=True)
    files = []
    for item in missing:
        path = staging / item['name']
        if not path.exists():
            try:
                os.link(item['path'], path)
            except OSError as error:
                if error.errno not in (errno.EXDEV, errno.EPERM, errno.EACCES, errno.ENOTSUP):
                    raise
                shutil.copyfile(item['path'], path)
        if hashlib.sha256(path.read_bytes()).hexdigest() != item['sha256']:
            raise RuntimeError('待上传素材内容与清单不一致')
        files.append(str(path))
    automatic_close = upload.locator('input[type=checkbox]')
    if automatic_close.count() == 1:
        automatic_close.uncheck()
    completed = 0
    by_name = {i['name']: i for i in missing}
    for batch in file_batches(files):
        for path in batch:
            item = by_name[Path(path).name]
            cache[item['name']] = {'sha256': item['sha256'], 'key': item['key'], 'upload_state': 'started'}
        write_json(evidence / 'material-cache.json', cache)
        persist_material_cache(config, cache)
        page._product_progress = {'step': 'upload', 'submit_clicked': False,
                                  'materials': {i['name']: cache[i['name']] for i in missing if i['name'] in cache}}
        upload.locator('input[type=file]').set_input_files(batch)
        completed += len(batch)
        expect(upload.get_by_text(re.compile(rf'本次共成功上传\s*{completed}\s*个文件'))).to_be_visible(timeout=1800000)
        for path in batch:
            item = by_name[Path(path).name]
            cache[item['name']].update(upload_state='uploaded')
        write_json(evidence / 'material-cache.json', cache)
        persist_material_cache(config, cache)
        log('material_upload_batch_verified', uploaded=completed, total=len(files))
    for item in missing:
        row = upload.locator('tbody tr').filter(has=page.get_by_text(item['name'], exact=True))
        if row.count() > 1:
            raise RuntimeError('上传列表出现重名文件')
        if row.count() == 1:
            expect(row).to_contain_text('上传成功')
    # 成功项先落盘，确认窗口失败时不自动重复上传。
    write_json(evidence / 'material-cache.json', cache)
    upload.get_by_role('button', name='关闭', exact=True).click()
    expect(upload).not_to_be_visible()
    log('materials_uploaded_once', count=len(missing))


def select_materials(page, opener, items, cache, evidence):
    chosen = {}
    for start in range(0, len(items), 50):
        chosen.update(_select_material_batch(page, opener, items[start:start + 50], cache, evidence))
    return chosen


def verified_material(payload, item, cache, resource=None):
    rows = payload.get('data', {}).get('directoryManageables', [])
    if payload.get('success') is not True or payload.get('data', {}).get('total') != 1 or len(rows) != 1:
        raise RuntimeError('素材查询不是唯一一张：' + item['name'])
    row = rows[0]; meta = row.get('additionalData', {})
    seller = cache.get('_seller_id')
    if not seller or row.get('sellerId') != seller:
        raise RuntimeError('素材seller归属未核实或不匹配')
    name = row.get('name', '') + meta.get('extension', '')
    if not platform_name_pattern(item['name']).fullmatch(name):
        raise RuntimeError('素材名称与SHA映射不符')
    from PIL import Image
    with Image.open(item['path']) as image:
        dimensions = image.size
    if (int(meta.get('width', 0)), int(meta.get('height', 0))) != dimensions:
        raise RuntimeError('素材尺寸与本地文件不符')
    if hashlib.sha256(Path(item['path']).read_bytes()).hexdigest() != item['sha256']:
        raise RuntimeError('素材文件SHA变化')
    actual = image_id(meta.get('link', ''))
    prior = cache.get(item['name'], {})
    if prior.get('sha256') not in (None, item['sha256']) or prior.get('image_id') not in (None, actual):
        raise RuntimeError('素材缓存指纹或资源ID冲突')
    if resource is not None and actual != resource:
        raise RuntimeError('素材卡片与目录资源ID不一致')
    return {'sha256': item['sha256'], 'key': item['key'], 'image_id': actual,
            'seller_id': seller, 'width': dimensions[0], 'height': dimensions[1],
            'platform_name': name, 'upload_state': 'resolved'}


def cached_material(item, cache):
    entry = cache.get(item['name'], {})
    if (entry.get('image_id') and entry.get('seller_id') == cache.get('_seller_id')
            and entry.get('seller_id') and entry.get('sha256') == item['sha256']
            and entry.get('width') and entry.get('height')):
        from PIL import Image
        with Image.open(item['path']) as image:
            if image.size != (entry['width'], entry['height']):
                raise RuntimeError('缓存素材尺寸变化')
        if hashlib.sha256(Path(item['path']).read_bytes()).hexdigest() != item['sha256']:
            raise RuntimeError('缓存素材SHA变化')
        return entry
    return None


def _select_material_batch(page, opener, items, cache, evidence, resolve_only=False, initial_count=0):
    page._product_progress = {'step': 'resolve_materials' if resolve_only else 'select_materials',
                              'submit_clicked': False, 'materials': {
                                  i.get('name') or i.get('image_id'): cache.get(i.get('name'), {}) for i in items}}
    close_upload_drawers(page)
    opener.click()
    drawer = page.locator('.material-space-drawer:visible')
    expect(drawer).to_be_visible()
    expect(drawer.locator('.d-v-loading:visible')).to_have_count(0, timeout=20000)
    banner = drawer.locator('.selected-banner')
    if not resolve_only:
        expect(banner).to_contain_text(re.compile(rf'已选择\s*{initial_count}(?!\d)'))
    chosen = {}
    for n, item in enumerate(items, 1):
        if item.get('_preserved'):
            if not cache.get('_seller_id'):
                raise RuntimeError('当前商品卖家身份未核实')
            card = drawer.locator('.material-image-card').filter(has=page.locator(
                'img').filter(visible=True)).filter(has=page.locator(
                    'img[src$="' + item['image_id'] + '"],img[data-src$="' + item['image_id'] + '"]'))
            if card.count() != 1:
                raise RuntimeError('保留主图无法按资源ID唯一定位，保留现场')
            if not resolve_only:
                card.click()
                expect(banner).to_contain_text(re.compile(rf'已选择\s*{initial_count + n}(?!\d)'))
            chosen[item['key']] = item['image_id']
            continue
        cached = cached_material(item, cache)
        if resolve_only and cached:
            chosen[item['key']] = cached['image_id']
            continue
        if cached:
            candidate = drawer.locator('.material-image-card').filter(has=page.locator(
                'img[src$="' + cached['image_id'] + '"],img[data-src$="' + cached['image_id'] + '"]'))
            if candidate.count() == 1:
                if cached['image_id'] in chosen.values():
                    raise RuntimeError('不同素材返回同一图片资源，停止分配')
                candidate.click()
                expect(banner).to_contain_text(re.compile(rf'已选择\s*{initial_count + n}(?!\d)'))
                chosen[item['key']] = cached['image_id']
                continue
        # 平台检索字段存储不带扩展名的名称；带 .png 搜索会返回零条。
        keyword = Path(item['name']).stem
        drawer.get_by_placeholder('输入关键词', exact=True).fill(keyword)
        def is_search(response):
            if not urllib.parse.urlsplit(response.url).path.endswith('/search_directory_manageable'):
                return False
            request = json.loads(response.request.post_data or '{}')
            return request.get('filter', {}).get('keyword') == keyword
        with page.expect_response(is_search, timeout=20000) as response:
            drawer.get_by_role('button', name='搜索', exact=True).click()
        payload = response.value.json()
        if payload.get('success') and payload.get('data', {}).get('total') == 0:
            raise MaterialNotFound('平台素材已不存在：' + item['name'])
        if not payload.get('success') or payload.get('data', {}).get('total') != 1:
            raise RuntimeError('素材搜索结果不是唯一一张：' + item['name'])
        expect(drawer.locator('.d-v-loading:visible')).to_have_count(0)
        card = drawer.locator('.material-image-card').filter(has=page.get_by_text(platform_name_pattern(item['name'])))
        expect(card).to_have_count(1)
        url = card.locator('img').get_attribute('data-src') or card.locator('img').get_attribute('src')
        resource = image_id(url)
        if item['name'] in cache and cache[item['name']].get('sha256') != item['sha256']:
            raise RuntimeError('同一素材唯一名与缓存字节指纹冲突')
        if resource in chosen.values():
            raise RuntimeError('不同素材返回同一图片资源，停止分配')
        if not resolve_only:
            card.click()
            expect(banner).to_contain_text(re.compile(rf'已选择\s*{initial_count + n}(?!\d)'))
        chosen[item['key']] = resource
        cache[item['name']] = verified_material(payload, item, cache, resource)
        if n % 10 == 0 or n == len(items):
            log('materials_selected_by_name', done=n, total=len(items))
    write_json(evidence / 'material-cache.json', cache)
    drawer.get_by_role('button', name='取消' if resolve_only else '确认', exact=True).click()
    expect(drawer).not_to_be_visible()
    return chosen


def sync_main_images(page, container, targets, cache, evidence):
    """按业务层已批准的最终有序目标执行，不解释主图操作。"""
    items = [t for t in targets if 'path' in t]
    if items:
        _select_material_batch(page, container.locator('.upload-anchor:visible').last,
                               items, cache, evidence, resolve_only=True)
    expected = [cache[t['name']]['image_id'] if 'path' in t else t['image_id'] for t in targets]
    old = previews(container)
    if len(expected) != len(set(expected)) or not 1 <= len(expected) <= 10:
        raise RuntimeError('最终主图数量或资源唯一性异常')
    if old == expected:
        return False
    for target in targets:
        if 'path' not in target and target['image_id'] not in old:
            raise RuntimeError('保留资源不是当前商品主图')
    # 先核实所有保留图可重新定位，清空前失败不会损失当前表单。
    resolved = []
    for index, target in enumerate(targets):
        if 'path' in target:
            resolved.append(target); continue
        matches = [(name, value) for name, value in cache.items() if isinstance(value, dict)
                   and value.get('image_id') == target['image_id']]
        name = matches[0][0] if len(matches) == 1 else None
        resolved.append({'key': 'preserved:' + str(index), 'name': name,
                         'image_id': target['image_id'], '_preserved': True})
    if expected[:len(old)] == old:
        # 追加直接保留原字段引用，只选择新增部分。
        _select_material_batch(page, container.locator('.upload-anchor:visible').last,
                               resolved[len(old):], cache, evidence, initial_count=len(old))
        if previews(container) != expected:
            raise RuntimeError('追加主图顺序或资源回验不一致')
        return True
    _select_material_batch(page, container.locator('.upload-anchor:visible').last,
                           [t for t in resolved if t.get('_preserved')], cache, evidence, resolve_only=True)
    remove_previews(page, container)
    chosen = _select_material_batch(page, container.locator('.upload-anchor:visible').last,
                                   resolved, cache, evidence)
    if previews(container) != expected:
        raise RuntimeError('最终主图顺序或资源回验不一致')
    return True


def spec_bindings(items, chosen, boxes):
    result = {}
    for item in items:
        matches = [b for b in boxes if b['images'] == [chosen[item['key']]]]
        if len(matches) != 1 or matches[0]['name']:
            raise RuntimeError('规格图未唯一对应到新建空白规格：' + item['key'])
        result[item['key']] = matches[0]['id']
    return result


def assign_missing_specs(page, data, items, cache, evidence):
    inputs = page.get_by_placeholder('请输入规格值', exact=True)
    existing = inputs.evaluate_all('es=>es.map(e=>e.value).filter(Boolean)')
    names = [s['name'] for s in data['skus']]
    if any(n not in names for n in existing) or len(existing) != len(set(existing)):
        raise RuntimeError('页面仍有模板旧规格或重复规格')
    missing = [s for s in data['skus'] if s['name'] not in existing]
    if not missing:
        return
    missing_ids = {s['record_id'] for s in missing}
    batch = [i for i in items if i['kind'] == 'sku' and i['owner'] in missing_ids]
    chosen = select_materials(page, page.get_by_text('批量上传规格图', exact=True), batch, cache, evidence)
    # 用真实资源 ID 找到新建空白规格，再填名称；不使用位置或上传完成顺序。
    snapshot = page.locator(BOXES).evaluate_all('''es=>es.map(e=>({id:e.id,
        name:e.querySelector('input')?.value,
        images:[...e.querySelectorAll('.upload-image img')].map(i=>new URL(i.getAttribute('data-src')||i.src).pathname)}))''')
    bindings = spec_bindings(batch, chosen, snapshot)
    expected = {s['record_id']: s['name'] for s in missing}
    for item in batch:
        box = page.locator('[id=' + json.dumps(bindings[item['key']], ensure_ascii=False) + ']')
        target = box.get_by_placeholder('请输入规格值', exact=True)
        if target.input_value():
            raise RuntimeError('新素材意外对应到已有规格')
        target.fill(expected[item['owner']])
        target.blur()
        sku_row(page, expected[item['owner']])
    log('spec_images_assigned_by_id', count=len(batch))


def sync_images(page, container, items, cache, evidence):
    # 清空前实时检索全部目标，缓存命中不代表素材仍存在。
    if items:
        _select_material_batch(page, container.locator('.upload-anchor:visible').last,
                               items, cache, evidence, resolve_only=True)
    expected = [cache[i['name']].get('image_id') for i in items]
    if all(expected) and previews(container) == expected:
        return False
    remove_previews(page, container)
    chosen = select_materials(page, container.locator('.upload-anchor:visible').last, items, cache, evidence)
    expect(container.locator('.upload-image img')).to_have_count(len(items))
    if previews(container) != [chosen[i['key']] for i in items]:
        raise RuntimeError('图片分配顺序或资源回验不一致')
    return True


def default_values(skus):
    if not skus:
        raise ValueError('没有规格')
    return {key: Counter(s[key] for s in skus).most_common(1)[0][0] for key in ('price', 'note')}


def fill_if_changed(locator, value, numeric=False):
    current = locator.input_value()
    equal = current == value
    if numeric and current:
        equal = price_text(float(current)) == price_text(float(value))
    if equal:
        return False
    locator.fill(value)
    locator.blur()
    return True


def fill_values(page, data, fresh=False):
    defaults = default_values(data['skus'])
    reset_row_search(page)
    blank_count = page.locator('tbody tr').evaluate_all('''es=>es.filter(e=>{
        let i=e.querySelector('input[placeholder="请输入"]'); return i && !i.value;
    }).length''')
    bulk = fresh or blank_count > 1
    default_inventory = data.get('default_inventory')
    stocks = page.locator('tbody tr [id$="-stock"] input').evaluate_all('es=>es.map(e=>e.value)')
    inventory_bulk = default_inventory is not None and any(v != default_inventory for v in stocks)
    # 新复制商品先批量填默认值；更新草稿时只改差异，不重复覆盖所有规格。
    if bulk or inventory_bulk:
        page.get_by_text('批量填写', exact=True).click()
        modal = page.locator('.d-modal:visible').filter(has=page.locator('#sku-batch-setting'))
        expect(modal).to_have_count(1)
        if bulk:
            modal.get_by_placeholder('请输入', exact=True).first.fill(defaults['price'])
            modal.get_by_placeholder(NOTE).fill(defaults['note'])
        if inventory_bulk:
            modal.get_by_placeholder('请输入', exact=True).nth(1).fill(default_inventory)
        modal.get_by_role('button', name='确定', exact=True).click()
        expect(modal).not_to_be_visible()
    changes = 0
    for sku in data['skus']:
        if not sku['link'] or not sku['note']:
            raise ValueError('发货链接或说明缺失：' + sku['name'])
        row = sku_row(page, sku['name'])
        if data.get('settings', {}).get('skus_enabled') is True:
            action = row.locator('.sku-enabled-btn')
            if action.inner_text().strip() == '启用':
                action.click()
            expect(action).to_have_text('不启用')
            expect(row.get_by_placeholder('请输入', exact=True).first).to_be_enabled()
        changes += fill_if_changed(row.get_by_placeholder('请输入', exact=True).first, sku['price'], numeric=True)
        changes += fill_if_changed(row.get_by_placeholder(LINK), sku['link'])
        changes += fill_if_changed(row.get_by_placeholder(NOTE), sku['note'])
        if 'inventory' in sku or fresh:
            changes += fill_if_changed(row.get_by_placeholder('请输入', exact=True).nth(1), str(sku.get('inventory', '')))
        if fresh:
            # 新副本不继承模板的库存和划线价；有明确数据才填写。
            changes += fill_if_changed(row.get_by_placeholder('不小于售价', exact=True), str(sku.get('market_price', '')))
    reset_row_search(page)
    log('values_filled', native_bulk=bulk or inventory_bulk, bulk_inventory=inventory_bulk, individual_changed_fields=changes)
    return {'native_bulk': bulk or inventory_bulk, 'bulk_inventory': inventory_bulk,
            'individual_changed_fields': changes, 'defaults': {**defaults, 'inventory': default_inventory}}


def set_services(page, data):
    settings = data.get('settings', {})
    if settings.get('manual_listing') is True:
        area = field(page, '开售时间')
        if not area.locator('input[value="2"]').is_checked():
            area.get_by_text('不设置，手工上架开售', exact=True).click()
        expect(area.locator('input[value="2"]')).to_be_checked()
    if 'seven_day_returns' in settings:
        area = field(page, '售后服务')
        checkbox = area.locator('input[type=checkbox]')
        desired = settings['seven_day_returns']
        if not isinstance(desired, bool):
            raise ValueError('七天无理由设置必须是布尔值')
        if checkbox.is_checked() != desired:
            area.get_by_text('支持七天无理由退货', exact=True).click()
        expect(checkbox).to_be_checked(checked=desired)


def verify_services(page, data):
    settings = data.get('settings', {})
    if settings.get('manual_listing') is True:
        expect(field(page, '开售时间').locator('input[value="2"]')).to_be_checked()
    if 'seven_day_returns' in settings:
        expect(field(page, '售后服务').locator('input[type=checkbox]')).to_be_checked(
            checked=settings['seven_day_returns'])


def clear_copied_content(page, config):
    if config.get('draft_id') or config.get('product_id') or config.get('submitted_product_id') or not guarded_editor(page.url, config):
        raise RuntimeError('仅在明确的发布相似品创建页替换模板内容')
    # 修改的是未保存的新副本，原商品及已保存草稿保持原值。
    deletes = page.locator('.variant-info-main .delete-icon')
    for n in range(deletes.count(), 0, -1):
        deletes.last.click()
        expect(deletes).to_have_count(n - 1)
    for label in ('商品主图', '详情页图片'):
        remove_previews(page, field(page, label))
    for label in ('货号', '详情页描述', '商品英文名'):
        area = field(page, label)
        if area.count():
            for locator in area.locator('input:visible,textarea:visible').all():
                fill_if_changed(locator, '')


def set_attributes(page, data, config):
    page.get_by_placeholder(TITLE, exact=True).click()
    values = dict(config.get('attributes', {}))
    values['页数范围'] = f"{min(s['pages'] for s in data['skus'])}-{max(s['pages'] for s in data['skus'])}页"
    for label, value in values.items():
        area = field(page, label).last
        if area.get_by_text(value, exact=True).filter(visible=True).count():
            continue
        area.locator('.d-select-wrapper').click()
        option = page.locator('.custom-option-content:visible').filter(has=page.get_by_text(value, exact=True))
        if option.count() == 1:
            option.click()
        else:
            custom = page.get_by_placeholder('请输入自定义名称，回车即添加', exact=True).filter(visible=True)
            expect(custom).to_have_count(1)
            custom.fill(value)
            custom.blur()
            custom.press('Enter')
        expect(area.get_by_text(value, exact=True).filter(visible=True)).to_have_count(1)


def verify(page, data, items, cache):
    expect(page.get_by_placeholder(TITLE, exact=True)).to_have_value(data['title'])
    expected_range = f"{min(s['pages'] for s in data['skus'])}-{max(s['pages'] for s in data['skus'])}页"
    expect(field(page, '页数范围').last.get_by_text(expected_range, exact=True)).to_have_count(1)
    if data.get('description'):
        expect(field(page, '详情页描述').locator('textarea')).to_have_value(data['description'])
    actual = page.get_by_placeholder('请输入规格值', exact=True).evaluate_all('es=>es.map(e=>e.value).filter(Boolean)')
    if len(actual) != len(data['skus']) or set(actual) != {s['name'] for s in data['skus']}:
        raise RuntimeError('规格集合与飞书不一致')
    report = []
    for sku in data['skus']:
        row = sku_row(page, sku['name'])
        enabled = row.get_by_placeholder('请输入', exact=True).first.is_enabled()
        if data.get('settings', {}).get('skus_enabled') is True:
            expect(row.locator('.sku-enabled-btn')).to_have_text('不启用')
            expect(row.get_by_placeholder('请输入', exact=True).first).to_be_enabled()
        inventory = row.get_by_placeholder('请输入', exact=True).nth(1).input_value()
        if 'inventory' in sku:
            expect(row.get_by_placeholder('请输入', exact=True).nth(1)).to_have_value(sku['inventory'])
        amount = row.get_by_placeholder('请输入', exact=True).first.input_value()
        if price_text(float(amount)) != price_text(float(sku['price'])):
            raise RuntimeError('售价回验失败')
        expect(row.get_by_placeholder(LINK)).to_have_value(sku['link'])
        expect(row.get_by_placeholder(NOTE)).to_have_value(sku['note'])
        item = next(i for i in items if i['key'] == 'sku:' + sku['record_id'])
        expected_image = cache[item['name']]['image_id']
        if previews(sku_box(page, sku['name'])) != [expected_image]:
            raise RuntimeError('规格与图片回验失败：' + sku['name'])
        expect(row.locator('.upload-image img')).to_have_count(1)
        report.append({'record_id': sku['record_id'], 'name': sku['name'], 'price': amount,
                       'inventory': inventory, 'enabled': enabled,
                       'image_id': expected_image, 'sha256': item['sha256'],
                       'link': sku['link'], 'note': sku['note']})
    for kind, label in [('main', '商品主图'), ('detail', '详情页图片')]:
        group = [i for i in items if i['kind'] == kind]
        if previews(image_field(page, kind)) != [cache[i['name']]['image_id'] for i in group]:
            raise RuntimeError(label + '回验失败')
    errors = page.get_by_text(re.compile(r'^\d+ 项必填$|^错误项'))
    if errors.count():
        raise RuntimeError('页面存在错误提示：' + str(errors.all_inner_texts()))
    reset_row_search(page)
    verify_services(page, data)
    return report


def save_draft(page, config, config_path, data, items, cache, evidence, report):
    ledger_path = draft_ledger(config)
    identity = {'product_record': config['product_record'], 'window_id': config['window_id']}
    write_json(ledger_path, {**identity, 'status': 'save_attempted', 'editor_url': page.url,
                             'run_id': report['run_id']})
    started = time.monotonic()
    # 仅观察页面实际发出的保存请求，不直接调用商家内部接口。
    with page.expect_response(lambda r: 'draft' in urllib.parse.urlsplit(r.url).path.lower()
                              and r.request.method in ('POST', 'PUT', 'PATCH'), timeout=25000) as response:
        page.get_by_role('button', name='保存草稿', exact=True).click()
    reply = response.value.json()
    write_json(evidence / ('save-response-' + report['run_id'] + '.json'), {
        'path': urllib.parse.urlsplit(response.value.url).path, 'status': response.value.status, 'reply': reply})
    if not reply.get('success') or reply.get('code') not in (0, 200):
        write_json(ledger_path, {**identity, 'status': 'save_rejected',
                                 'message': reply.get('msg'), 'run_id': report['run_id']})
        raise RuntimeError('保存返回失败，已记录响应；停止重复点击')
    payload = reply.get('data')
    candidates = ([payload] if isinstance(payload, str) else
                  [payload.get(k) for k in ('draftId', 'draft_id', 'id', 'spuId')] if isinstance(payload, dict) else [])
    ids = {value for value in candidates if isinstance(value, str) and re.fullmatch('[a-f0-9]{24}', value)}
    if not ids and config.get('draft_id'):
        ids.add(config['draft_id'])
    if len(ids) != 1:
        raise RuntimeError('保存可能已完成，返回草稿 ID 需核验；已停止重试并保留响应')
    draft_id = ids.pop()
    if config.get('draft_id') and draft_id != config['draft_id']:
        raise RuntimeError('保存结果意外指向其他草稿')
    config['draft_id'] = draft_id
    write_json(config_path, config)
    write_json(ledger_path, {**identity, 'status': 'saved_needs_readback', 'draft_id': draft_id,
                             'run_id': report['run_id']})
    report.update(draft_id=draft_id, save_seconds=round(time.monotonic() - started, 2))
    reopen_saved_draft(page, config, data, items, cache, evidence, report, started)


def reopen_saved_draft(page, config, data, items, cache, evidence, report, started=None):
    started = started if started is not None else time.monotonic()
    draft_id = config['draft_id']
    identity = {'product_record': config['product_record'], 'window_id': config['window_id']}
    # 重新从后台打开草稿，回验服务端保存结果。
    with page.expect_response(lambda r: urllib.parse.urlsplit(r.url).path.endswith('/product/publish_render'),
                              timeout=25000) as rendered:
        page.goto('https://ark.xiaohongshu.com/app-item/good/edit/' + draft_id + '?isDraft=true')
    payload = rendered.value.json()
    if not payload.get('success'):
        raise RuntimeError('后台草稿读取失败')
    render_data = json.loads(payload['data']) if isinstance(payload['data'], str) else payload['data']
    if data.get('settings', {}).get('seven_day_returns') is False:
        stored = render_data['product']['productDetail']['item']['freeReturn']
        if stored != 2:
            raise RuntimeError('后台保存的七天无理由设置不是不支持')
        report['stored_free_return_code'] = stored
    expect(page.get_by_text(config['shop_name'], exact=True)).to_be_visible()
    expect(page.get_by_placeholder(TITLE, exact=True)).to_have_value(data['title'])
    if data.get('settings', {}).get('seven_day_returns') is False:
        report['return_checkbox_reset_by_page'] = field(page, '售后服务').locator('input[type=checkbox]').is_checked()
    # 草稿重开界面的默认勾选可能覆盖展示，按已保存值重新对齐界面。
    set_services(page, data)
    report['saved_skus'] = verify(page, data, items, cache)
    report.update(saved=True, draft_url=page.url,
                  save_and_readback_seconds=round(time.monotonic() - started, 2))
    write_json(draft_ledger(config), {**identity, 'status': 'saved_and_verified', 'draft_id': draft_id,
                             'run_id': report['run_id']})


def _legacy_main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['prepare', 'fill', 'run'])
    parser.add_argument('--config', default='optimized-config.json')
    parser.add_argument('--save-draft', action='store_true')
    args = parser.parse_args()
    config_path = ROOT / args.config
    config = json.loads(config_path.read_text(encoding='utf-8'))
    assert_no_terminal(config, ROOT)
    ledger_path = draft_ledger(config)
    if ledger_path.exists():
        ledger = json.loads(ledger_path.read_text(encoding='utf-8'))
        if ledger.get('status') not in ('saved_and_verified', 'save_rejected'):
            raise RuntimeError('上次草稿保存结果待核验，禁止重复创建；请先只读核查平台')
        if ledger.get('status') == 'saved_and_verified':
            if config.get('draft_id') and config['draft_id'] != ledger.get('draft_id'):
                raise RuntimeError('配置草稿与上次保存身份不符')
            config['draft_id'] = ledger['draft_id']
    run_id = uuid.uuid4().hex
    evidence = ROOT / 'runs' / run_id
    evidence.mkdir(parents=True, exist_ok=False)
    # 新任务固定自己的输入/配置，既有真实回执不覆盖。
    write_json(evidence / 'config.json', config)
    config_path = evidence / 'config.json'
    started = time.monotonic()
    data = prepare(config, evidence / 'prepared.json', evidence / 'assets') if args.action in ('prepare', 'run') else json.loads((ROOT / 'prepared.json').read_text(encoding='utf-8'))
    if args.action == 'prepare':
        return
    if data.get('backend_url'):
        u = urllib.parse.urlsplit(data['backend_url'])
        match = re.fullmatch('/app-item/good/edit/([a-f0-9]{24})', u.path)
        if (u.hostname != 'ark.xiaohongshu.com' or not match
                or urllib.parse.parse_qs(u.query).get('isDraft') != ['true']):
            raise RuntimeError('飞书后台链接不是受支持的草稿，停止修改')
        if config.get('draft_id') and config['draft_id'] != match.group(1):
            raise RuntimeError('飞书草稿与本机草稿对应关系不一致')
        config['draft_id'] = match.group(1)
    items = manifest(data, config['product_record'])
    ledger_path = draft_ledger(config)
    if ledger_path.exists():
        ledger = json.loads(ledger_path.read_text(encoding='utf-8'))
        if any(ledger.get(k) != config[k] for k in ('product_record', 'window_id')):
            raise RuntimeError('本地草稿记录属于其他商品或窗口，停止复用')
        if ledger.get('status') not in ('saved_and_verified', 'save_rejected'):
            raise RuntimeError('上次保存结果待核验，请先检查草稿状态，禁止重复创建')
    write_json(evidence / 'manifest.json', items)
    cache_path = evidence / 'material-cache.json'
    cache = load_material_cache(config)
    scope = {'window_id': config['window_id'], 'shop_name': config['shop_name']}
    if cache and cache.get('_scope') != scope:
        raise RuntimeError('图片缓存与当前比特窗口／店铺不一致')
    cache['_scope'] = scope
    report_path = evidence / ('run-' + run_id + '.json')
    report = {'run_id': run_id, 'submitted': False, 'saved': False,
              'preparation_included': args.action == 'run'}
    with sync_playwright() as p:
        browser = connect(p, config)
        page = editor_page(browser, config)
        try:
            browser_started = time.monotonic()
            close_upload_drawers(page)
            fresh = not bool(config.get('draft_id'))
            if fresh:
                clear_copied_content(page, config)
            fill_if_changed(page.get_by_placeholder(TITLE, exact=True), data['title'])
            fill_if_changed(field(page, '导购短标题').locator('input'), data.get('short_title', data['title'][:24]))
            if data.get('description'):
                fill_if_changed(field(page, '详情页描述').locator('textarea'), data['description'])
            set_attributes(page, data, config)
            for kind in ('main','detail','sku'):
                group=[i for i in items if i['kind']==kind]
                if group:
                    opener=(page.get_by_text('批量上传规格图',exact=True) if kind=='sku' else
                            image_field(page,kind).locator('.upload-anchor:visible').last)
                    probe_materials(page,opener,group,cache,evidence)
            upload_materials(browser, config, items, cache, evidence)
            persist_material_cache(config,cache)
            assign_missing_specs(page, data, items, cache, evidence)
            for kind, label in [('main', '商品主图'), ('detail', '详情页图片')]:
                sync_images(page, image_field(page, kind), [i for i in items if i['kind'] == kind], cache, evidence)
            for sku in data['skus']:
                item = next(i for i in items if i['key'] == 'sku:' + sku['record_id'])
                sync_images(page, sku_box(page, sku['name']), [item], cache, evidence)
            report['values'] = fill_values(page, data, fresh)
            set_services(page, data)
            report['settings'] = data.get('settings', {})
            report['skus'] = verify(page, data, items, cache)
            persist_material_cache(config,cache)
            report['fill_seconds'] = round(time.monotonic() - browser_started, 2)
            report['editor_url'] = page.url
            write_json(report_path, report)
            if args.save_draft:
                report.update(save_attempted=True)
                write_json(report_path, report)
                save_draft(page, config, config_path, data, items, cache, evidence, report)
            report['elapsed_seconds'] = round(time.monotonic() - started, 2)
            write_json(report_path, report)
            write_json(evidence / 'latest.json', report)
            log('optimized_finished', report=str(report_path), fill_seconds=report['fill_seconds'], submitted=False)
        except Exception as error:
            report['error'] = str(error)
            write_json(report_path, report)
            from browser_pages import capture_failure
            capture_failure(page, evidence, error)
            raise


def main():
    import sys
    if len(sys.argv)>1 and sys.argv[1]=='update':
        from product_updates import main as update_main
        return update_main(sys.argv[2:])
    # 全量草稿兼容入口同样串行占用商品，不抢占其他执行者。
    parser=argparse.ArgumentParser(add_help=False)
    parser.add_argument('--config',default='optimized-config.json')
    args,_=parser.parse_known_args()
    config=json.loads((ROOT/args.config).read_text(encoding='utf-8'))
    with ProductLock(ROOT/'runs/locks',config['shop_name'],config['product_record']):
        return _legacy_main()


if __name__ == '__main__': main()
