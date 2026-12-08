"""第二阶段：小红书千帆店铺分类装修（商品分组）受控执行引擎。"""
from datetime import datetime
from pathlib import Path
import re
import time

from bit_session import (
    assert_page_session,
    ensure_readonly_session,
    wait_for_human_verification,
)
from category_plan import validate_category_plan
from ops_control import atomic_json

CATEGORY_DECORATION_URL = 'https://ark.xiaohongshu.com/app-barley/store-decoration?tab=category'


def _wait_loading_done(page, timeout_ms=12000):
    """等待千帆装修页全局加载遮罩 [data-testid="loading"] 消失。"""
    deadline = time.monotonic() + timeout_ms / 1000.0
    while time.monotonic() < deadline:
        try:
            if page.locator('[data-testid="loading"]:visible').count() == 0:
                return True
        except Exception:
            return True
        page.wait_for_timeout(300)
    return False


def _wait_category_page_ready(page, timeout_ms=15000):
    """等待店铺分类装修 SPA 完成渲染（出现「编辑」「添加分类」「退出编辑」或「分类列表」）。"""
    deadline = time.monotonic() + timeout_ms / 1000.0
    while time.monotonic() < deadline:
        ready = page.evaluate(
            '''() => {
                const txt = (document.body && document.body.innerText) || '';
                const hasAction = Array.from(document.querySelectorAll('button, [role="button"]'))
                    .some(b => b.getClientRects().length && /^(编辑|添加分类|手动添加分类|退出编辑)$/.test((b.innerText || '').trim()));
                return hasAction || txt.includes('分类列表');
            }'''
        )
        if ready:
            page.wait_for_timeout(800)
            return True
        page.wait_for_timeout(400)
    return False


def _enter_category_edit_mode(page, pacer, audit):
    """进入商品分类编辑态，兼容首次引导页、查看态和智能分类无结果态。"""
    pacer.wait(audit=audit, stage='enter_category_edit')
    # 确保在「设置商品分类」子卡片下
    tab = page.get_by_text('设置商品分类', exact=True).first
    if tab.count() and tab.is_visible():
        try:
            tab.click(timeout=3000)
            page.wait_for_timeout(800)
        except Exception:
            pass

    page.evaluate('() => window.scrollTo(0, document.body.scrollHeight)')
    page.wait_for_timeout(400)

    # 若已在编辑态（底部可见「退出编辑」与「提交」），直接返回
    if page.get_by_role('button', name='退出编辑').count() and page.get_by_role('button', name='退出编辑').first.is_visible():
        return

    for label in ('编辑', '添加分类'):
        btn = page.get_by_role('button', name=label).first
        if btn.count() and btn.is_visible():
            btn.scroll_into_view_if_needed()
            btn.click(timeout=5000)
            page.wait_for_timeout(1500)
            if page.get_by_role('button', name='退出编辑').count() and page.get_by_role('button', name='退出编辑').first.is_visible():
                return


def _read_existing_categories(page):
    """读取左侧分类列表中已有分类的名称与当前商品数。"""
    return page.evaluate(
        '''() => {
            const out = [];
            const seen = new Set();
            const nodes = document.querySelectorAll('div, span, li, p');
            for (const el of nodes) {
                if (!el.getClientRects().length) continue;
                const txt = (el.innerText || '').trim();
                const m = txt.match(/^([^\\n·]{1,8})\\s*[·•]\\s*(\\d+)$/);
                if (m && el.children.length <= 2) {
                    const name = m[1].trim();
                    if (!seen.has(name)) {
                        seen.add(name);
                        out.push({ name, count: parseInt(m[2], 10) });
                    }
                }
            }
            return out;
        }'''
    )


