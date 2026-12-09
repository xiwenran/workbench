#!/usr/bin/env python3
"""
IP 视频渲染前自动质检闸门（lint_events.py）
强制拦截 5 类老毛病：
  1. 相邻两镜撞版式骨架（layout 连续重复）
  2. 全片缺非卡片视觉呼吸镜（纯卡片占比超限或无视觉呼吸镜）
  3. 单镜时长超过 10 秒的死镜（杜绝单页干停）
  4. 底部字幕与当前镜头画面文案重合度 >= 60% 却未设 hide_sub: true（支持 --fix 自动修）
  5. SFX 名称、响度档位（t1/t2/t3）或时间戳越界
用法：
  python3 lint_events.py --events events.json [--fix] [--max-shot-sec 10.0]
"""
import argparse
import json
import re
import sys
from pathlib import Path

VALID_LAYOUTS = {
    # 基础结构与动效（8 套）
    "split-50-50",              # 满屏 50/50 黑白撞色分割
    "frameless-typo",           # 无框满幅大字排印
    "big-number-hero",          # 超大数字指标冲击
    "tilt-3d-window",           # 3D 倾斜透视仿真软件窗口
    "fullbleed-visual",         # 左图右文插画镜
    "timeline-rail",            # 横向流光轨道
    "exploded-layers",          # 中心多层爆炸拆解
    "bento-asymmetric",         # 苹果经典不对称便当盒
    # 图文 / 官网素材 / 视频承载（8 套）
    "device-mockup-video",      # 苹果极简设备框嵌官网视频/产品图
    "fullbleed-cinema-overlay", # 满幅生成图/官网大图＋暗角排印
    "gallery-stagger-3",        # 3 张官网/生成素材错位画廊
    "pip-explain",              # 官网演示视频主画面＋侧边拆解浮窗
    "split-photo-quote",        # 半屏满边大图＋半屏极简金句
    "before-after-media",       # 双图/双界面中轴滑动对比
    "zoom-callout",             # 官网全景图＋局部高清放大镜弹出
    "floating-badges-hero",     # 中心 3D 产品/生成主体＋四周悬浮短标签
}
CARD_HEAVY_LAYOUTS = {"bento-asymmetric"}
BREATH_LAYOUTS = {
    "split-50-50", "frameless-typo", "big-number-hero", "fullbleed-visual", "tilt-3d-window",
    "device-mockup-video", "fullbleed-cinema-overlay", "gallery-stagger-3", "pip-explain",
    "split-photo-quote", "before-after-media", "zoom-callout", "floating-badges-hero",
}
VALID_SFX = {
    "key_tap", "data_tick", "ui_pop", "switch_toggle", "slider_glide",
    "shimmer_sweep", "toast_ding", "sub_impact", "whoosh_deep", "whoosh_crisp",
}
VALID_TIERS = {"t1", "t2", "t3"}
VALID_ASPECTS = {"3:4", "16:9"}
MAX_SHOT_DURATION = 10.0


def norm(text: str) -> str:
    return re.sub(r"[\s\W_]+", "", text or "", flags=re.UNICODE).lower()


def char_overlap_ratio(sub: str, screen_texts: list[str]) -> float:
    ns = norm(sub)
    if not ns:
        return 0.0
    best = 0.0
    for st in screen_texts:
        nt = norm(st)
        if not nt:
            continue
        if ns in nt:
            return 1.0
        common = sum(1 for ch in ns if ch in nt)
        best = max(best, common / len(ns))
    return best


