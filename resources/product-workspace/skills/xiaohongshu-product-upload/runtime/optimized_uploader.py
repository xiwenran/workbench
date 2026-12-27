"""按素材唯一名选择图片、批量填共用值；默认创建／修改草稿，显式传 --submit 时可首次正式提交商品。"""
import argparse
from copy import deepcopy
from collections import Counter
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import time
import urllib.parse
import urllib.request
import uuid

from playwright.sync_api import sync_playwright, expect
from uploader import ROOT, bit_json, close_upload_drawers, field, log, prepare, price_text
from product_state import atomic_json, ProductLock, assert_no_terminal
from operation_control import operation
from audit_log import record as audit_record
from browser_pages import assert_page_session, _marker
from sku_order import apply_spec_order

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
    # 所有店共用一个索引文件，读改写必须共用同一把锁；跨店写缓存允许短时排队等待。
    with ProductLock(ROOT/'runs/locks','shared-material-index','material-index', wait_seconds=10):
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
            if item['name'] in cache or material_candidate(item, cache, allow_unresolved=True):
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
            product = parsed_product(payload, product_id)
            invalidate_persisted_product(page)
            page._product_observed_seller = product['seller_id']
            page._product_read_request = request
    page.on('response', observed)


def parsed_product(payload, product_id, include_skus=False):
    if payload.get('success') is not True:
        raise RuntimeError('商品只读回验失败')
    data = payload.get('data')
    if isinstance(data, str):
        data = json.loads(data)
    if not isinstance(data, dict):
        raise RuntimeError('商品只读响应结构异常')
    item = data.get('product', {}).get('productDetail', {}).get('item', {})
    item_id = item.get('itemId')
    if (item_id is not None and item_id != product_id) or not item.get('sellerId'):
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
    result = {'main': main, 'seller_id': item['sellerId']}
    if include_skus:
        from sku_updates import platform_from_render
        from product_state import canonical
        specs = {}
        deliveries = {}
        sku_ids = set()
        for row in platform_from_render(data, product_id):
            name = row['name']
            sid = row['platform_sku_id']
            if not name or not sid or name in specs or sid in sku_ids:
                raise RuntimeError('平台规格名称或身份缺失、重复')
            sku_ids.add(sid)
            deliveries[name] = {key: row[key] for key in ('platform_sku_id', 'link', 'note')}
            fields = {key: value for key, value in row.items() if key != 'raw'}
            specs[name] = hashlib.sha256(canonical(fields).encode()).hexdigest()
        result['specs'] = specs
        result['deliveries'] = deliveries
    return result


def invalidate_persisted_product(page, reason='fresh-required'):
    cached = getattr(page, '_product_persisted_cache', None)
    if cached:
        audit_record('product_read_cache_invalidated', reason_code=reason, cache_hit=False,
                     cache_age_seconds=round(max(0, time.monotonic() - cached['at']), 3),
                     product_id=cached['key'][2], seller_id=cached['key'][3])
    page._product_persisted_cache = None


def read_persisted_product(page, config, fresh=False, recovery=False, include_skus=False):
    """重放已观察的官方只读请求，保持当前编辑表单与导航位置。"""
    if not guarded_editor(page.url, config):
        invalidate_persisted_product(page, 'identity-changed')
        raise RuntimeError('只读回验页面不是指定商品')
    request = getattr(page, '_product_read_request', None)
    if request is None:
        raise RuntimeError('未观察到官方商品只读请求；保留表单，禁止导航或使用旧缓存代替')
    parsed = urllib.parse.urlsplit(request.url)
    if (parsed.scheme != 'https' or parsed.hostname != 'ark.xiaohongshu.com'
            or not parsed.path.endswith('/product/publish_render') or request.method not in ('GET', 'POST')):
        raise RuntimeError('商品只读请求身份异常')
    product_id = config.get('product_id') or config.get('submitted_product_id') or config.get('draft_id')
    seller = config.get('seller_id') or getattr(page, '_product_observed_seller', None)
    key = (config['shop_name'], config['window_id'], product_id, seller)
    cached = getattr(page, '_product_persisted_cache', None)
    age = round(max(0, time.monotonic() - cached['at']), 3) if cached else None
    if (not fresh and cached and cached['key'] == key and time.monotonic() - cached['at'] < 60
            and (not include_skus or 'specs' in cached['value'])):
        audit_record('product_read_cache', cache_hit=True, cache_age_seconds=age,
                     product_id=product_id, seller_id=seller, reason_code='cache-valid')
        return deepcopy(cached['value'])
    reason = 'fresh-required' if fresh else 'not-cached' if not cached else 'identity-changed' if cached['key'] != key else 'expired'
    audit_record('product_read_cache', cache_hit=False, cache_age_seconds=age,
                 product_id=product_id, seller_id=seller, reason_code=reason)
    invalidate_persisted_product(page, reason)
    with operation('read', 'read_persisted_product', recovery=recovery):
        response = page.context.request.fetch(request, timeout=30000, max_redirects=0)
        try:
            if not response.ok:
                raise RuntimeError('官方商品只读请求失败，保留当前表单')
            result = parsed_product(response.json(), product_id, include_skus=include_skus)
            if config.get('seller_id') and result['seller_id'] != config['seller_id']:
                raise RuntimeError('官方商品卖家身份与当前店铺不符')
            page._product_observed_seller = result['seller_id']
            page._product_persisted_cache = {'key': (config['shop_name'], config['window_id'], product_id, result['seller_id']),
                                             'at': time.monotonic(), 'value': deepcopy(result)}
            return result
        finally:
            response.dispose()


def manifest(data, product_id):
    items = []
    groups = [('main', str(i), p) for i, p in enumerate(data['main'])]
    groups += [('detail', str(i), p) for i, p in enumerate(data['details'])]
    if data.get('spec_images', True) is not False:
        groups += [('sku', s['record_id'], s['image']) for s in data['skus'] if s.get('image')]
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


def editor_page(browser, config, *, target_box=None, run=None):
    pages = [p for c in browser.contexts for p in c.pages if guarded_editor(p.url, config)]
    if target_box is not None:
        owner = target_box.page
        marker = _marker(owner) or {}
        if (run is None or marker.get('role') != 'product'
                or marker.get('run') != str(Path(run).resolve()) or owner not in pages):
            raise RuntimeError('规格图片控件与当前运行、浏览器或商品编辑页不符')
        pages = [owner]
    if len(pages) > 1:
        raise RuntimeError('同一目标有多个编辑页，停止选择')
    if not pages:
        raise RuntimeError('请先打开指定草稿或发布相似品页面')
    page = pages[0]
    page.set_default_timeout(15000)
    assert_page_session(page)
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