def _open_new_category_modal(page):
    """打开「自定义分类名称」新建弹窗（兼容空列表和已有分类列表的「+」图标）。"""
    # 1. 空列表或智能分类无结果态的显式按钮
    for label in ('手动添加分类', '添加分类'):
        btn = page.get_by_role('button', name=label).first
        if btn.count() and btn.is_visible():
            btn.scroll_into_view_if_needed()
            btn.click(timeout=5000)
            page.wait_for_timeout(900)
            if page.locator('.d-modal').filter(has_text='自定义分类名称').count():
                return True

    # 2. 已有分类时，点击「分类列表」标题行右侧的「+」图标
    clicked_plus = page.evaluate(
        '''() => {
            const headers = Array.from(document.querySelectorAll('*'))
                .filter(el => (el.innerText || '').trim() === '分类列表' && el.getClientRects().length);
            for (const h of headers) {
                let row = h.parentElement;
                for (let i = 0; i < 3 && row; i++) {
                    const icons = Array.from(row.querySelectorAll('svg, button, [class*="icon"], [class*="clickable"]'))
                        .filter(ic => ic.getClientRects().length);
                    if (icons.length >= 1) {
                        // 第一个图标通常是「+」，第二个是「⋮」
                        icons[0].click();
                        return true;
                    }
                    row = row.parentElement;
                }
            }
            return false;
        }'''
    )
    if clicked_plus:
        page.wait_for_timeout(900)
        if page.locator('.d-modal').filter(has_text='自定义分类名称').count():
            return True
    raise RuntimeError('未能打开「自定义分类名称」新建弹窗，已停止并保留现场页面')


def _ensure_category_exists(page, name, pacer, audit):
    """确保指定名称的一级分类存在，等待列表刷新完成后再选中该分类。"""
    _wait_loading_done(page)
    existing = _read_existing_categories(page)
    if not any(item['name'] == name for item in existing):
        pacer.wait(audit=audit, stage='create_category')
        _open_new_category_modal(page)
        modal = page.locator('.d-modal').filter(has_text='自定义分类名称').first
        modal.wait_for(state='visible', timeout=6000)
        inp = modal.locator('input').first
        inp.fill(name)
        page.wait_for_timeout(200)
        modal.get_by_role('button', name='确定').first.click(timeout=5000)
        modal.wait_for(state='hidden', timeout=12000)
        page.wait_for_timeout(500)
        _wait_loading_done(page)
        audit.record('category_created', stage='category_decorate', status='created')

    # 等待中间分类列表异步刷新完毕、目标分类可见后再点击
    deadline = time.monotonic() + 12.0
    row = None
    while time.monotonic() < deadline:
        _wait_loading_done(page)
        cand = page.locator(f'text=/^{re.escape(name)}\\s*[·•]\\s*\\d+$/').first
        if cand.count() and cand.is_visible():
            row = cand
            break
        page.wait_for_timeout(400)
    if row is None:
        cand = page.get_by_text(name, exact=True).first
        if cand.count() and cand.is_visible():
            row = cand
    if row is None:
        raise RuntimeError(f'创建后在 12 秒内未在左侧分类列表中找到「{name}」')
    row.scroll_into_view_if_needed()
    row.click(timeout=8000)
    page.wait_for_timeout(600)
    _wait_loading_done(page)


def _wait_drawer_search_ready(drawer, page, timeout_s=10.0):
    """等待选商品抽屉脱离「加载中」状态，并返回查询到的总条数。"""
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        state = drawer.evaluate(
            '''el => {
                const txt = (el.innerText || '');
                const loading = txt.includes('加载中');
                const m = txt.match(/共\\s*(\\d+)\\s*条/);
                const total = m ? parseInt(m[1], 10) : null;
                const cbCount = el.querySelectorAll('input[type="checkbox"]').length;
                return { loading, total, cbCount };
            }'''
        )
        if not state['loading'] and state['total'] is not None and (state['total'] == 0 or state['cbCount'] >= 3):
            page.wait_for_timeout(300)
            return state
        page.wait_for_timeout(350)
    raise TimeoutError('选商品抽屉搜索结果加载超时')