def main():
    ap = argparse.ArgumentParser(description="IP 视频 events.json 渲染前自动质检")
    ap.add_argument("--events", required=True, help="events.json 路径")
    ap.add_argument("--fix", action="store_true", help="自动将重合度 >= 60%% 的字幕标记 hide_sub: true")
    ap.add_argument("--max-shot-sec", type=float, default=MAX_SHOT_DURATION, help="单镜最大允许时长（秒，默认 10.0，只拦 >10s 死镜）")
    args = ap.parse_args()

    path = Path(args.events)
    data = json.loads(path.read_text(encoding="utf-8"))
    errors: list[str] = []
    fixed = 0

    duration = float(data.get("duration", 0))
    if duration <= 0:
        errors.append("缺少有效的顶层 duration（秒）")

    aspect = data.get("aspect")
    if aspect is not None and aspect not in VALID_ASPECTS:
        errors.append(f"顶层 aspect='{aspect}' 非法（仅允许 3:4 或 16:9）")

    # 1. 检查镜头版式轮换、锚点承接与非卡片呼吸镜比例
    shots = data.get("shots", [])
    if not shots:
        errors.append("缺少 shots 列表（每镜必须声明 id / start / end / layout / screen_texts）")
    else:
        seen_shot_ids: set[str] = set()
        prev_layout = None
        card_heavy = 0
        breath_cnt = 0
        for idx, sh in enumerate(shots):
            shot_id = sh.get("id", idx)
            carry_from = sh.get("carry_from")
            if carry_from:
                if str(carry_from) not in seen_shot_ids:
                    errors.append(f"镜 {shot_id} 的 carry_from='{carry_from}' 找不到前置镜头 ID")
                if not sh.get("carry_anchor"):
                    errors.append(f"镜 {shot_id} 声明了 carry_from='{carry_from}' 但缺少 carry_anchor 锚点名称")
            seen_shot_ids.add(str(shot_id))
            ly = sh.get("layout")
            if ly not in VALID_LAYOUTS:
                errors.append(f"镜 {shot_id} 的 layout='{ly}' 不在标准母版内：{sorted(VALID_LAYOUTS)}")
            if prev_layout and ly == prev_layout and not carry_from:
                errors.append(f"镜 {shot_id} 与上一镜连续重复同一版式 layout='{ly}'，必须轮换骨架（若为连续一镜到底推演，请声明 carry_from 与 carry_anchor）")
            prev_layout = ly
            sh_start = float(sh.get("start", 0))
            sh_end = float(sh.get("end", 0))
            sh_dur = sh_end - sh_start
            if sh_dur <= 0:
                errors.append(f"镜 {shot_id} 的起止时间非法（start={sh_start}, end={sh_end}）")
            elif sh_dur > args.max_shot_sec + 1e-6:
                errors.append(
                    f"镜 {shot_id} 单镜时长 {sh_dur:.2f}s 超过 {args.max_shot_sec:g}s 上限，请拆分为多镜或切换子视图，杜绝单页干停"
                )
            if ly in CARD_HEAVY_LAYOUTS:
                card_heavy += 1
            if ly in BREATH_LAYOUTS:
                breath_cnt += 1

        if len(shots) >= 4 and (card_heavy / len(shots)) > 0.35:
            errors.append(f"卡片/便当盒类版式占比过高（{card_heavy}/{len(shots)} > 35%）")
        if len(shots) >= 4 and breath_cnt < 2:
            errors.append(f"非卡片视觉呼吸镜不足（当前 {breath_cnt} 镜，要求至少 2 镜）")

    # 2. 检查字幕与画面文字重合度
    for idx, ln in enumerate(data.get("lines", [])):
        if ln.get("hide_sub"):
            continue
        mid = (float(ln["start"]) + float(ln["end"])) / 2.0
        matched_shot = next((s for s in shots if float(s["start"]) <= mid <= float(s["end"])), None)
        if not matched_shot:
            continue
        ratio = char_overlap_ratio(ln.get("sub", ""), matched_shot.get("screen_texts", []))
        if ratio >= 0.60:
            if args.fix:
                ln["hide_sub"] = True
                fixed += 1
            else:
                errors.append(
                    f"字幕 #{idx+1}「{ln.get('sub')}」与镜 {matched_shot.get('id')} 画面文案重合度 {ratio:.0%} >= 60%，应设 hide_sub: true 或改写卡片为短词"
                )

    # 3. 检查 SFX 与时间合法性
    for idx, ev in enumerate(data.get("events", [])):
        t = float(ev.get("t", -1))
        if t < 0 or (duration > 0 and t > duration + 0.1):
            errors.append(f"事件 #{idx+1} 时间戳 t={t} 越界（总时长 {duration}s）")
        sfx = ev.get("sfx")
        if sfx and sfx not in VALID_SFX:
            errors.append(f"事件 #{idx+1} 的 sfx='{sfx}' 非法")
        tier = ev.get("tier", "t1")
        if tier not in VALID_TIERS:
            errors.append(f"事件 #{idx+1} 的 tier='{tier}' 非法（仅允许 t1/t2/t3）")

    if fixed > 0:
        path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"AUTO-FIXED: 已自动隐藏 {fixed} 条与画面高度重合的字幕")

    if errors:
        print("LINT FAILED:")
        for e in errors:
            print(f"  - {e}")
        sys.exit(1)

    print(f"LINT PASSED: {len(shots)} shots, {len(data.get('lines', []))} lines, {len(data.get('events', []))} events")


if __name__ == "__main__":
    main()