def upload_materials(browser, config, items, cache, evidence, *, target_box=None):
    """新规格在自己的图片控件上传；其他调用保留既有图片空间路径。"""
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
    for item in items:
        candidate = material_candidate(item, cache, allow_unresolved=True)
        if candidate and item['name'] not in cache:
            raise RuntimeError('同内容素材已有历史关联，先按原平台名称实时回验，禁止重复上传')
    missing = [i for i in items if i['name'] not in cache]
    unresolved = [i for i in items if i['name'] in cache and not cache[i['name']].get('image_id')]
    if unresolved:
        raise RuntimeError('已有上传断点尚未解析资源ID，先在原编辑页只读查询，禁止再次上传')
    if not missing:
        return
    representatives, aliases, by_identity = [], {}, {}
    for item in missing:
        identity = material_file_identity(item)
        if identity in by_identity:
            aliases[item['name']] = by_identity[identity]
        else:
            by_identity[identity] = item['name']
            representatives.append(item)
    if target_box is not None:
        if len(items) != 1 or len(representatives) != 1 or items[0]['kind'] != 'sku':
            raise RuntimeError('同页上传只接受一个已定位的新规格图片控件')
        editor = editor_page(browser, config, target_box=target_box, run=evidence)
        expect(target_box).to_have_count(1)
        if target_box.evaluate('(element, selector) => element.matches(selector)', BOXES) is not True or previews(target_box):
            raise RuntimeError('新规格图片控件不是唯一空白目标，停止上传')
        main = image_field(editor, 'main')
        original_main = previews(main)
        close_upload_drawers(editor)
        with operation('read', 'open_material_library'):
            target_box.locator('.upload-anchor:visible').last.click()
            drawer = editor.locator('.material-space-drawer:visible')
            expect(drawer).to_be_visible()
            expect(drawer.locator('.d-v-loading:visible')).to_have_count(0, timeout=20000)
        _upload_missing(editor, config, representatives, cache, evidence, local_drawer=True)
        close_upload_drawers(editor)
        if previews(main) != original_main:
            raise RuntimeError('素材上传意外改变商品主图，保留现场，禁止保存')
    else:
        from browser_pages import managed_page
        with managed_page(browser.contexts[0], 'product', evidence) as page:
            with operation('read', 'open_picture_space'):
                page.goto('https://ark.xiaohongshu.com/app-system/pictureSpace')
            _upload_missing(page, config, representatives, cache, evidence)
        editors = [p for p in browser.contexts[0].pages if not p.is_closed() and guarded_editor(p.url, config)]
        if len(editors) != 1:
            raise RuntimeError('上传成功，但原编辑页不唯一；保留断点先只读核对')
        editor = editors[0]
    for item in representatives:
        container = target_box if target_box is not None else image_field(editor, item['kind'] if item['kind'] != 'sku' else 'main')
        _select_material_batch(editor, container.locator('.upload-anchor:visible, .upload-image:visible').last,
                               [item], cache, evidence, resolve_only=True)
        persist_material_cache(config, cache)
    if target_box is not None:
        if previews(main) != original_main:
            raise RuntimeError('素材查询意外改变商品主图，保留现场，禁止保存')
        if previews(target_box) != [cache[items[0]['name']]['image_id']]:
            sync_images(editor, target_box, items, cache, evidence)
        if previews(main) != original_main or previews(target_box) != [cache[items[0]['name']]['image_id']]:
            raise RuntimeError('本地上传的新规格图片资源未按唯一目标保留，或商品主图变化，禁止保存')
    for item in missing:
        if item['name'] in aliases:
            cache[item['name']] = {**cache[aliases[item['name']]], 'key': item['key']}
    persist_material_cache(config, cache)