def _select_products_for_category(page, category_name, products, pacer, audit):
    """在当前选中的分类下通过「添加商品」抽屉按商品 ID 批量检索并勾选确认。"""
    if not products:
        return {'requested': 0, 'selected_in_drawer': 0, 'observed_category_count': 0}

    product_ids = [p.get('product_id') or p.get('match') or '' for p in products]
    product_ids = [pid.strip() for pid in product_ids if pid and pid.strip()]
    if not product_ids:
        raise ValueError(f'分类「{category_name}」缺少有效商品 ID 或匹配词')

    # 若该分类已有与目标一致的商品数，避免重复添加
    existing_before = {item['name']: item['count'] for item in _read_existing_categories(page)}
    if existing_before.get(category_name, 0) >= len(product_ids):
        return {
            'requested': len(product_ids),
            'selected_in_drawer': existing_before[category_name],
            'observed_category_count': existing_before[category_name],
            'skipped_already_populated': True,
        }

    pacer.wait(audit=audit, stage='add_products_to_category')
    add_btn = page.locator('button:has-text("添加商品"):visible, [role="button"]:has-text("添加商品"):visible').first
    if not add_btn.count():
        raise RuntimeError(f'在分类「{category_name}」下未找到「添加商品」按钮')
    add_btn.scroll_into_view_if_needed()
    add_btn.click(timeout=5000)

    drawer = page.locator('.app-barley-classification-choose-item-drawer, .d-drawer:visible').first
    drawer.wait_for(state='visible', timeout=8000)
    page.wait_for_timeout(1000)

    search_input = drawer.locator('input[placeholder*="搜索商品名称"], input[type="text"]').first
    if not search_input.count():
        raise RuntimeError('选商品抽屉内未找到商品搜索框')

    # 按批搜索（单批最多 10 个 ID，确保 1 页放得下，不需翻页）
    for offset in range(0, len(product_ids), 10):
        batch = product_ids[offset:offset + 10]
        query_str = ','.join(batch)
        search_input.click(timeout=3000)
        page.keyboard.press('Meta+a')
        page.keyboard.press('Control+a')
        page.keyboard.press('Backspace')
        search_input.fill(query_str)
        page.keyboard.press('Enter')
        # 稍等请求发起进入加载态，再等待「加载中」消失且结果行出现
        page.wait_for_timeout(600)
        state = _wait_drawer_search_ready(drawer, page, timeout_s=12.0)
        if state['total'] == 0:
            raise RuntimeError(f'分类「{category_name}」按商品 ID 未搜到商品：{query_str}')

        # 精准定位千帆表格行复选框 .d-checkbox.d-table-row-selection（避免误点筛选框或表头全选）
        row_boxes = drawer.locator('.d-checkbox.d-table-row-selection')
        box_count = row_boxes.count()
        if box_count > 0:
            for idx in range(box_count):
                box = row_boxes.nth(idx)
                try:
                    is_unchecked = box.locator('.d-checkbox-simulator.unchecked').count() > 0
                    if is_unchecked:
                        box.click(timeout=3000)
                        page.wait_for_timeout(120)
                except Exception:
                    continue
        else:
            # 兜底：跳过 0=仅看未分类、1=表头全选，点击外层 .d-checkbox
            boxes = drawer.locator('.d-checkbox')
            for idx in range(2, boxes.count()):
                box = boxes.nth(idx)
                try:
                    if box.locator('.d-checkbox-simulator.unchecked').count() > 0:
                        box.click(timeout=3000)
                        page.wait_for_timeout(120)
                except Exception:
                    continue
        page.wait_for_timeout(400)

    # 读取右侧「已选择（N/200）」强校验确实勾上了商品
    selected_text = drawer.evaluate('el => (el.innerText || "")')
    m = re.search(r'已选择\s*[（(]\s*(\d+)\s*/\s*\d+\s*[）)]', selected_text)
    observed_selected = int(m.group(1)) if m else 0
    if observed_selected < len(product_ids):
        raise RuntimeError(
            f'分类「{category_name}」预期勾选 {len(product_ids)} 个商品，实际抽屉已选 {observed_selected} 个，已停止并保留现场'
        )

    confirm_btn = drawer.get_by_role('button', name='确认').first
    if not confirm_btn.count() or not confirm_btn.is_enabled():
        raise RuntimeError(f'分类「{category_name}」选商品抽屉的「确认」按钮不可用（已选 {observed_selected}）')
    confirm_btn.click(timeout=5000)
    drawer.wait_for(state='hidden', timeout=10000)
    page.wait_for_timeout(500)
    _wait_loading_done(page)

    # 等待左侧分类列表数字更新并回读核验
    observed_count = 0
    count_deadline = time.monotonic() + 8.0
    while time.monotonic() < count_deadline:
        latest = {item['name']: item['count'] for item in _read_existing_categories(page)}
        observed_count = latest.get(category_name, 0)
        if observed_count >= len(product_ids):
            break
        page.wait_for_timeout(400)

    return {
        'requested': len(product_ids),
        'selected_in_drawer': observed_selected,
        'observed_category_count': observed_count,
    }


