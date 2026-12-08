#!/usr/bin/env python3
"""
高定动效剧本 0 Token 自动质检脚本（lint_flow.py）
强制拦截 6 类最常见视觉与节奏毛病：
  1. 相邻两拍重复使用同一种切页转场（消灭雷同糊脸切页）
  2. zoom-through 高潮穿镜超过 1 次，或其余切页全片超过 2 次（防套路化）
  3. 镜头时长机械均分（缺少快慢反差）或单镜超过 10 秒死镜
  4. 皮肤未锁在 apple-light / apple-dark（防误跑出纸张感）
  5. 有字幕模式下，底部字幕与画面文案重合度 >= 60% 却未设 hide_sub: true（支持 --fix；无旁白/空字幕模式自动豁免）
  6. 时间轴起止非法或存在缺失拍型
  7. 圆角小标签/小胶囊跨镜重复泛滥（全片最多允许 1 镜带胶囊标签，且对比卡不堆重复总结标签）

用法：
  python3 lint_flow.py --plan plan.json [--fix]
"""
import argparse
import json
import math
import re
import sys
from collections import Counter
from pathlib import Path
from urllib.parse import unquote

VALID_SKINS = {"apple-light", "apple-dark"}
VALID_ASPECTS = {"3:4", "16:9"}
VALID_TRANSITIONS = {
    "ribbon-slide",
    "iris-open",
    "mask-wipe",
    "morph-carry",
    "camera-pan",
    "zoom-through",
}


def norm(text: str) -> str:
    return re.sub(r"[\s\W_]+", "", text or "", flags=re.UNICODE).lower()


def overlap_ratio(sub: str, texts: list[str]) -> float:
    ns = norm(sub)
    if not ns:
        return 0.0
    best = 0.0
    for item in texts:
        nt = norm(item)
        if not nt:
            continue
        if ns in nt:
            return 1.0
        common = sum(1 for ch in ns if ch in nt)
        best = max(best, common / len(ns))
    return best


def collect_beat_texts(beat: dict) -> list[str]:
    fields = ["title", "prefix", "beforeWord", "afterWord", "subline", "desc", "resultLeft"]
    out = [str(beat[f]) for f in fields if beat.get(f)]
    for side in ("left", "right"):
        block = beat.get(side)
        if isinstance(block, dict):
            for k in ("title", "desc"):
                if block.get(k):
                    out.append(str(block[k]))
    for step in beat.get("steps") or []:
        if step.get("title"):
            out.append(str(step["title"]))
    for m in beat.get("metrics") or []:
        if m.get("label"):
            out.append(str(m["label"]))
    return out


def collect_media_refs(beat: dict) -> list[str]:
    refs: list[str] = []
    for k in ("media", "src", "image", "img", "poster"):
        v = beat.get(k)
        if isinstance(v, str) and v.strip():
            refs.append(v.strip())
        elif isinstance(v, list):
            for item in v:
                if isinstance(item, str) and item.strip():
                    refs.append(item.strip())
                elif isinstance(item, dict):
                    for sk in ("src", "media", "image", "img"):
                        sv = item.get(sk)
                        if isinstance(sv, str) and sv.strip():
                            refs.append(sv.strip())
        elif isinstance(v, dict):
            for sk in ("src", "media", "image", "img"):
                sv = v.get(sk)
                if isinstance(sv, str) and sv.strip():
                    refs.append(sv.strip())
    html = beat.get("html")
    if isinstance(html, str) and html:
        for m in re.finditer(r'<img[^>]+src=["\']([^"\']+)["\']', html, flags=re.IGNORECASE):
            refs.append(m.group(1).strip())
    return refs