def transfer_fingerprint(file):
    descriptor = os.open(file, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    with os.fdopen(descriptor, 'rb') as source:
        before = os.fstat(source.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_mode & 0o222:
            raise RuntimeError('上传传输副本不是独立只读文件')
        data = source.read(50 * 1024 * 1024 + 1)
        after = os.fstat(source.fileno())
    if (len(data) != before.st_size or len(data) > 50 * 1024 * 1024 or
            (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) !=
            (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns)):
        raise RuntimeError('上传传输副本读取时变化')
    from PIL import Image
    with Image.open(io.BytesIO(data)) as image:
        width, height = image.size
    return {'sha256': hashlib.sha256(data).hexdigest(), 'width': width, 'height': height,
            'bytes': len(data), 'dev': before.st_dev, 'ino': before.st_ino}


def stage_material_file(item, staging):
    name = item['name']
    if Path(name).name != name:
        raise RuntimeError('上传副本名称无效')
    staging = Path(staging)
    if staging.is_symlink():
        raise RuntimeError('上传副本目录不能为链接')
    staging.mkdir(exist_ok=True)
    destination = staging / name
    if not destination.exists() and not destination.is_symlink():
        data = Path(item['path']).read_bytes()
        if hashlib.sha256(data).hexdigest() != item['sha256']:
            raise RuntimeError('素材文件SHA变化，未建立传输副本')
        from PIL import Image
        with Image.open(io.BytesIO(data)) as image:
            dimensions = image.size
        descriptor = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
        with os.fdopen(descriptor, 'wb') as output:
            output.write(data); output.flush(); os.fsync(output.fileno())
        destination.chmod(0o400)
    else:
        dimensions = None
    fingerprint = transfer_fingerprint(destination)
    if fingerprint['sha256'] != item['sha256'] or dimensions and dimensions != (fingerprint['width'], fingerprint['height']):
        raise RuntimeError('上传传输副本SHA或尺寸不符')
    return str(destination), fingerprint


def _upload_missing(page, config, missing, cache, evidence, *, local_drawer=False):
    page.set_default_timeout(15000)
    assert_page_session(page)
    expect(page.get_by_text(config['shop_name'], exact=True)).to_be_visible()
    if not cache.get('_seller_id'):
        raise RuntimeError('上传前缺少已核验的卖家身份；请先通过该店正式商品只读核验建立素材索引，或配置已核实的 seller_id 后重试')
    upload = page.locator('.material-upload-drawer:visible') if local_drawer else page.get_by_role('dialog').filter(visible=True)
    if not upload.count():
        page.get_by_role('button', name='上传本地图片', exact=True).click()
    expect(upload).to_be_visible()
    staging = evidence / 'upload-files'
    files = []
    transfers = {}
    for item in missing:
        file, fingerprint = stage_material_file(item, staging)
        files.append(file); transfers[file] = fingerprint
    automatic_close = upload.locator('input[type=checkbox]')
    if local_drawer:
        expect(automatic_close).to_have_count(1)
        if automatic_close.is_checked():
            expect(upload.get_by_text(re.compile(r'^(?:勾选)?开启图片自动压缩$'))).to_be_visible()
            upload.locator('.d-checkbox').filter(has=page.locator('input[type=checkbox]')).click()
        expect(automatic_close).not_to_be_checked()
    elif automatic_close.count() == 1:
        automatic_close.uncheck()
    completed = 0
    by_name = {i['name']: i for i in missing}
    for batch in file_batches(files, max_count=30 if local_drawer else 50):
        with operation('upload', 'upload_material_batch', count=len(batch)):
            batch_id = uuid.uuid4().hex
            for path in batch:
                item = by_name[Path(path).name]
                current = transfer_fingerprint(path)
                if current != transfers[path]:
                    raise RuntimeError('上传前传输副本身份变化')
                cache[item['name']] = {'sha256': item['sha256'], 'key': item['key'], 'upload_state': 'started',
                                       'seller_id': cache['_seller_id'], 'width': current['width'], 'height': current['height'],
                                       'platform_name': item['name']}
            write_json(evidence / 'material-cache.json', cache)
            persist_material_cache(config, cache)
            page._product_progress = {'step': 'upload', 'submit_clicked': False,
                                      'materials': {i['name']: cache[i['name']] for i in missing if i['name'] in cache}}
            upload.locator('input[type=file]').set_input_files(batch)
            completed += len(batch)
            success = re.compile(rf'本次共成功上传\s*{completed}\s*个文件|共上传成功\s*{completed}\s*个[，,]\s*上传失败\s*0\s*个')
            expect(upload.get_by_text(success)).to_be_visible(timeout=1800000)
            for path in batch:
                item = by_name[Path(path).name]
                if transfer_fingerprint(path) != transfers[path]:
                    raise RuntimeError('上传完成时传输副本身份变化，结果待核验')
                cache[item['name']].update(upload_state='uploaded', upload_receipt={
                    'schema_version': 1, 'result': 'completed', 'batch_id': batch_id,
                    'seller_id': cache['_seller_id'], 'platform_name': item['name'], 'transfer': transfers[path]})
            write_json(evidence / 'material-cache.json', cache)
            persist_material_cache(config, cache)
        log('material_upload_batch_verified', uploaded=completed, total=len(files))
    for item in missing:
        row = upload.locator('tbody tr').filter(has=page.get_by_text(platform_name_pattern(item['name'])))
        if row.count() > 1:
            raise RuntimeError('上传列表出现重名文件')
        if row.count() == 1:
            expect(row).to_contain_text('上传成功')
    # 成功项先落盘，确认窗口失败时不自动重复上传。
    write_json(evidence / 'material-cache.json', cache)
    upload.get_by_role('button', name='取消' if local_drawer else '关闭', exact=True).click()
    expect(upload).not_to_be_visible()
    log('materials_uploaded_once', count=len(missing))


def select_materials(page, opener, items, cache, evidence):
    chosen = {}
    for start in range(0, len(items), 50):
        chosen.update(_select_material_batch(page, opener, items[start:start + 50], cache, evidence))
    return chosen


def verified_material(payload, item, cache, resource=None, platform_name=None):
    rows = payload.get('data', {}).get('directoryManageables', [])
    if payload.get('success') is not True or payload.get('data', {}).get('total') != 1 or len(rows) != 1:
        raise RuntimeError('素材查询不是唯一一张：' + item['name'])
    row = rows[0]; meta = row.get('additionalData', {})
    seller = cache.get('_seller_id')
    if not seller or row.get('sellerId') != seller:
        raise RuntimeError('素材seller归属未核实或不匹配')
    name = row.get('name', '') + meta.get('extension', '')
    if not platform_name_pattern(platform_name or item['name']).fullmatch(name):
        raise RuntimeError('素材名称与SHA映射不符')
    from PIL import Image
    with Image.open(item['path']) as image:
        dimensions = image.size
    if (int(meta.get('width', 0)), int(meta.get('height', 0))) != dimensions:
        raise RuntimeError('素材尺寸与本地文件不符')
    if hashlib.sha256(Path(item['path']).read_bytes()).hexdigest() != item['sha256']:
        raise RuntimeError('素材文件SHA变化')
    actual = image_id(meta.get('link', ''))
    if resource is not None and actual != resource:
        raise RuntimeError('素材卡片与目录资源ID不一致')
    prior_proof = material_candidate(item, cache, allow_unresolved=True)
    if prior_proof and prior_proof.get('image_id') not in (None, actual):
        raise RuntimeError('已核实素材的资源ID变化')
    proof = {}
    if (prior_proof and prior_proof.get('upload_state') in ('uploaded', 'resolved') and
            trusted_upload_receipt(prior_proof, item['sha256'], dimensions, seller, platform_name or item['name'])):
        proof['upload_receipt'] = deepcopy(prior_proof['upload_receipt'])
    elif prior_proof and trusted_resource_evidence(prior_proof, item['sha256'], dimensions, seller, actual):
        proof['resource_bytes_verified'] = deepcopy(prior_proof['resource_bytes_verified'])
    else:
        observed = fetch_resource_fingerprint(meta.get('link', ''))
        if observed['sha256'] != item['sha256'] or (observed['width'], observed['height']) != dimensions:
            raise RuntimeError('已有平台素材原字节SHA或尺寸不符，保留停止，不自动重传')
        proof['resource_bytes_verified'] = {'schema_version': 1, 'source': 'resource-bytes-verified',
            'seller_id': seller, 'image_id': actual, **observed}
        audit_record('material_resource_bytes_verified', image_id=actual, seller_id=seller, sha256=observed['sha256'],
                     width=observed['width'], height=observed['height'], bytes=observed['bytes'], reason_code='resource-bytes-verified')
    prior = cache.get(item['name'], {})
    if prior.get('sha256') not in (None, item['sha256']) or prior.get('image_id') not in (None, actual):
        raise RuntimeError('素材缓存指纹或资源ID冲突')
    return {'sha256': item['sha256'], 'key': item['key'], 'image_id': actual,
            'seller_id': seller, 'width': dimensions[0], 'height': dimensions[1],
            'platform_name': name, 'upload_state': 'resolved', **proof}


def fetch_resource_fingerprint(url):
    parsed = urllib.parse.urlsplit(url)
    try:
        host = (parsed.hostname or '').lower()
        valid = (parsed.scheme == 'https' and parsed.username is None and parsed.password is None and parsed.port in (None, 443)
                 and re.fullmatch(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:xhscdn|xiaohongshu)\.com', host)
                 and parsed.path.startswith('/arkgoods/') and not any(part in ('.', '..') for part in urllib.parse.unquote(parsed.path).split('/')))
    except ValueError:
        valid = False
    if not valid:
        raise RuntimeError('平台素材原字节地址未通过官方HTTPS边界，保留待核验')
    # Query/fragment may contain access-bearing values; anonymous reads never transmit them.
    target = urllib.parse.urlunsplit(('https', host, parsed.path, '', ''))
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with operation('read', 'verify_material_resource_bytes'):
            with opener.open(urllib.request.Request(target, method='GET'), timeout=30) as response:
                if response.status != 200 or response.geturl() != target:
                    raise RuntimeError('素材匿名读取未取得原地址成功响应')
                length = response.headers.get('Content-Length')
                if length is not None and (not str(length).isdigit() or int(length) > 50 * 1024 * 1024):
                    raise RuntimeError('素材原字节大小无效')
                content = bytearray()
                while True:
                    part = response.read(min(64 * 1024, 50 * 1024 * 1024 + 1 - len(content)))
                    if not part:
                        break
                    content.extend(part)
                    if len(content) > 50 * 1024 * 1024:
                        raise RuntimeError('素材原字节超过限制')
                if not content or length is not None and len(content) != int(length):
                    raise RuntimeError('素材原字节响应不完整')
                from PIL import Image
                with Image.open(io.BytesIO(content)) as image:
                    width, height = image.size
                return {'sha256': hashlib.sha256(content).hexdigest(), 'width': width, 'height': height, 'bytes': len(content)}
    except Exception:
        raise RuntimeError('无法匿名核对平台素材原字节，保留待核验，不自动重传') from None


def trusted_resource_evidence(entry, digest, dimensions, seller, resource):
    proof = entry.get('resource_bytes_verified')
    return (isinstance(proof, dict) and proof.get('schema_version') == 1
            and proof.get('source') == 'resource-bytes-verified' and proof.get('seller_id') == seller
            and proof.get('image_id') == resource and proof.get('sha256') == digest
            and (proof.get('width'), proof.get('height')) == dimensions
            and type(proof.get('bytes')) is int and 0 < proof['bytes'] <= 50 * 1024 * 1024)


def trusted_upload_receipt(entry, digest, dimensions, seller, platform_name):
    receipt = entry.get('upload_receipt')
    if not isinstance(receipt, dict):
        return False
    transfer = receipt.get('transfer')
    return (receipt.get('schema_version') == 1 and receipt.get('result') == 'completed'
            and isinstance(receipt.get('batch_id'), str) and re.fullmatch(r'[a-f0-9]{32}', receipt['batch_id']) is not None
            and receipt.get('seller_id') == seller and isinstance(receipt.get('platform_name'), str)
            and platform_name_pattern(receipt['platform_name']).fullmatch(platform_name) is not None
            and isinstance(transfer, dict) and transfer.get('sha256') == digest
            and (transfer.get('width'), transfer.get('height')) == dimensions
            and all(type(transfer.get(key)) is int and transfer[key] >= (1 if key == 'bytes' else 0) for key in ('bytes', 'dev', 'ino')))


def material_file_identity(item):
    from PIL import Image
    digest = hashlib.sha256(Path(item['path']).read_bytes()).hexdigest()
    if digest != item['sha256']:
        raise RuntimeError('素材文件SHA变化')
    with Image.open(item['path']) as image:
        width, height = image.size
    return digest, width, height


def material_candidate(item, cache, allow_unresolved=False):
    digest, width, height = material_file_identity(item)
    direct = cache.get(item['name'])
    if direct is not None and (not isinstance(direct, dict) or direct.get('sha256') != digest):
        raise RuntimeError('同名素材缓存SHA冲突')
    matches = [(name, entry) for name, entry in cache.items()
               if not name.startswith('_') and isinstance(entry, dict) and entry.get('sha256') == digest]
    if not matches:
        return None
    resources = set()
    for name, entry in matches:
        if entry.get('seller_id') not in (None, cache.get('_seller_id')):
            raise RuntimeError('同内容素材卖家身份冲突')
        if entry.get('width') not in (None, width) or entry.get('height') not in (None, height):
            raise RuntimeError('同内容素材尺寸冲突')
        if entry.get('image_id'):
            if (not cache.get('_seller_id') or entry.get('seller_id') != cache['_seller_id']
                    or (entry.get('width'), entry.get('height')) != (width, height)
                    or image_id(entry['image_id']) != entry['image_id']):
                raise RuntimeError('已有素材资源身份未确认')
            resources.add(entry['image_id'])
    if len(resources) > 1:
        raise RuntimeError('同内容素材存在冲突资源ID，禁止自动选择或重传')
    unresolved = [(name, entry) for name, entry in matches if entry.get('upload_state') != 'resolved' or not entry.get('image_id')]
    if unresolved and not allow_unresolved:
        raise RuntimeError('同内容素材上传断点尚未解析，禁止当作缺失重新上传')
    # Unfinished uploads must first be resolved under their actual historical platform name.
    name, entry = sorted(unresolved or matches, key=lambda pair: pair[0])[0]
    return {**entry, 'key': item['key'], 'platform_name': entry.get('platform_name') or name,
            '_expected_resource': next(iter(resources)) if resources else None}


def cached_material(item, cache):
    candidate = material_candidate(item, cache)
    if not candidate:
        return None
    dimensions = (candidate.get('width'), candidate.get('height'))
    if (trusted_upload_receipt(candidate, item['sha256'], dimensions, cache.get('_seller_id'), candidate['platform_name'])
            or trusted_resource_evidence(candidate, item['sha256'], dimensions, cache.get('_seller_id'), candidate.get('image_id'))):
        return candidate
    return None


def _select_material_batch(page, opener, items, cache, evidence, resolve_only=False, initial_count=0):
    page._product_progress = {'step': 'resolve_materials' if resolve_only else 'select_materials',
                              'submit_clicked': False, 'materials': {
                                  i.get('name') or i.get('image_id'): cache.get(i.get('name'), {}) for i in items}}
    close_upload_drawers(page)
    with operation('read', 'open_material_library'):
        if opener.evaluate("element => element.classList.contains('upload-image')") is True:
            opener.hover()
            replace = page.locator('.trigger-opera__item:visible').filter(has=page.get_by_text('替换', exact=True))
            expect(replace).to_have_count(1)
            replace.click()
        else:
            opener.click()
        drawer = page.locator('.material-space-drawer:visible')
        expect(drawer).to_be_visible()
        expect(drawer.locator('.d-v-loading:visible')).to_have_count(0, timeout=20000)
    banner = drawer.locator('.selected-banner:visible, .selected-summary:visible')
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
        cached = material_candidate(item, cache, allow_unresolved=True)
        platform_name = cached['platform_name'] if cached else item['name']
        # 平台检索字段存储不带扩展名的名称；带 .png 搜索会返回零条。
        keyword = Path(platform_name).stem
        drawer.get_by_placeholder('输入关键词', exact=True).fill(keyword)
        def is_search(response):
            if not urllib.parse.urlsplit(response.url).path.endswith('/search_directory_manageable'):
                return False
            request = json.loads(response.request.post_data or '{}')
            return request.get('filter', {}).get('keyword') == keyword
        with operation('read', 'search_material'):
            with page.expect_response(is_search, timeout=20000) as response:
                drawer.get_by_role('button', name='搜索', exact=True).click()
            payload = response.value.json()
        if payload.get('success') and payload.get('data', {}).get('total') == 0:
            raise MaterialNotFound('平台素材已不存在：' + item['name'])
        if not payload.get('success') or payload.get('data', {}).get('total') != 1:
            raise RuntimeError('素材搜索结果不是唯一一张：' + item['name'])
        expect(drawer.locator('.d-v-loading:visible')).to_have_count(0)
        card = drawer.locator('.material-image-card').filter(has=page.get_by_text(platform_name_pattern(platform_name)))
        expect(card).to_have_count(1)
        url = card.locator('img').get_attribute('data-src') or card.locator('img').get_attribute('src')
        resource = image_id(url)
        if cached and (cached.get('image_id') or cached.get('_expected_resource')) not in (None, resource):
            raise RuntimeError('历史平台素材资源ID已变化，禁止改用另一资源或重传')
        if item['name'] in cache and cache[item['name']].get('sha256') != item['sha256']:
            raise RuntimeError('同一素材唯一名与缓存字节指纹冲突')
        if resource in chosen.values():
            raise RuntimeError('不同素材返回同一图片资源，停止分配')
        if not resolve_only:
            card.click()
            expect(banner).to_contain_text(re.compile(rf'已选择\s*{initial_count + n}(?!\d)'))
        chosen[item['key']] = resource
        resolved = verified_material(payload, item, cache, resource, platform_name=platform_name)
        for alias, entry in list(cache.items()):
            if isinstance(entry, dict) and entry.get('sha256') == item['sha256'] and entry.get('platform_name', alias) == platform_name:
                cache[alias] = {**resolved, 'key': entry.get('key')}
        cache[item['name']] = resolved
        audit_record('material_reuse_verified', count=1, cache_hit=bool(cached), image_id=resolved['image_id'],
                     sha256=resolved['sha256'], width=resolved['width'], height=resolved['height'],
                     seller_id=resolved['seller_id'], reference_sha256=hashlib.sha256(platform_name.encode()).hexdigest(),
                     reason_code='content-alias' if cached and platform_name != item['name'] else 'exact-name' if cached else 'platform-search')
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
        matches = [b for b in boxes if b['images'] == [chosen[item['key']]] and not b['name']]
        if len(matches) != 1:
            raise RuntimeError('规格图未唯一对应到新建空白规格：' + item['key'])
        result[item['key']] = matches[0]['id']
    return result


def disable_spec_images_toggle(page):
    """无规格图模式：关闭千帆「添加规格图」开关并确认弹窗。"""
    sw = page.locator('.d-switch').filter(has=page.locator('.d-switch-simulator.checked'))
    if not sw.count():
        return
    sw.first.click()
    page.wait_for_timeout(600)
    modal = page.locator('.d-modal:visible, .d-dialog:visible')
    if modal.count():
        for label in ('确定', '确认'):
            btn = modal.get_by_role('button', name=label, exact=True)
            if btn.count():
                btn.first.click()
                page.wait_for_timeout(500)
                break
    expect(page.locator('.d-switch').filter(has=page.locator('.d-switch-simulator.checked'))).to_have_count(0, timeout=5000)
    log('spec_images_toggle_disabled')


def assign_missing_specs(page, data, items, cache, evidence):
    inputs = page.get_by_placeholder('请输入规格值', exact=True)
    existing = inputs.evaluate_all('es=>es.map(e=>e.value).filter(Boolean)')
    names = [s['name'] for s in data['skus']]
    if any(n not in names for n in existing) or len(existing) != len(set(existing)):
        raise RuntimeError('页面仍有模板旧规格或重复规格')
    missing = [s for s in data['skus'] if s['name'] not in existing]
    if not missing:
        return
    if data.get('spec_images', True) is False or page.get_by_text('批量上传规格图', exact=True).count() == 0:
        for sku in missing:
            values = page.get_by_placeholder('请输入规格值', exact=True)
            before_count = values.count()
            blank = [i for i, v in enumerate(values.evaluate_all('es=>es.map(e=>e.value)')) if not v]
            if len(blank) != 1:
                raise RuntimeError('未唯一识别新增空白规格框，停止填写')
            fill_if_changed(values.nth(blank[0]), sku['name'], expected_before='')
            expect(values).to_have_count(before_count + 1, timeout=5000)
        log('spec_names_created_without_batch_button', count=len(missing))
        return
    missing_ids = {s['record_id'] for s in missing}
    batch = [i for i in items if i['kind'] == 'sku' and i['owner'] in missing_ids]
    # One resource can create only one blank SKU per picker confirmation.
    # Finish naming each group before opening the same card for another SKU.
    for group in distinct_resource_batches(batch, cache):
        _assign_spec_group(page, data, group, cache, evidence)
    log('spec_images_assigned_by_id', count=len(batch))


def distinct_resource_batches(items, cache):
    groups = []
    for item in items:
        resource = cached_material(item, cache)
        if not resource or not resource.get('image_id'):
            raise RuntimeError('规格素材尚未实时解析，禁止重复点击未确认卡片')
        image = resource['image_id']
        for group, images in groups:
            if len(group) < 50 and image not in images:
                group.append(item); images.add(image); break
        else:
            groups.append(([item], {image}))
    return [group for group, _ in groups]


def _assign_spec_group(page, data, batch, cache, evidence):
    chosen = select_materials(page, page.get_by_text('批量上传规格图', exact=True), batch, cache, evidence)
    # 用真实资源 ID 找到新建空白规格，再填名称；不使用位置或上传完成顺序。
    snapshot = page.locator(BOXES).evaluate_all('''es=>es.map(e=>({id:e.id,
        name:e.querySelector('input')?.value,
        images:[...e.querySelectorAll('.upload-image img')].map(i=>new URL(i.getAttribute('data-src')||i.src).pathname)}))''')
    bindings = spec_bindings(batch, chosen, snapshot)
    expected = {s['record_id']: s['name'] for s in data['skus']}
    for item in batch:
        box = page.locator('[id=' + json.dumps(bindings[item['key']], ensure_ascii=False) + ']')
        target = box.get_by_placeholder('请输入规格值', exact=True)
        if target.input_value():
            raise RuntimeError('新素材意外对应到已有规格')
        target.fill(expected[item['owner']])
        target.blur()
        sku_row(page, expected[item['owner']])


def sync_images(page, container, items, cache, evidence):
    # 清空前实时检索全部目标，缓存命中不代表素材仍存在。
    if items:
        _select_material_batch(page, container.locator('.upload-anchor:visible, .upload-image:visible').last,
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


def fill_if_changed(locator, value, numeric=False, expected_before=None):
    from decimal import Decimal, InvalidOperation
    if not isinstance(value, str):
        raise ValueError('填写值必须是字符串')
    expect(locator).to_have_count(1)
    numeric = numeric or locator.evaluate("element => element.tagName === 'INPUT' && Boolean(element.closest('.d-input-number'))") is True
    if numeric and value:
        try:
            if not Decimal(value).is_finite():
                raise ValueError('数值填写要求有限值')
        except InvalidOperation:
            raise ValueError('数值填写要求有效数字') from None
    def same_value(actual):
        if not numeric or not actual or not value:
            return actual == value
        try:
            before, requested = Decimal(actual), Decimal(value)
            return before.is_finite() and requested.is_finite() and before == requested
        except InvalidOperation:
            return False
    current = locator.input_value()
    if expected_before is not None and current != expected_before:
        raise RuntimeError('目标输入已变化，停止填写')
    if same_value(current):
        return False
    # 动态表单会自动聚焦新规格。把值写入已定位的控件，避免浏览器
    # insertText 在焦点切换期间落到另一个输入框；仍走页面原生输入事件。
    locator.evaluate('''(element, input) => {
        if (!element.isConnected || element.disabled || element.readOnly ||
            !['INPUT', 'TEXTAREA'].includes(element.tagName) || element.value !== input.before)
            throw new Error('目标控件不可填写');
        element.focus();
        if (!element.isConnected || element.value !== input.before)
            throw new Error('目标控件在聚焦后发生变化');
        const prototype = element.tagName === 'TEXTAREA'
            ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, input.value);
        element.dispatchEvent(new Event('input', {bubbles: true}));
        element.dispatchEvent(new Event('change', {bubbles: true}));
    }''', {'before': current, 'value': value})
    # 数字控件先异步同步模型；同一脚本内立刻失焦会按旧模型回写为空。
    # 独立浏览器动作让输入事件的微任务先完成，再触发失焦校验。
    locator.evaluate('element => element.blur()')
    try:
        if numeric:
            if not same_value(locator.input_value()):
                raise AssertionError('数值控件回读不符')
        else:
            expect(locator).to_have_value(value, timeout=5000)
    except AssertionError:
        raise RuntimeError('字段填写后未按预期保留，停止后续操作') from None
    return True


def fill_values(page, data, fresh=False):
    defaults = default_values(data['skus'])
    reset_row_search(page)
    blank_count = page.locator('tbody tr').evaluate_all('''es=>es.filter(e=>{
        let i=e.querySelector('[id$="-price"] input') || e.querySelector('input[placeholder="请输入"]'); return i && !i.value;
    }).length''')
    bulk = fresh or blank_count > 1
    default_inventory = data.get('default_inventory')
    stocks = page.locator('tbody tr [id$="-stock"] input').evaluate_all('es=>es.map(e=>e.value)')
    inventory_bulk = default_inventory is not None and any(v != default_inventory for v in stocks)
    # 新复制商品先批量填默认值；若千帆已改版无旧「批量填写」弹窗则直接走下方逐行精确填写。
    if (bulk or inventory_bulk) and page.get_by_text('批量填写', exact=True).count() == 1:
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
        price_box = row.locator('[id$="-price"] input')
        stock_box = row.locator('[id$="-stock"] input')
        if data.get('settings', {}).get('skus_enabled') is True:
            action = row.locator('.sku-enabled-btn')
            if action.inner_text().strip() == '启用':
                action.click()
            expect(action).to_have_text('不启用')
            expect(price_box).to_be_enabled()
        changes += fill_if_changed(price_box, sku['price'], numeric=True)
        changes += fill_if_changed(row.get_by_placeholder(LINK), sku['link'])
        changes += fill_if_changed(row.get_by_placeholder(NOTE), sku['note'])
        if 'inventory' in sku or fresh:
            changes += fill_if_changed(stock_box, str(sku.get('inventory', '')))
        if fresh:
            # 新副本不继承模板的库存和划线价；有明确数据才填写。
            market_box = row.get_by_placeholder('不小于售价', exact=True)
            if market_box.count() == 1:
                changes += fill_if_changed(market_box, str(sku.get('market_price', '')))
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
    assert_page_session(page)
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
        price_box = row.locator('[id$="-price"] input')
        stock_box = row.locator('[id$="-stock"] input')
        enabled = price_box.is_enabled()
        if data.get('settings', {}).get('skus_enabled') is True:
            expect(row.locator('.sku-enabled-btn')).to_have_text('不启用')
            expect(price_box).to_be_enabled()
        inventory = stock_box.input_value()
        if 'inventory' in sku:
            expect(stock_box).to_have_value(str(sku['inventory']))
        amount = price_box.input_value()
        if price_text(float(amount)) != price_text(float(sku['price'])):
            raise RuntimeError('售价回验失败')
        expect(row.get_by_placeholder(LINK)).to_have_value(sku['link'])
        expect(row.get_by_placeholder(NOTE)).to_have_value(sku['note'])
        if data.get('spec_images', True) is not False:
            item = next(i for i in items if i['key'] == 'sku:' + sku['record_id'])
            expected_image = cache[item['name']]['image_id']
            if previews(sku_box(page, sku['name'])) != [expected_image]:
                raise RuntimeError('规格与图片回验失败：' + sku['name'])
            expect(row.locator('.upload-image img')).to_have_count(1)
            report.append({'record_id': sku['record_id'], 'name': sku['name'], 'price': amount,
                           'inventory': inventory, 'enabled': enabled,
                           'image_id': expected_image, 'sha256': item['sha256'],
                           'link': sku['link'], 'note': sku['note']})
        else:
            report.append({'record_id': sku['record_id'], 'name': sku['name'], 'price': amount,
                           'inventory': inventory, 'enabled': enabled,
                           'image_id': None, 'sha256': None,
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
    with operation('write', 'save_product_draft', count=1):
        report.update(save_attempted=True)
        invalidate_persisted_product(page)
        try:
            started = _save_draft(page, config, config_path, data, items, cache, evidence, report)
        finally:
            invalidate_persisted_product(page)
        reopen_saved_draft(page, config, data, items, cache, evidence, report, started)


def _save_draft(page, config, config_path, data, items, cache, evidence, report):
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
                  [payload.get(k) for k in ('productDraftId', 'draftId', 'draft_id', 'id', 'spuId')] if isinstance(payload, dict) else [])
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
    return started


def reopen_saved_draft(page, config, data, items, cache, evidence, report, started=None):
    with operation('read', 'verify_saved_draft', recovery=True):
        return _reopen_saved_draft(page, config, data, items, cache, evidence, report, started)


def _reopen_saved_draft(page, config, data, items, cache, evidence, report, started=None):
    started = started if started is not None else time.monotonic()
    invalidate_persisted_product(page)
    draft_id = config['draft_id']
    identity = {'product_record': config['product_record'], 'window_id': config['window_id']}
    # 重新从后台打开草稿，回验服务端保存结果。
    with page.expect_response(lambda r: urllib.parse.urlsplit(r.url).path.endswith('/product/publish_render'),
                              timeout=25000) as rendered:
        page.goto('https://ark.xiaohongshu.com/app-item/good/edit/' + draft_id + '?isDraft=true')
    payload = rendered.value.json()
    if not payload.get('success'):
        raise RuntimeError('后台草稿读取失败')
    page._product_read_request = rendered.value.request
    persisted = read_persisted_product(page, config, fresh=True, recovery=True)
    if cache.get('_seller_id') and persisted['seller_id'] != cache['_seller_id']:
        raise RuntimeError('保存后平台卖家身份变化')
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
    if 'spec_order' in report:
        from sku_order import verify_spec_order
        verify_spec_order(page, report['spec_order'])
    report['saved_skus'] = verify(page, data, items, cache)
    report.update(saved=True, draft_url=page.url,
                  save_and_readback_seconds=round(time.monotonic() - started, 2))
    write_json(draft_ledger(config), {**identity, 'status': 'saved_and_verified', 'draft_id': draft_id,
                             'run_id': report['run_id']})


def _parse_formal_render(render_payload):
    """解析正式商品页 /product/publish_render 响应，提取正式 itemId、freeReturn 与全部 SKU 映射。"""
    payload = render_payload.get('data')
    if isinstance(payload, str):
        payload = json.loads(payload)
    detail = ((payload or {}).get('product') or {}).get('productDetail') or {}
    item = detail.get('item') or {}
    skus_raw = detail.get('skuList') or detail.get('skuData') or detail.get('skus') or []
    sku_map = {}
    for sku in skus_raw:
        sid = sku.get('skuId') or sku.get('id')
        name = None
        for v in (sku.get('skuVariantInfos') or sku.get('variants') or []):
            val = v.get('variantValue') or v.get('attributeValue') or v.get('value')
            if val:
                name = val
                break
        if not name:
            name = sku.get('name') or sku.get('specName')
        if sid and name:
            sku_map[name] = sid
    return {
        'item_id': item.get('itemId') or item.get('id'),
        'name': item.get('itemName') or item.get('name'),
        'free_return': item.get('freeReturn'),
        'sku_count': len(sku_map),
        'sku_map': sku_map,
    }


def _resolve_formal_item_id(page, expected_title, submit_started_ms):
    """通过官方商品列表页 /app-item/list/all 的 search_item_v2 响应解析异步建品生成的正式 item_id。"""
    for _ in range(5):
        found = []

        def on_resp(resp):
            try:
                if urllib.parse.urlsplit(resp.url).path.endswith('/product/search_item_v2') and resp.status == 200:
                    body = resp.json()
                    if isinstance(body, dict) and body.get('success'):
                        for it in ((body.get('data') or {}).get('items') or []):
                            if it.get('item_name') == expected_title and not it.get('deleted'):
                                found.append(it)
            except Exception:
                pass

        page.on('response', on_resp)
        try:
            page.goto('https://ark.xiaohongshu.com/app-item/list/all', wait_until='domcontentloaded', timeout=30000)
            page.wait_for_timeout(3500)
        finally:
            page.remove_listener('response', on_resp)

        recent = [it for it in found if (it.get('create_time') or 0) >= submit_started_ms - 60000]
        candidates = recent or found
        if candidates:
            candidates.sort(key=lambda x: x.get('create_time') or 0, reverse=True)
            item_id = candidates[0].get('item_id')
            if item_id:
                return item_id
        time.sleep(4)
    return None


def submit_new_product(page, config, config_path, data, evidence, report):
    """在明确授权（--submit）下首次提交新建商品，并回读正式商品页核验售后设置与全部正式 SKU ID。"""
    with operation('write', 'submit_new_product', count=1):
        report.update(submit_attempted=True)
        invalidate_persisted_product(page)
        try:
            started = _submit_new_product(page, config, config_path, data, evidence, report)
        finally:
            invalidate_persisted_product(page)
        return started


def _submit_new_product(page, config, config_path, data, evidence, report):
    ledger_path = draft_ledger(config)
    identity = {'product_record': config['product_record'], 'window_id': config['window_id']}
    # 提交前强制重新对齐「手工上架」与「七天无理由」，防止草稿重开界面默认勾选覆盖。
    set_services(page, data)
    verify_services(page, data)
    errors = page.get_by_text(re.compile(r'^\d+ 项必填$|^错误项'))
    if errors.count():
        raise RuntimeError('提交前页面存在错误提示：' + str(errors.all_inner_texts()))
    write_json(ledger_path, {**identity, 'status': 'submit_attempted', 'editor_url': page.url,
                             'run_id': report['run_id']})
    started = time.monotonic()
    submit_started_ms = int(time.time() * 1000)
    captured = []

    def on_response(resp):
        try:
            if resp.request.method in ('POST', 'PUT', 'PATCH'):
                path = urllib.parse.urlsplit(resp.url).path
                if any(k in path.lower() for k in ('product', 'item', 'good', 'publish', 'create', 'submit')):
                    try:
                        body = resp.json()
                    except Exception:
                        body = resp.text()[:500]
                    captured.append({'path': path, 'status': resp.status, 'body': body})
        except Exception:
            pass

    page.on('response', on_response)
    try:
        button = page.get_by_role('button', name='提交商品', exact=True)
        expect(button).to_have_count(1)
        expect(button).to_be_enabled()
        button.click()
        deadline = time.time() + 35
        success_url = None
        while time.time() < deadline:
            cur = page.url or ''
            if '/app-item/good/success' in cur:
                success_url = cur
                break
            for btn_txt in ('确认提交', '继续提交', '确定提交'):
                confirm = page.get_by_role('button', name=btn_txt, exact=True)
                if confirm.count() and confirm.first.is_visible():
                    confirm.first.click()
                    time.sleep(1)
            time.sleep(0.5)
    finally:
        page.remove_listener('response', on_response)

    task_id = None
    for item in captured:
        if item['path'].endswith('/product/batch_create_item') and isinstance(item.get('body'), dict):
            if not item['body'].get('success') or item['body'].get('code') not in (0, 200):
                write_json(evidence / ('submit-response-' + report['run_id'] + '.json'),
                           {'final_url': page.url, 'captured': captured})
                write_json(ledger_path, {**identity, 'status': 'submit_rejected',
                                         'message': item['body'].get('msg'), 'run_id': report['run_id']})
                raise RuntimeError('商品提交返回失败，已记录响应；停止重复点击')
            task_id = (item['body'].get('data') or {}).get('taskId')

    write_json(evidence / ('submit-response-' + report['run_id'] + '.json'),
               {'final_url': page.url, 'task_id': task_id, 'captured': captured})
    if not success_url and not task_id:
        raise RuntimeError('商品提交结果未知（未跳转成功页且未返回 taskId）；已停止重试并保留响应')

    time.sleep(3)
    with operation('read', 'verify_submitted_product', recovery=True):
        product_id = _resolve_formal_item_id(page, data['title'], submit_started_ms)
        if not product_id:
            write_json(ledger_path, {**identity, 'status': 'submitted_needs_readback',
                                     'task_id': task_id, 'run_id': report['run_id']})
            raise RuntimeError('商品已提交受理，但列表暂未查到正式商品 ID；禁止重复提交，请人工核查')
        formal_url = 'https://ark.xiaohongshu.com/app-item/good/edit/' + product_id
        with page.expect_response(lambda r: urllib.parse.urlsplit(r.url).path.endswith('/product/publish_render'),
                                  timeout=30000) as rendered:
            page.goto(formal_url, wait_until='domcontentloaded')
        formal_payload = rendered.value.json()
        if not formal_payload.get('success'):
            raise RuntimeError('正式商品页回读失败')
        parsed = _parse_formal_render(formal_payload)
        if data.get('settings', {}).get('seven_day_returns') is False and parsed['free_return'] != 2:
            raise RuntimeError('提交后后台七天无理由设置不是不支持')
        expected_names = {s['name'] for s in data['skus']}
        if set(parsed['sku_map']) != expected_names:
            raise RuntimeError('提交后正式商品规格集合与输入不符')
        final_id = parsed['item_id'] or product_id
        config['product_id'] = final_id
        config['submitted_product_id'] = final_id
        write_json(config_path, config)
        write_json(ledger_path, {**identity, 'status': 'submitted_and_verified', 'product_id': final_id,
                                 'task_id': task_id, 'run_id': report['run_id']})
        report.update(
            submitted=True,
            product_id=final_id,
            task_id=task_id,
            formal_url='https://ark.xiaohongshu.com/app-item/good/edit/' + final_id,
            formal_sku_map=parsed['sku_map'],
            stored_free_return_code=parsed['free_return'],
            submit_seconds=round(time.monotonic() - started, 2),
        )
    return started


def _legacy_main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['prepare', 'fill', 'run'])
    parser.add_argument('--config', default='optimized-config.json')
    parser.add_argument('--save-draft', action='store_true')
    parser.add_argument('--submit', action='store_true', help='获本人明确授权后首次正式提交新商品并回读正式商品ID与SKU ID')
    parser.add_argument('--no-spec-images', '--without-spec-images', dest='no_spec_images', action='store_true', help='无规格图模式：关闭千帆添加规格图开关，不上传或校验规格图')
    args = parser.parse_args()
    config_path = ROOT / args.config
    config = json.loads(config_path.read_text(encoding='utf-8'))
    if args.no_spec_images:
        config['spec_images'] = False
    use_spec_images = config.get('spec_images', True) is not False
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
    data = prepare(config, evidence / 'prepared.json', evidence / 'assets', spec_images=use_spec_images) if args.action in ('prepare', 'run') else json.loads((ROOT / 'prepared.json').read_text(encoding='utf-8'))
    if not use_spec_images:
        data['spec_images'] = False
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
            raw_short = data.get('short_title') or data['title']
            short_out, short_w = [], 0
            for ch in raw_short:
                w_ch = 1 if ord(ch) < 128 else 2
                if short_w + w_ch > 24:
                    break
                short_out.append(ch); short_w += w_ch
            fill_if_changed(field(page, '导购短标题').locator('input'), ''.join(short_out))
            if data.get('description'):
                fill_if_changed(field(page, '详情页描述').locator('textarea'), data['description'])
            set_attributes(page, data, config)
            for kind in ('main','detail','sku'):
                group=[i for i in items if i['kind']==kind]
                if group:
                    if kind=='sku':
                        batch_btn = page.get_by_text('批量上传规格图',exact=True)
                        opener = batch_btn if batch_btn.count() else image_field(page,'main').locator('.upload-anchor:visible').last
                    else:
                        opener = image_field(page,kind).locator('.upload-anchor:visible').last
                    probe_materials(page,opener,group,cache,evidence)
            upload_materials(browser, config, items, cache, evidence)
            persist_material_cache(config,cache)
            if not use_spec_images:
                disable_spec_images_toggle(page)
            assign_missing_specs(page, data, items, cache, evidence)
            for kind, label in [('main', '商品主图'), ('detail', '详情页图片')]:
                sync_images(page, image_field(page, kind), [i for i in items if i['kind'] == kind], cache, evidence)
            if use_spec_images:
                for sku in data['skus']:
                    item = next(i for i in items if i['key'] == 'sku:' + sku['record_id'])
                    sync_images(page, sku_box(page, sku['name']), [item], cache, evidence)
            report['values'] = fill_values(page, data, fresh)
            set_services(page, data)
            report['settings'] = data.get('settings', {})
            from sku_order import ordered_names, spec_names
            names = spec_names(page)
            if sorted(names) != sorted(sku['name'] for sku in data['skus']):
                raise RuntimeError('页面规格与创建输入不符')
            desired = ordered_names(names)
            apply_spec_order(page, desired, evidence)
            report['spec_order'] = desired
            report['skus'] = verify(page, data, items, cache)
            persist_material_cache(config,cache)
            report['fill_seconds'] = round(time.monotonic() - browser_started, 2)
            report['editor_url'] = page.url
            write_json(report_path, report)
            if args.save_draft:
                write_json(report_path, report)
                save_draft(page, config, config_path, data, items, cache, evidence, report)
            if args.submit:
                write_json(report_path, report)
                submit_new_product(page, config, config_path, data, evidence, report)
            report['elapsed_seconds'] = round(time.monotonic() - started, 2)
            write_json(report_path, report)
            write_json(evidence / 'latest.json', report)
            log('optimized_finished', report=str(report_path), fill_seconds=report['fill_seconds'],
                submitted=bool(report.get('submitted')))
        except Exception as error:
            report['error'] = 'product-step-result-unknown'
            report['error_class'] = type(error).__name__ if type(error).__name__ in ('RuntimeError', 'ValueError', 'TimeoutError', 'ControlStop') else 'OperationError'
            write_json(report_path, report)
            from browser_pages import capture_failure
            capture_failure(page, evidence, RuntimeError('商品步骤未完成，请核对断点'))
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