def apply_category_plan_on_page(
    page,
    config,
    run_dir,
    *,
    plan_path,
    submit=False,
    pacer,
    audit,
    target_url=CATEGORY_DECORATION_URL,
    verify_timeout_seconds=300,
    notify=None,
):
    """在千帆店铺分类装修页按本地规则表创建分类并挂载商品；默认 draft 模式停在提交前截图核对。"""
    plan = validate_category_plan(plan_path)
    run_dir = Path(run_dir)
    run_dir.mkdir(parents=True, exist_ok=True)

    pacer.wait(audit=audit, stage='open_category_decoration')
    page.goto(target_url, wait_until='domcontentloaded', timeout=30000)
    page.wait_for_timeout(1500)
    ensure_readonly_session(page, config['shop_name'], audit=audit, stage='open_category_decoration')
    _wait_category_page_ready(page, timeout_ms=18000)
    wait_for_human_verification(
        page,
        timeout_seconds=verify_timeout_seconds,
        audit=audit,
        stage='category_open_verify',
        notify=notify,
    )

    _enter_category_edit_mode(page, pacer, audit)

    category_results = []
    for cat in plan['categories']:
        cat_name = cat['name']
        _ensure_category_exists(page, cat_name, pacer, audit)
        sel = _select_products_for_category(page, cat_name, cat['products'], pacer, audit)
        category_results.append({'name': cat_name, **sel})

    # 回读左侧全部已建分类及数量，并截取提交前全貌预览图
    page.wait_for_timeout(800)
    observed_categories = _read_existing_categories(page)
    preview_shot = run_dir / 'category-draft-preview.png'
    page.screenshot(path=str(preview_shot), full_page=False)

    submitted = False
    if submit:
        pacer.wait(audit=audit, stage='submit_category_decoration')
        submit_btn = page.get_by_role('button', name='提交').first
        if not submit_btn.count() or not submit_btn.is_enabled():
            raise RuntimeError('底部的「提交」按钮不可用，未提交线上改动')
        submit_btn.scroll_into_view_if_needed()
        submit_btn.click(timeout=5000)
        page.wait_for_timeout(1500)
        # 若有二次提交确认弹窗则点击确定（排除安全验证弹窗）
        wait_for_human_verification(
            page,
            timeout_seconds=verify_timeout_seconds,
            audit=audit,
            stage='category_submit_verify',
            notify=notify,
        )
        confirm = page.locator('.d-modal:visible').get_by_role('button', name='确定').first
        if confirm.count() and confirm.is_visible():
            confirm.click(timeout=5000)
            page.wait_for_timeout(2000)
        submitted = True
        page.screenshot(path=str(run_dir / 'category-after-submit.png'), full_page=False)
        audit.record('category_submitted', stage='category_decorate', status='submitted', count=len(observed_categories))

    receipt = {
        'status': 'submitted' if submitted else 'draft_ready_for_review',
        'shop_name': config['shop_name'],
        'window_id': config['window_id'],
        'submitted': submitted,
        'collected_at': datetime.now().isoformat(timespec='seconds'),
        'plan_warnings': plan['warnings'],
        'applied_categories': category_results,
        'observed_categories': observed_categories,
        'preview_screenshot': str(preview_shot),
    }
    atomic_json(run_dir / 'category-decorate-receipt.json', receipt)
    return receipt