def main() -> int:
    ap = argparse.ArgumentParser(description="高定动效剧本 JSON 渲染前 0 Token 自动预检")
    ap.add_argument("--plan", required=True, help="剧本 JSON 路径")
    ap.add_argument("--fix", action="store_true", help="自动为高重合度字幕补上 hide_sub: true")
    ap.add_argument("--max-shot-sec", type=float, default=10.0, help="单拍最大允许时长（秒）")
    ap.add_argument("--min-media", type=int, default=3, help="正式全片去重后的最少独立本地图片素材数（默认 3）")
    ap.add_argument("--is-sample", action="store_true", help="短样模式（豁免全片独立素材数下限检查）")
    ap.add_argument("--allow-text-heavy", action="store_true", help="纯观点/数据片显式放行，豁免独立本地图片数下限")
    args = ap.parse_args()

    plan_path = Path(args.plan)
    data = json.loads(plan_path.read_text(encoding="utf-8"))
    errors: list[str] = []
    warnings: list[str] = []
    fixed = 0

    skin = data.get("skin", "apple-light")
    if skin not in VALID_SKINS:
        errors.append(f"皮肤 '{skin}' 不在极净苹果允许清单 {sorted(VALID_SKINS)} 内")

    aspect = data.get("aspect", "3:4")
    if aspect not in VALID_ASPECTS:
        errors.append(f"画幅 '{aspect}' 无效，仅支持 {sorted(VALID_ASPECTS)}")

    beats = data.get("beats") or []
    if len(beats) < 2:
        errors.append("beats 至少需要 2 拍才能校验切页与节奏")
    else:
        durations: list[float] = []
        tr_counter: Counter[str] = Counter()
        prev_end = None
        prev_tr = None

        for idx, b in enumerate(beats):
            bid = b.get("id") or f"beat-{idx+1}"
            s = float(b.get("start", -1))
            e = float(b.get("end", -1))
            if s < 0 or e <= s:
                errors.append(f"[{bid}] 起止时间无效（start={s}, end={e}）")
                continue
            if prev_end is not None and abs(s - prev_end) > 0.05:
                warnings.append(f"[{bid}] 与上一拍时间未无缝衔接（gap={s - prev_end:+.2f}s）")
            prev_end = e
            dur = e - s
            durations.append(dur)
            if dur > args.max_shot_sec:
                errors.append(f"[{bid}] 单拍时长 {dur:.2f}s 超过上限 {args.max_shot_sec}s")

            if idx > 0:
                tr = b.get("transition") or b.get("carry")
                if tr not in VALID_TRANSITIONS:
                    errors.append(f"[{bid}] 缺少有效自然切页 transition（允许：{sorted(VALID_TRANSITIONS)}）")
                else:
                    if prev_tr is not None and tr == prev_tr:
                        errors.append(f"[{bid}] 与上一拍连续重复使用了同一种切页 '{tr}'，必须轮换物理切入方式")
                    tr_counter[tr] += 1
                    prev_tr = tr

        if len(durations) >= 3:
            ratio = max(durations) / max(0.01, min(durations))
            if ratio < 1.45:
                errors.append(
                    f"镜头时长过于均匀（最长 {max(durations):.2f}s / 最短 {min(durations):.2f}s = {ratio:.2f}x < 1.45x），易像 PPT 节拍器"
                )

        if tr_counter.get("zoom-through", 0) > 1:
            errors.append(f"高潮穿镜 'zoom-through' 使用了 {tr_counter['zoom-through']} 次（全片限用 1 次，防滥用）")
        total_transitions = max(0, len(beats) - 1)
        max_per_tr = max(2, math.ceil(total_transitions / 4))
        for tr_name, cnt in tr_counter.items():
            if tr_name != "zoom-through" and cnt > max_per_tr:
                errors.append(f"切页 '{tr_name}' 使用了 {cnt} 次（超过当前片长防套路红线 {max_per_tr} 次）")

        # 7. 反小胶囊/小标签重复泛滥检查
        badge_beats: list[str] = []
        for idx, b in enumerate(beats):
            bid = b.get("id") or f"beat-{idx+1}"
            has_pills = bool(b.get("pills"))
            has_cmp_tag = any(
                isinstance(b.get(side), dict) and b[side].get("tag")
                for side in ("left", "right")
            )
            if has_cmp_tag:
                errors.append(f"[{bid}] 对比卡内不应堆叠重复总结小胶囊 tag，标题与正文已说透请直接留白")
            if has_pills or has_cmp_tag:
                badge_beats.append(bid)
        if len(badge_beats) > 1:
            errors.append(f"全片有 {len(badge_beats)} 镜重复出现圆角小胶囊标签（{', '.join(badge_beats)}），最多只允许 1 镜克制使用")

        # 8. 去重独立本地图片素材校验（防止纯文字硬撑与同图刷占比）
        unique_local_media: set[str] = set()
        for idx, b in enumerate(beats):
            bid = b.get("id") or f"beat-{idx+1}"
            for raw_ref in collect_media_refs(b):
                if raw_ref.startswith("data:image/"):
                    errors.append(f"[{bid}] 禁止图片 Base64 内联，请改为本地文件路径")
                    continue
                if raw_ref.startswith(("http://", "https://")):
                    continue
                clean_ref = unquote(raw_ref[7:]) if raw_ref.startswith("file://") else raw_ref
                p = Path(clean_ref)
                if not p.is_absolute():
                    p = (plan_path.parent / p).resolve()
                if not p.exists():
                    errors.append(f"[{bid}] 引用的本地素材不存在：{p}")
                else:
                    unique_local_media.add(str(p))

        total_dur = float(data.get("duration") or (beats[-1].get("end", 0) if beats else 0))
        if not args.is_sample and not args.allow_text_heavy and total_dur >= 30.0:
            if len(unique_local_media) < args.min_media:
                errors.append(
                    f"全片仅引用了 {len(unique_local_media)} 张去重后的真实本地图片素材（低于要求 {args.min_media} 张），"
                    "请先从官网/文档/真机补齐高清素材后再渲染；若确为纯观点/纯数据拆解片，请显式加 --allow-text-heavy 放行"
                )

    # 字幕查重（无旁白/空字幕模式自动跳过）
    subtitles = data.get("subtitles") or []
    for si, sub in enumerate(subtitles):
        if sub.get("hide_sub"):
            continue
        mid = (float(sub.get("start", 0)) + float(sub.get("end", 0))) / 2.0
        owner = next((b for b in beats if float(b["start"]) <= mid <= float(b["end"])), None)
        if not owner:
            continue
        ratio = overlap_ratio(sub.get("text", ""), collect_beat_texts(owner))
        if ratio >= 0.60:
            if args.fix:
                sub["hide_sub"] = True
                fixed += 1
            else:
                errors.append(
                    f"字幕 #{si+1} '{sub.get('text')}' 与画面 [{owner.get('id')}] 重合度 {ratio:.0%} >= 60%，应设 hide_sub: true（可加 --fix 自动修）"
                )

    if fixed > 0:
        plan_path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"已自动为 {fixed} 条高重合字幕补充 hide_sub: true")

    for w in warnings:
        print(f"⚠ {w}")

    if errors:
        print(f"❌ 质检未通过（{len(errors)} 项问题）：", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    mode_str = f"有字幕({len(subtitles)}条)" if subtitles else "无旁白纯视觉"
    print(f"✅ 高定动效剧本预检通过：{len(beats)} 拍，{data.get('duration', 0)}s，{aspect}，{mode_str}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
