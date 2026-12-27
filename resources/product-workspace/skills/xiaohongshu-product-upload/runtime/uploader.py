"""比特＋飞书＋Playwright 的提交前填写样机。不会保存草稿或提交商品。"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import time
import urllib.parse
import urllib.request
from functools import wraps
from audit_log import record as audit_record
from operation_control import operation, ACTIVE as ACTIVE_CONTROL

from playwright.sync_api import sync_playwright, expect

ROOT = Path(os.environ.get('XHS_PRODUCT_WORKDIR') or Path(__file__).resolve().parent).expanduser().resolve()


def log(event, **data):
    # 原有调用中的标题、规格名、价格及页面内容不进入任何新日志。
    allowed = {}
    for key, value in data.items():
        if key in ('record_id', 'sku_id', 'share_record_id', 'netdisk_object_id'):
            if isinstance(value, (str, int)) and not isinstance(value, bool) and re.fullmatch(r'[A-Za-z0-9_-]{1,128}', str(value)):
                allowed[key] = str(value)
        elif key in ('sha256', 'link_sha256'):
            if isinstance(value, str) and re.fullmatch(r'[a-f0-9]{64}', value):
                allowed[key] = value
        elif key in ('count', 'size', 'attempt', 'duration_ms'):
            if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0:
                allowed[key] = value
        elif key in ('cache', 'reason', 'stage'):
            if isinstance(value, str) and re.fullmatch(r'[a-z][a-z0-9_]{0,63}', value):
                allowed[key] = value
    payload = audit_record(event, **allowed)
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def controlled(kind, name):
    def decorate(function):
        @wraps(function)
        def call(*args, **kwargs):
            if kind == 'local':
                if ACTIVE_CONTROL.get() is None:
                    raise RuntimeError('商品表单步骤必须通过 scripts/upload.py 统一入口执行')
                started = time.monotonic()
                log('local_step_started', stage=name)
                try:
                    result = function(*args, **kwargs)
                except BaseException:
                    log('local_step_failed', stage=name, reason='local_step_failed', duration_ms=round((time.monotonic() - started) * 1000))
                    raise
                log('local_step_complete', stage=name, duration_ms=round((time.monotonic() - started) * 1000))
                return result
            with operation(kind, name):
                return function(*args, **kwargs)
        return call
    return decorate


def share_url(value):
    if value is None or value == "":
        return ""
    if not isinstance(value, str):
        raise ValueError("发货链接必须是字符串")
    value = value.strip()
    match = re.fullmatch(r"\[[^\]]*\]\((https?://[^\s]+)\)", value)
    if match:
        value = match.group(1)
    parsed = urllib.parse.urlsplit(value)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or any(c.isspace() for c in value):
        raise ValueError("发货链接格式不正确")
    return value


def price_text(value):
    if isinstance(value, bool) or not isinstance(value, (float, int)):
        raise ValueError("规格价格缺失或不是数字")
    if not math.isfinite(value) or value <= 0:
        raise ValueError("规格价格必须大于零")
    return f"{value:.2f}"


def delivery_share(value, extraction_code=None):
    """原始分享材料保留，平台字段只取完整 URL，提取码独立返回。"""
    raw = value
    if value is None or value == '':
        return {'raw_share_text': raw, 'original_url': '', 'delivery_url': '', 'extraction_code': extraction_code}
    if not isinstance(value, str):
        raise ValueError('分享材料必须是字符串')
    try:
        url = share_url(value)
    except ValueError:
        candidates = set(re.findall(r'https?://[^\s<>\[\]()，。；]+', value))
        if len(candidates) != 1:
            raise ValueError('分享材料没有唯一链接，先确认对应资料')
        url = share_url(candidates.pop())
    query_codes = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query).get('pwd', [])
    text_codes = re.findall(r'(?:提取码|提取密码)\s*[:：]?\s*([a-zA-Z0-9]{4})(?![a-zA-Z0-9])', value)
    codes = query_codes + text_codes + ([extraction_code] if extraction_code is not None else [])
    if any(not isinstance(c, str) or not re.fullmatch(r'[a-zA-Z0-9]{4}', c) for c in codes):
        raise ValueError('提取码格式不正确')
    if len(set(codes)) > 1:
        raise ValueError('链接中的提取码与独立提取码不一致，先核对，不猜测替换')
    return {'raw_share_text': raw, 'original_url': url, 'delivery_url': url,
            'extraction_code': codes[0] if codes else None}


def delivery_url(value):
    return delivery_share(value)['delivery_url']


def inventory_text(value):
    if (isinstance(value, bool) or not isinstance(value, (int, float))
            or not math.isfinite(value) or value < 0 or int(value) != value):
        raise ValueError('库存必须是非负整数')
    return str(int(value))


def attachment_path(folder, attachment):
    name = attachment.get("name", "")
    if not name or Path(name).name != name or any(c in name for c in ("/", "\\", ":")):
        raise ValueError("附件文件名不安全")
    if Path(name).suffix.lower() not in (".png", ".jpg", ".jpeg"):
        raise ValueError("附件不是支持的图片类型")
    return folder / name


def lark(args, cwd=ROOT, binary=False):
    if args[:2] in (['base', '+record-get'], ['base', '+record-list'], ['base', '+field-list']):
        kind = 'read'
    elif args[:2] == ['base', '+record-upsert']:
        kind = 'write'
        # 恢复救济只允许既有处理结果回写；其他字段仍走普通写入闸门。
        if args.count('--json') == 1:
            position = args.index('--json') + 1
            try:
                fields = json.loads(args[position])
            except (IndexError, TypeError, ValueError):
                fields = None
            if isinstance(fields, dict) and set(fields) == {'处理结果'}:
                kind = 'writeback'
    elif len(args) >= 3 and args[0] == 'api' and args[1] in ('GET', 'POST', 'PATCH', 'PUT', 'DELETE'):
        kind = 'read' if args[1] == 'GET' else 'write'
    else:
        raise ValueError('未登记的飞书操作类型，停止执行')
    fields = {'action': args[1].lstrip('+').replace('-', '_') if args[0] == 'base' else 'api_' + args[1].lower()}
    for flag, key in (('--table-id', 'table_id'), ('--record-id', 'record_id')):
        matches = [args[index + 1] for index, value in enumerate(args[:-1]) if value == flag]
        if len(matches) == 1 and re.fullmatch(r'[A-Za-z0-9_-]{1,128}', matches[0]):
            fields[key] = matches[0]
    with operation(kind, 'lark_request', service='lark', **fields):
        return _lark(args, cwd, binary)


def _lark(args, cwd, binary):
    env = dict(os.environ)
    if os.name != 'nt':
        extras = [str(Path.home() / '.local' / 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
        parts = [p for p in env.get('PATH', '').split(os.pathsep) if p]
        for item in reversed(extras):
            if item not in parts:
                parts.insert(0, item)
        env['PATH'] = os.pathsep.join(parts)
    executable = shutil.which("lark-cli", path=env.get("PATH") or None)
    if not executable:
        raise RuntimeError("未找到已配置的 lark-cli")
    proc = subprocess.run([executable, *args], cwd=cwd, capture_output=True, text=True, timeout=90, encoding='utf-8', env=env)
    if proc.returncode:
        raise RuntimeError(f"飞书命令失败：{proc.stderr.strip() or proc.stdout.strip()}")
    if binary:
        return
    result = json.loads(proc.stdout)
    if not result.get("ok"):
        raise RuntimeError(f"飞书返回失败：{result.get('error')}")
    return result["data"]


def record(config, table, record_id):
    return lark(["base", "+record-get", "--base-token", config["base_id"],
                 "--table-id", table, "--record-id", record_id, "--as", config.get('identity', 'bot')])["record"]


def record_set(config, table, ids):
    wanted = set(ids)
    if len(wanted) != len(ids):
        raise ValueError('配置中有重复规格记录ID')
    found = {}; offset = 0
    while True:
        payload = lark(['base', '+record-list', '--base-token', config['base_id'],
                        '--table-id', table, '--limit', '200', '--offset', str(offset), '--as', config.get('identity', 'bot')])
        fields = payload['fields']; record_ids = payload['record_id_list']; values = payload['data']
        if len(record_ids) != len(values) or any(len(row) != len(fields) for row in values):
            raise RuntimeError('飞书列式记录结构不一致')
        for rid, row in zip(record_ids, values):
            if rid in wanted:
                if rid in found:
                    raise RuntimeError('飞书分页返回重复记录ID')
                found[rid] = dict(zip(fields, row))
        if set(found) == wanted:
            return found
        if not payload.get('has_more'):
            raise RuntimeError('飞书缺少指定规格记录：' + str(sorted(wanted - set(found))))
        if not record_ids:
            raise RuntimeError('飞书分页返回空页但仍声明有下一页')
        offset += len(record_ids)


def download(attachment, folder, legacy_folder=None, identity='bot'):
    if legacy_folder is not None:
        old_path = attachment_path(legacy_folder, attachment)
        old_proof = legacy_folder / (old_path.name + '.source.json')
        if old_path.exists() and old_proof.exists():
            proof = json.loads(old_proof.read_text(encoding='utf-8'))
            if (old_path.stat().st_size == attachment.get('size')
                    and proof.get('resource') == attachment['file_token']
                    and proof.get('sha256') == hashlib.sha256(old_path.read_bytes()).hexdigest()):
                log('asset_cache_checked', cache='legacy_hit', reason='identity_and_bytes_verified', size=old_path.stat().st_size, sha256=proof['sha256'])
                return str(old_path)
    path = attachment_path(folder, attachment)
    size = attachment.get("size")
    if not isinstance(size, int) or not 0 < size <= 5 * 1024 * 1024:
        raise ValueError("附件大小缺失或超过5MB")
    proof_path = folder / (path.name + ".source.json")
    proof = json.loads(proof_path.read_text(encoding='utf-8')) if proof_path.exists() else {}
    valid = (path.exists() and path.stat().st_size == size
             and proof.get("resource") == attachment["file_token"]
             and proof.get("sha256") == hashlib.sha256(path.read_bytes()).hexdigest())
    if not valid:
        log('asset_cache_checked', cache='miss', reason='identity_or_bytes_changed', size=size)
        resource_id = urllib.parse.quote(attachment["file_token"], safe="")
        lark(["api", "GET", f"/open-apis/drive/v1/medias/{resource_id}/download",
              "--as", identity, "--output", "./" + path.name], cwd=folder, binary=True)
    else:
        log('asset_cache_checked', cache='hit', reason='identity_and_bytes_verified', size=size, sha256=proof['sha256'])
    if not path.exists() or path.stat().st_size != size:
        raise RuntimeError("下载文件大小与飞书附件不符")
    proof_path.write_text(json.dumps({"resource": attachment["file_token"],
                                     "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}), encoding='utf-8')
    return str(path)


def owned_download(attachment, assets, owner, config=None):
    if not re.fullmatch(r'[A-Za-z0-9_-]+', owner):
        raise ValueError('附件归属标识不安全')
    attachment_path(assets, attachment)
    from local_assets import local_asset_path
    local = local_asset_path(attachment, owner, config or {})
    if local is not None:
        log('asset_cache_checked', cache='local_asset', reason='registered_local_identity_verified')
        return local
    resource = hashlib.sha256(attachment['file_token'].encode()).hexdigest()[:16]
    folder = assets / owner / resource
    folder.mkdir(parents=True, exist_ok=True)
    return download(attachment, folder, legacy_folder=assets, identity=(config or {}).get('identity', 'bot'))


def sku_values(product, sku):
    price = sku.get('商品规格价', sku.get('价格'))
    if price is None:
        price = product.get('价格')
    return price_text(price), sku.get('发货说明') or product.get('发货说明') or ''


def prepare(config, output=None, assets=None, spec_images=None):
    folder = Path(assets) if assets is not None else ROOT / "assets"
    folder.mkdir(exist_ok=True)
    use_spec_images = (config.get('spec_images', True) is not False) if spec_images is None else bool(spec_images)
    product = record(config, config["product_table"], config["product_record"])
    expected_shop = config.get('source_shop')
    if not expected_shop or not product.get("商品标题") or product.get("店铺") != expected_shop:
        raise ValueError("需明确 source_shop，且飞书商品标题/店铺须与配置一致")
    data = {"title": product["商品标题"], "main": [], "details": [], "skus": [],
            "spec_images": use_spec_images,
            "backend_url": share_url(product.get('商品后台链接')),
            "description": product.get('详情页描述') or '',
            "settings": {k: config[k] for k in ('skus_enabled', 'manual_listing', 'seven_day_returns') if k in config}}
    if config.get('default_inventory') is not None:
        data['default_inventory'] = inventory_text(config['default_inventory'])
    for field, key in [("主图", "main"), ("详情图", "details")]:
        for att in product.get(field) or []:
            data[key].append(owned_download(att, folder, config['product_record'] + '-' + key, config))
    if not 1 <= len(data['main']) <= 10 or not 1 <= len(data['details']) <= 100:
        raise ValueError('商品需要1～10张主图、1～100张详情图')
    sku_records = record_set(config, config['sku_table'], config['sku_records'])
    from delivery_shares import prepare_deliveries
    deliveries = prepare_deliveries(config, sku_records, record_set)
    for rid in config["sku_records"]:
        sku = sku_records[rid]
        if sku.get("商品记录ID") != config["product_record"]:
            raise ValueError("规格关联到了其他商品")
        images = sku.get("规格图") or []
        if not sku.get("规格名称") or (use_spec_images and len(images) != 1):
            raise ValueError("规格名称或唯一规格图缺失")
        price, _ = sku_values(product, sku)
        data["skus"].append({"record_id": rid, "name": sku["规格名称"],
                             "price": price, "pages": sku["页数"],
                             "image": owned_download(images[0], folder, rid, config) if use_spec_images else None,
                             **deliveries[rid]})
        inventory = sku.get('库存')
        if inventory is None:
            inventory = product.get('默认库存')
        if inventory is None:
            inventory = config.get('default_inventory', 1000)
        if inventory is not None:
            data['skus'][-1]['inventory'] = inventory_text(inventory)
    names = [s["name"] for s in data["skus"]]
    if not names or len(names) != len(config["sku_records"]) or len(set(names)) != len(names):
        raise ValueError("规格记录数量不符或名称重复")
    from product_state import atomic_json
    atomic_json(Path(output) if output is not None else ROOT / 'prepared.json', data)
    log("prepared", record_id=config['product_record'], count=len(names), stage='assets_and_deliveries_verified')
    return data


@controlled('local', 'bitbrowser_ports_read')
def bit_json(config, route):
    if route != '/browser/ports':
        raise ValueError('未登记的比特读取路径')
    origin = urllib.parse.urlsplit(config["bit_api"])
    if origin.hostname not in ("localhost", "127.0.0.1") or origin.scheme != "http":
        raise ValueError("比特接口必须是本机地址")
    req = urllib.request.Request(config["bit_api"] + route, data=b"{}",
                                 headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=15) as response:
        result = json.load(response)
    if not result.get("success"):
        raise RuntimeError("比特接口返回失败：" + str(result.get("msg")))
    return result.get("data")


@controlled('local', 'browser_connection_read')
def existing_page(playwright, config):
    ports = bit_json(config, "/browser/ports")
    port = ports.get(config["window_id"])
    if not port or not 0 < int(port) < 65536:
        raise RuntimeError("指定比特窗口尚未打开")
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(f"http://127.0.0.1:{port}/json/version", timeout=10) as response:
        ws = json.load(response)["webSocketDebuggerUrl"]
    if urllib.parse.urlsplit(ws).hostname not in ("localhost", "127.0.0.1"):
        raise RuntimeError("浏览器连接地址不是本机")
    browser = playwright.chromium.connect_over_cdp(ws, timeout=15000)
    pages = [page for context in browser.contexts for page in context.pages
             if urllib.parse.urlsplit(page.url).hostname == "ark.xiaohongshu.com"
             and urllib.parse.urlsplit(page.url).path == "/app-item/good/create"]
    if len(pages) != 1:
        raise RuntimeError("必须唯一匹配当前商品创建页，不会自动创建重复商品")
    page = pages[0]
    page.set_default_timeout(12000)
    from browser_pages import assert_page_session
    assert_page_session(page)
    expect(page.get_by_text(config["shop_name"], exact=True)).to_be_visible()
    return page


def field(page, label):
    return page.locator(".FormItemLine").filter(has=page.get_by_text(label, exact=True))


@controlled('local', 'specs_fill')
def ensure_specs(page, data):
    area = page.locator(".goods-variants")
    if not area.locator(".variant-info").count():
        area.get_by_text("套装规格", exact=True).click()
    existing = area.get_by_placeholder("请输入规格值", exact=True).evaluate_all("es=>es.map(e=>e.value).filter(Boolean)")
    if any(value not in [s["name"] for s in data["skus"]] for value in existing):
        raise RuntimeError("编辑页含有本轮以外的规格，停止覆盖")
    for sku in data["skus"]:
        row = page.locator("tbody tr").filter(has_text=sku["name"])
        if row.count() == 1:
            continue
        if row.count() > 1:
            raise RuntimeError("页面存在重复规格行")
        inputs = area.get_by_placeholder("请输入规格值", exact=True)
        pending = next((i for i in range(inputs.count()) if inputs.nth(i).input_value() == sku["name"]), None)
        target = pending if pending is not None else next((i for i in range(inputs.count()) if not inputs.nth(i).input_value()), None)
        if target is None:
            raise RuntimeError("没有可添加的新规格输入框")
        inputs.nth(target).fill(sku["name"])
        inputs.nth(target).blur()
        expect(row).to_have_count(1, timeout=10000)
    log("specs_ready", count=len(data['skus']))


@controlled('local', 'image_preview_read')
def preview_ids(container):
    urls = container.locator(".upload-image img").evaluate_all("es=>es.map(e=>e.getAttribute('data-src')||e.src)")
    return [urllib.parse.urlsplit(url).path for url in urls]


@controlled('local', 'upload_drawer_close')
def close_upload_drawers(page):
    settle_upload_modal(page)
    for selector in (".material-upload-drawer:visible", ".material-space-drawer:visible"):
        # Locator 每次重新解析节点，避免重渲染后的旧 element handle。
        for attempt in range(3):
            drawer = page.locator(selector)
            if not drawer.count():
                break
            try:
                drawer.last.get_by_role("button", name="取消", exact=True).click(timeout=1500)
                settle_upload_modal(page)
                expect(page.locator(selector)).to_have_count(0, timeout=1500)
                break
            except Exception:
                settle_upload_modal(page)
                if attempt == 2:
                    raise


@controlled('local', 'upload_notification_close')
def settle_upload_modal(page):
    """仅关闭可识别的上传完成通知；选择取消绝不转为确认。"""
    masks = page.locator('.d-modal-mask:visible')
    for _ in range(3):
        if not masks.count():
            return
        mask = masks.last
        text = mask.inner_text().strip()
        # 上传完成信息框是通知，选择/放弃/提交等交互均由调用方明确处理。
        if re.fullmatch(r'(?:提示\s*)?(?:本次共成功上传\s*\d+\s*个文件|上传完成|图片上传成功)\s*(?:关闭|知道了)', text):
            button = mask.get_by_role('button', name=re.compile(r'^(关闭|知道了)$'))
            if button.count() == 1:
                button.click()
                expect(mask).not_to_be_visible()
                continue
        raise RuntimeError('未识别的遮罩，保留现场并停止：' + text[:300])
    raise RuntimeError('上传通知未能关闭，保留现场')


def upload_into(page, container, paths, state, key):
    current = preview_ids(container)
    signature = hashlib.sha256("".join(hashlib.sha256(Path(path).read_bytes()).hexdigest() for path in paths).encode()).hexdigest()
    prior = state.get(key)
    if prior and prior["signature"] == signature and all(image in current for image in prior["images"]):
        log("upload_reused", sha256=signature, count=len(paths), cache='hit', reason='signature_and_preview_verified')
        return
    with operation('upload', 'image_upload', count=len(paths), sha256=signature):
        _upload_into(page, container, paths, state, key, current, signature)


def _upload_into(page, container, paths, state, key, current, signature):
    close_upload_drawers(page)
    container.locator(".upload-anchor:not(.upload-disabled)").last.click()
    drawer = page.locator(".material-space-drawer:visible")
    expect(drawer).to_be_visible()
    drawer.get_by_role("button", name="上传本地图片", exact=True).click()
    upload_window = page.locator(".material-upload-drawer:visible")
    expect(upload_window).to_be_visible()
    upload_window.locator("input[type=file]").set_input_files(paths)
    log("upload_started", sha256=signature, count=len(paths))
    expect(upload_window.get_by_text("上传成功", exact=True)).to_have_count(len(paths), timeout=60000)
    # 上传窗口确认仅选择素材，商品的保存／提交按钮从不被调用。
    upload_window.get_by_role("button", name="确认", exact=True).click()
    expect(upload_window).not_to_be_visible()
    # 当前组件在本地上传确认后自动选中素材并关闭选图抽屉。
    # 等待表单预览回验，避免再次点击正在退出的抽屉按钮。
    expect(container.locator(".upload-image img")).to_have_count(len(current) + len(paths), timeout=20000)
    after = preview_ids(container)
    added = after[len(current):]
    if len(added) != len(paths):
        raise RuntimeError("上传后素材数量不符，停止重复上传")
    state[key] = {"signature": signature, "images": added}
    (ROOT / "state.json").write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding='utf-8')
    log("upload_verified", sha256=signature, count=len(added))


@controlled('local', 'sku_fields_fill')
def fill_rows(page, data):
    pending = []
    for sku in data["skus"]:
        row = page.locator("tbody tr").filter(has_text=sku["name"])
        expect(row).to_have_count(1)
        amount = row.get_by_placeholder("请输入", exact=True).first
        amount.fill(sku["price"])
        amount.press("Tab")
        base = sku["price"].rstrip("0").rstrip(".")
        pattern = re.escape(base) + (r"0*" if "." in base else r"(?:\.0*)?")
        expect(amount).to_have_value(re.compile("^" + pattern + "$"))
        link = row.get_by_placeholder(re.compile("请输入准确的发货内容链接"))
        note = row.get_by_placeholder(re.compile("请输入准确的发货内容说明"))
        if sku["link"]:
            link.fill(sku["link"])
            expect(link).to_have_value(sku["link"])
        else:
            pending.append({"spec": sku["name"], "field": "发货链接"})
        if sku["note"]:
            note.fill(sku["note"])
            expect(note).to_have_value(sku["note"])
            note.press("Tab")
        else:
            pending.append({"spec": sku["name"], "field": "发货说明"})
        log("sku_filled", record_id=sku.get('record_id'), stage='fields_verified')
    return pending


@controlled('local', 'page_range_fill')
def set_page_range(page, data):
    value = f"{min(s['pages'] for s in data['skus'])}-{max(s['pages'] for s in data['skus'])}页"
    area = field(page, "页数范围").last
    if value not in area.inner_text():
        area.locator(".d-select-wrapper").click()
        custom = page.get_by_placeholder("请输入自定义名称，回车即添加", exact=True).filter(visible=True)
        custom.fill(value)
        custom.press("Enter")
    expect(area).to_contain_text(value)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["run", "prepare", "inspect", "fill"])
    args = parser.parse_args()
    config = json.loads((ROOT / "config.json").read_text(encoding='utf-8'))
    from product_state import assert_no_terminal
    assert_no_terminal(config, ROOT)
    raise RuntimeError('旧逐项上传入口仅保留工具函数；请使用 optimized_uploader.py 或 product_updates.py')
    if args.action in ("run", "prepare"):
        data = prepare(config)
        if args.action == "prepare":
            return
    else:
        data = json.loads((ROOT / "prepared.json").read_text(encoding='utf-8'))
    with sync_playwright() as p:
        page = existing_page(p, config)
        if args.action == "inspect":
            log("inspect", title=page.title(), specs=page.locator(".goods-variants").inner_text(),
                tables=page.locator("table").all_inner_texts())
            return
        title = page.get_by_placeholder("系统已自动在商品标题前拼接品牌名称，请勿重复填写品牌名称。", exact=True)
        title.fill(data["title"])
        expect(title).to_have_value(data["title"])
        started = time.monotonic()
        try:
            close_upload_drawers(page)
            set_page_range(page, data)
            ensure_specs(page, data)
            pending = fill_rows(page, data)
            state_path = ROOT / "state.json"
            state = json.loads(state_path.read_text(encoding='utf-8')) if state_path.exists() else {}
            upload_into(page, field(page, "详情页图片"), data["details"], state, "details")
            for sku in data["skus"]:
                inputs = page.get_by_placeholder("请输入规格值", exact=True)
                indices = [i for i in range(inputs.count()) if inputs.nth(i).input_value() == sku["name"]]
                if len(indices) != 1:
                    raise RuntimeError("规格图找不到唯一名称对应")
                box = inputs.nth(indices[0]).locator("xpath=ancestor::div[starts-with(@id,'anchor-cell-variantValue')][1]")
                upload_into(page, box, [sku["image"]], state, "sku:" + sku["record_id"])
                preview = box.locator(".upload-image img").first
                preview.scroll_into_view_if_needed()
                page.wait_for_function("image=>image.complete&&image.naturalWidth>100",
                                       arg=preview.element_handle(), timeout=15000)
            page.locator(".goods-variants").screenshot(path=str(ROOT / "specs-filled.png"))
            page.locator("tbody").last.screenshot(path=str(ROOT / "prices-delivery-filled.png"))
            for sku in data["skus"]:
                row = page.locator("tbody tr").filter(has_text=sku["name"])
                expect(row.locator(".upload-image img")).to_have_count(1)
            required_hints = page.get_by_text(re.compile(r"^\d+ 项必填$"))
            if not pending:
                expect(required_hints).to_have_count(0, timeout=15000)
            report = {"submitted": False, "fill_elapsed_seconds": round(time.monotonic() - started, 2),
                      "title": title.input_value(), "sku_count": len(data["skus"]), "pending": pending,
                      "details_preview_count": field(page, "详情页图片").locator(".upload-image img").count(),
                      "page_range": field(page, "页数范围").last.inner_text(),
                      "required_hint_count": required_hints.count(),
                      "ready_for_review": not pending and required_hints.count() == 0}
            (ROOT / "result.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
            log("stopped_before_submit", **report)
        except Exception:
            page.screenshot(path=str(ROOT / "failure.png"), full_page=True)
            raise


if __name__ == "__main__":
    main()
