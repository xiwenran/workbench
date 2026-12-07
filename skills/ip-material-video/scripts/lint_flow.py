#!/usr/bin/env python3
"""
一镜到底剧本 0 Token 自动质检脚本（lint_flow.py）
拦截 5 类最常见的「假一镜到底 / PPT 感」问题：
  1. 镜头时长机械均分（缺少快慢节奏反差）或单镜超过 10 秒死镜
  2. 连续拍之间未声明有效承接原语（morphRect / zoomThrough / irisReveal / gatherSeal）
  3. 同一种招牌承接转场在全片中超过 2 次（防止套路化）
  4. 底部字幕与当前拍主画面文字重合度 >= 60% 却未设 hide_sub: true（支持 --fix）
  5. 皮肤未锁在 apple-dark / apple-light（防误跑出纸张感）

用法：
  python3 lint_flow.py --plan plan.json [--fix]
"""
import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path

VALID_SKINS = {"apple-dark", "apple-light"}
VALID_ASPECTS = {"3:4", "16:9"}
VALID_CARRIES = {"morphRect", "zoomThrough", "irisReveal", "gatherSeal"}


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
    for step in beat.get("steps") or []:
        if step.get("title"):
            out.append(str(step["title"]))
    for m in beat.get("metrics") or []:
        if m.get("label"):
            out.append(str(m["label"]))
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="一镜到底剧本 JSON 渲染前 0 Token 自动预检")
    ap.add_argument("--plan", required=True, help="剧本 JSON 路径")
    ap.add_argument("--fix", action="store_true", help="自动为高重合度字幕补上 hide_sub: true")
    ap.add_argument("--max-shot-sec", type=float, default=10.0, help="单拍最大允许时长（秒）")
    args = ap.parse_args()

    plan_path = Path(args.plan)
    data = json.loads(plan_path.read_text(encoding="utf-8"))
    errors: list[str] = []
    warnings: list[str] = []
    fixed = 0

    skin = data.get("skin", "apple-dark")
    if skin not in VALID_SKINS:
        errors.append(f"皮肤 '{skin}' 不在苹果科技允许清单 {sorted(VALID_SKINS)} 内")

    aspect = data.get("aspect", "3:4")
    if aspect not in VALID_ASPECTS:
        errors.append(f"画幅 '{aspect}' 无效，仅支持 {sorted(VALID_ASPECTS)}")

    beats = data.get("beats") or []
    if len(beats) < 2:
        errors.append("beats 至少需要 2 拍才能构成连续承接")
    else:
        durations: list[float] = []
        carry_counter: Counter[str] = Counter()
        prev_end = None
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
                carry = b.get("carry")
                if carry not in VALID_CARRIES:
                    errors.append(f"[{bid}] 缺少有效承接原语 carry（允许：{sorted(VALID_CARRIES)}）")
                else:
                    carry_counter[carry] += 1

        if len(durations) >= 3:
            ratio = max(durations) / max(0.01, min(durations))
            if ratio < 1.45:
                errors.append(
                    f"镜头时长过于均匀（最长 {max(durations):.2f}s / 最短 {min(durations):.2f}s = {ratio:.2f}x < 1.45x），易像 PPT 节拍器"
                )

        for carry, cnt in carry_counter.items():
            if cnt > 2:
                errors.append(f"承接原语 '{carry}' 使用了 {cnt} 次（超过防套路红线 2 次）")

    # 字幕重合检查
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

    print(f"✅ 一镜到底剧本预检通过：{len(beats)} 拍，时长 {data.get('duration', 0)}s，画幅 {aspect}，皮肤 {skin}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
