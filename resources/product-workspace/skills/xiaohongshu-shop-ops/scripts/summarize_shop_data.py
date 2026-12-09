#!/usr/bin/env python3
"""小红书千帆导出数据本地预聚合脚本（纯标准库、零外部依赖）。

读取指定数据目录下 orders/ 中的千帆订单 .xlsx 与 datacenter/ 中的千帆数据中心导出件，
生成供工作台「运营数据 → 店铺数据」看板直读的结构化快照 digest/latest.json
以及紧凑 Markdown 摘要卡 digest/latest.md。
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from datetime import datetime, timedelta
import json
from pathlib import Path
import re
import sys
import xml.etree.ElementTree as ET
import zipfile

sys.dont_write_bytecode = True

XLSX_NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def _col_index(cell_ref: str) -> int:
    col_str = "".join(ch for ch in cell_ref if ch.isalpha())
    idx = 0
    for ch in col_str:
        idx = idx * 26 + (ord(ch.upper()) - ord("A") + 1)
    return max(idx - 1, 0)


def read_xlsx_dicts(path: Path) -> list[dict[str, str]]:
    """纯标准库读取首个工作表，返回按表头映射的字典列表。"""
    with zipfile.ZipFile(path) as zf:
        shared: list[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in root.findall("m:si", XLSX_NS):
                shared.append("".join(t.text or "" for t in si.findall(".//m:t", XLSX_NS)))
        sheets = sorted(
            name
            for name in zf.namelist()
            if name.startswith("xl/worksheets/sheet") and name.endswith(".xml")
        )
        if not sheets:
            return []
        root = ET.fromstring(zf.read(sheets[0]))
        rows: list[list[str]] = []
        for row in root.findall(".//m:sheetData/m:row", XLSX_NS):
            vals: list[str] = []
            for cell in row.findall("m:c", XLSX_NS):
                idx = _col_index(cell.attrib.get("r", ""))
                while len(vals) < idx:
                    vals.append("")
                cell_type = cell.attrib.get("t", "")
                v_el = cell.find("m:v", XLSX_NS)
                is_el = cell.find("m:is", XLSX_NS)
                if cell_type == "s" and v_el is not None and v_el.text is not None:
                    val = shared[int(v_el.text)]
                elif cell_type == "inlineStr" and is_el is not None:
                    val = "".join(el.text or "" for el in is_el.findall(".//m:t", XLSX_NS))
                elif v_el is not None and v_el.text is not None:
                    val = v_el.text
                else:
                    val = ""
                if idx == len(vals):
                    vals.append(val.strip())
                else:
                    vals[idx] = val.strip()
            if any(vals):
                rows.append(vals)
        if len(rows) < 2:
            return []
        headers = [h.strip() for h in rows[0]]
        result: list[dict[str, str]] = []
        for raw in rows[1:]:
            padded = raw + [""] * max(0, len(headers) - len(raw))
            result.append({headers[i]: padded[i] for i in range(len(headers)) if headers[i]})
        return result


def _to_float(val: str | float | int | None) -> float:
    if val is None:
        return 0.0
    if isinstance(val, (int, float)):
        return float(val)
    text = str(val).strip().replace(",", "").replace("¥", "").replace("￥", "").replace("%", "")
    if not text:
        return 0.0
    try:
        return float(text)
    except ValueError:
        return 0.0


def _parse_dt(text: str | None) -> datetime | None:
    if not text:
        return None
    raw = str(text).strip()
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return datetime.strptime(raw[:19], fmt)
        except ValueError:
            continue
    return None


def _shop_from_filename(path: Path) -> str:
    parts = path.stem.split("_")
    return parts[0] if parts and parts[0] else "未知店铺"


def _shorten(text: str, limit: int = 38) -> str:
    clean = re.sub(r"\s+", " ", str(text or "")).strip()
    return clean if len(clean) <= limit else clean[: limit - 1] + "…"


def aggregate_orders(orders_dir: Path, big_order_threshold: float = 100.0) -> dict[str, dict]:
    """扫描 orders/ 下全部 .xlsx，跨文件按订单号+SKU 去重汇总。"""
    if not orders_dir.exists():
        return {}
    xlsx_files = sorted(orders_dir.rglob("*.xlsx"), key=lambda p: p.stat().st_mtime)
    shop_items: dict[str, dict[tuple[str, str, str], dict]] = defaultdict(dict)
    shop_sources: dict[str, list[str]] = defaultdict(list)

    for path in xlsx_files:
        if path.name.startswith("~$"):
            continue
        rows = read_xlsx_dicts(path)
        if not rows:
            continue
        fallback_shop = _shop_from_filename(path)
        touched_shops: set[str] = set()
        for idx, row in enumerate(rows):
            order_id = (row.get("订单号") or "").strip()
            if not order_id:
                continue
            shop = (row.get("店铺名称") or fallback_shop).strip() or fallback_shop
            touched_shops.add(shop)
            sku_key = (
                order_id,
                (row.get("规格ID") or row.get("商品ID") or row.get("商品名称") or f"row-{idx}").strip(),
                (row.get("SKU规格") or row.get("SKU名称") or "").strip(),
            )
            shop_items[shop][sku_key] = row
        for shop in touched_shops:
            shop_sources[shop].append(path.name)

    summary_by_shop: dict[str, dict] = {}
    for shop, item_map in sorted(shop_items.items()):
        orders_grouped: dict[str, list[dict]] = defaultdict(list)
        for row in item_map.values():
            orders_grouped[row["订单号"].strip()].append(row)

        all_dates: list[datetime] = []
        valid_order_records: list[dict] = []
        cancelled_orders = 0
        refund_orders = 0
        refund_amount = 0.0
        multi_sku_orders = 0
        sku_stats: dict[str, dict] = defaultdict(lambda: {"orders": set(), "qty": 0, "amount": 0.0})

        for order_id, rows in orders_grouped.items():
            if len(rows) > 1:
                multi_sku_orders += 1
            statuses = {r.get("订单状态", "") for r in rows}
            after_sales = {r.get("售后状态", "") for r in rows}
            cancel_times = [r.get("订单取消时间", "") for r in rows if r.get("订单取消时间")]
            pay_dt = next((_parse_dt(r.get("支付时间")) for r in rows if _parse_dt(r.get("支付时间"))), None)
            create_dt = next((_parse_dt(r.get("订单创建时间")) for r in rows if _parse_dt(r.get("订单创建时间"))), None)
            ref_dt = pay_dt or create_dt
            if ref_dt:
                all_dates.append(ref_dt)

            order_recv = sum(
                _to_float(r.get("商家应收金额(元)（支付金额）") or r.get("用户应付金额(元)"))
                for r in rows
            )
            is_cancelled = any("取消" in s or "关闭" in s for s in statuses) or bool(cancel_times)
            is_refund = any(
                s and s != "无售后" and ("退" in s or "售后成功" in s or "售后完成" in s)
                for s in after_sales
            )

            if is_cancelled:
                cancelled_orders += 1
                continue
            if is_refund:
                refund_orders += 1
                refund_amount += order_recv

            if pay_dt is not None or order_recv > 0:
                valid_order_records.append(
                    {
                        "order_id": order_id,
                        "dt": ref_dt,
                        "amount": round(order_recv, 2),
                        "is_refund": is_refund,
                        "product": (rows[0].get("商品名称") or rows[0].get("SKU名称") or "未知商品").strip(),
                        "spec": (rows[0].get("SKU规格") or "").strip(),
                    }
                )
                if not is_refund:
                    for r in rows:
                        prod = (r.get("商品名称") or r.get("SKU名称") or "未知商品").strip()
                        spec = (r.get("SKU规格") or "").strip()
                        label = f"{_shorten(prod, 24)}｜{_shorten(spec, 20)}" if spec else _shorten(prod, 36)
                        rec = sku_stats[label]
                        rec["orders"].add(order_id)
                        rec["qty"] += max(1, int(_to_float(r.get("SKU件数")) or 1))
                        rec["amount"] += _to_float(
                            r.get("商家应收金额(元)（支付金额）") or r.get("用户应付金额(元)")
                        )

        max_dt = max(all_dates) if all_dates else None
        min_dt = min(all_dates) if all_dates else None
        cutoff_7d = (max_dt - timedelta(days=7)) if max_dt else None

        gross_paid_orders = len(valid_order_records)
        gross_paid_amount = round(sum(r["amount"] for r in valid_order_records), 2)
        net_orders = sum(1 for r in valid_order_records if not r["is_refund"])
        net_amount = round(sum(r["amount"] for r in valid_order_records if not r["is_refund"]), 2)

        recent_7d = [
            r
            for r in valid_order_records
            if not r["is_refund"] and r["dt"] is not None and cutoff_7d is not None and r["dt"] >= cutoff_7d
        ]
        big_orders = [
            {
                "order_id": r["order_id"],
                "date": r["dt"].strftime("%Y-%m-%d") if r["dt"] else "",
                "amount": r["amount"],
                "product": _shorten(r["product"], 28),
            }
            for r in valid_order_records
            if not r["is_refund"] and r["amount"] >= big_order_threshold
        ]
        top_skus = sorted(
            (
                {
                    "label": label,
                    "orders": len(info["orders"]),
                    "qty": info["qty"],
                    "amount": round(info["amount"], 2),
                }
                for label, info in sku_stats.items()
            ),
            key=lambda x: (-x["amount"], -x["orders"]),
        )[:8]

        summary_by_shop[shop] = {
            "source_files": sorted(set(shop_sources[shop])),
            "date_range": [
                min_dt.strftime("%Y-%m-%d") if min_dt else "",
                max_dt.strftime("%Y-%m-%d") if max_dt else "",
            ],
            "total_unique_orders": len(orders_grouped),
            "gross_paid_orders": gross_paid_orders,
            "gross_paid_amount": gross_paid_amount,
            "net_orders": net_orders,
            "net_amount": net_amount,
            "cancelled_orders": cancelled_orders,
            "refund_orders": refund_orders,
            "refund_amount": round(refund_amount, 2),
            "multi_sku_orders": multi_sku_orders,
            "recent_7d_range": [
                cutoff_7d.strftime("%m-%d") if cutoff_7d else "",
                max_dt.strftime("%m-%d") if max_dt else "",
            ],
            "recent_7d_net_orders": len(recent_7d),
            "recent_7d_net_amount": round(sum(r["amount"] for r in recent_7d), 2),
            "big_orders": big_orders,
            "top_skus": top_skus,
        }
    return summary_by_shop


def _to_pct(val: str | float | int | None) -> float:
    """将 0~1 小数比率或带 % 的数值统一转换为百分比数值（保留 2 位小数）。"""
    if val is None:
        return 0.0
    raw = str(val).strip()
    if not raw:
        return 0.0
    has_percent = "%" in raw
    num = _to_float(raw)
    if not has_percent and 0.0 < num <= 1.0:
        num *= 100.0
    return round(num, 2)


def _is_valid_metric_card(label: str, value: str) -> bool:
    if not label or not value:
        return False
    if value in ("占比", "-", "--", "—", "暂无"):
        return False
    return any(ch.isdigit() for ch in value)


def aggregate_datacenter(datacenter_dir: Path) -> dict[str, dict]:
    """读取每家店最新日期目录下的千帆数据中心汇总 JSON、商品卡、搜索总览与搜索词报表。"""
    if not datacenter_dir.exists():
        return {}
    shop_latest_dir: dict[str, tuple[str, Path]] = {}
    for date_dir in sorted(p for p in datacenter_dir.iterdir() if p.is_dir()):
        for shop_dir in sorted(p for p in date_dir.iterdir() if p.is_dir()):
            shop_latest_dir[shop_dir.name] = (date_dir.name, shop_dir)

    result: dict[str, dict] = {}
    for shop, (date_tag, shop_dir) in sorted(shop_latest_dir.items()):
        summary_jsons = sorted(shop_dir.glob("*汇总*.json"), key=lambda p: p.stat().st_mtime)
        cards: list[list[str]] = []
        seen_card_labels: set[str] = set()
        range_preset = ""
        collected_at = ""
        if summary_jsons:
            data = json.loads(summary_jsons[-1].read_text(encoding="utf-8"))
            range_preset = str(data.get("range_preset") or "")
            collected_at = str(data.get("collected_at") or "")
            for mod in (data.get("modules") or {}).values():
                for view in mod.get("views") or []:
                    for card in (view.get("snapshot") or {}).get("cards") or []:
                        lbl = str(card.get("label") or "").strip()
                        val = str(card.get("value") or "").strip()
                        if _is_valid_metric_card(lbl, val) and lbl not in seen_card_labels:
                            seen_card_labels.add(lbl)
                            cards.append([lbl, val])

        # 1. 商品卡报表（*_product_card_*.xlsx）
        product_card: dict | None = None
        card_files = sorted(shop_dir.glob("*product_card*.xlsx"), key=lambda p: p.stat().st_mtime)
        if card_files:
            rows = read_xlsx_dicts(card_files[-1])
            if rows:
                r = rows[0]
                product_card = {
                    "period": (r.get("统计时间") or "").strip(),
                    "exposure_users": int(_to_float(r.get("商品卡曝光人数"))),
                    "click_users": int(_to_float(r.get("商品卡点击人数"))),
                    "ctr": _to_pct(r.get("商品卡曝光-点击率")),
                    "pay_rate": _to_pct(r.get("商品卡点击-支付率")),
                    "pay_amount": round(_to_float(r.get("商品卡支付金额")), 2),
                    "pay_users": int(_to_float(r.get("商品卡支付人数"))),
                    "exposures": int(_to_float(r.get("商品卡曝光次数"))),
                    "clicks": int(_to_float(r.get("商品卡点击次数"))),
                }

        # 2. 搜索总览（*_search_overview_*.xlsx）
        search_overview: dict | None = None
        overview_files = sorted(shop_dir.glob("*search_overview*.xlsx"), key=lambda p: p.stat().st_mtime)
        if overview_files:
            rows = read_xlsx_dicts(overview_files[-1])
            if rows:
                r = rows[0]
                search_overview = {
                    "pay_amount": round(_to_float(r.get("支付金额")), 2),
                    "pay_amount_share": _to_pct(r.get("搜索支付金额占比")),
                    "pay_orders": int(_to_float(r.get("支付订单数"))),
                    "pay_buyers": int(_to_float(r.get("支付买家数"))),
                    "click_users": int(_to_float(r.get("商品点击人数"))),
                    "click_rate": _to_pct(r.get("商品点击率")),
                    "pay_rate": _to_pct(r.get("支付转化率")),
                }

        # 3. 搜索词明细（*_search_words_*.xlsx）
        search_words: list[dict] = []
        word_files = sorted(shop_dir.glob("*search_words*.xlsx"), key=lambda p: p.stat().st_mtime)
        if word_files:
            rows = read_xlsx_dicts(word_files[-1])
            for r in rows:
                word = (r.get("搜索词") or "").strip()
                if not word:
                    continue
                search_words.append(
                    {
                        "word": _shorten(word, 32),
                        "pay_amount": round(_to_float(r.get("支付金额")), 2),
                        "pay_orders": int(_to_float(r.get("支付订单数"))),
                        "pay_buyers": int(_to_float(r.get("支付买家数"))),
                        "exposure_users": int(_to_float(r.get("商卡曝光人数"))),
                        "click_users": int(_to_float(r.get("商品点击人数"))),
                        "click_rate": _to_pct(r.get("商品点击率")),
                        "pay_rate": _to_pct(r.get("支付转化率")),
                    }
                )
            search_words.sort(
                key=lambda x: (-x["pay_amount"], -x["pay_orders"], -x["click_users"], -x["exposure_users"])
            )

        # 4. 兼容保留笔记归因汇总计数
        total_note_rows = 0
        total_note_reads = 0
        total_note_clicks = 0
        total_note_pay_orders = 0
        total_note_pay_amount = 0.0
        traffic_files = sorted(shop_dir.glob("*search_traffic*.xlsx"), key=lambda p: p.stat().st_mtime)
        if traffic_files:
            rows = read_xlsx_dicts(traffic_files[-1])
            total_note_rows = len(rows)
            for r in rows:
                total_note_reads += int(_to_float(r.get("笔记阅读数")))
                total_note_clicks += int(_to_float(r.get("笔记商品点击次数")))
                total_note_pay_orders += int(_to_float(r.get("笔记支付订单数")))
                total_note_pay_amount += round(_to_float(r.get("笔记支付金额")), 2)

        result[shop] = {
            "date_tag": date_tag,
            "collected_at": collected_at,
            "range_preset": range_preset,
            "cards": cards[:8],
            "product_card": product_card,
            "search_overview": search_overview,
            "search_words": search_words[:15],
            "note_rows": total_note_rows,
            "note_reads": total_note_reads,
            "note_clicks": total_note_clicks,
            "note_pay_orders": total_note_pay_orders,
            "note_pay_amount": round(total_note_pay_amount, 2),
        }
    return result


def compute_deltas(current_orders: dict[str, dict], prev_snapshot: dict | None) -> dict[str, dict]:
    if not prev_snapshot or not isinstance(prev_snapshot.get("orders"), dict):
        return {}
    prev_orders = prev_snapshot["orders"]
    deltas: dict[str, dict] = {}
    for shop, cur in current_orders.items():
        old = prev_orders.get(shop)
        if not old:
            continue
        deltas[shop] = {
            "net_orders_delta": cur["net_orders"] - int(old.get("net_orders", 0)),
            "net_amount_delta": round(cur["net_amount"] - float(old.get("net_amount", 0.0)), 2),
            "recent_7d_orders_delta": cur["recent_7d_net_orders"] - int(old.get("recent_7d_net_orders", 0)),
            "recent_7d_amount_delta": round(
                cur["recent_7d_net_amount"] - float(old.get("recent_7d_net_amount", 0.0)), 2
            ),
            "prev_generated_at": prev_snapshot.get("generated_at", ""),
        }
    return deltas


def render_markdown(snapshot: dict) -> str:
    lines: list[str] = []
    gen_at = snapshot["generated_at"]
    shops = sorted(set(snapshot["orders"].keys()) | set(snapshot["datacenter"].keys()))
    total_net_orders = sum(v["net_orders"] for v in snapshot["orders"].values())
    total_net_amount = round(sum(v["net_amount"] for v in snapshot["orders"].values()), 2)
    total_7d_orders = sum(v["recent_7d_net_orders"] for v in snapshot["orders"].values())
    total_7d_amount = round(sum(v["recent_7d_net_amount"] for v in snapshot["orders"].values()), 2)
    total_refund = sum(v["refund_orders"] for v in snapshot["orders"].values())

    lines.append(f"# 千帆店铺数据摘要（{gen_at}）")
    lines.append("")
    lines.append(
        f"> 覆盖店铺：{len(shops)} 家（{'、'.join(shops) if shops else '暂无'}）｜"
        f"净成交 {total_net_orders} 单 / ¥{total_net_amount:.2f}（退款 {total_refund} 单）｜"
        f"近 7 日净成交 {total_7d_orders} 单 / ¥{total_7d_amount:.2f}"
    )
    lines.append("")

    for shop in shops:
        od = snapshot["orders"].get(shop)
        dc = snapshot["datacenter"].get(shop)
        lines.append(f"## {shop}")
        if od:
            dr = f"{od['date_range'][0]} ~ {od['date_range'][1]}" if od["date_range"][0] else "无日期"
            lines.append(
                f"- 订单（{dr}）：净成交 **{od['net_orders']} 单 / ¥{od['net_amount']:.2f}**"
                f"（退款 {od['refund_orders']} 单 / ¥{od['refund_amount']:.2f}），"
                f"近 7 日 {od['recent_7d_net_orders']} 单 / ¥{od['recent_7d_net_amount']:.2f}"
            )
            if od["top_skus"]:
                lines.append("  - Top 成交规格：")
                for sku in od["top_skus"][:5]:
                    lines.append(f"    - {sku['label']}：{sku['orders']} 单 / ¥{sku['amount']:.2f}")
        if dc:
            lines.append(
                f"- 数据中心（{dc['date_tag']} {dc['range_preset']}）："
                f"笔记 {dc['note_rows']} 条｜阅读 {dc['note_reads']}｜点击 {dc['note_clicks']}｜"
                f"支付 {dc['note_pay_orders']} 单 / ¥{dc['note_pay_amount']:.2f}"
            )
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def summarize(data_dir: Path, big_order_threshold: float = 100.0) -> dict:
    digest_dir = data_dir / "digest"
    history_dir = digest_dir / "history"
    latest_json = digest_dir / "latest.json"
    latest_md = digest_dir / "latest.md"

    prev_snapshot = None
    if latest_json.exists():
        try:
            prev_snapshot = json.loads(latest_json.read_text(encoding="utf-8"))
        except Exception:
            prev_snapshot = None

    orders = aggregate_orders(data_dir / "orders", big_order_threshold=big_order_threshold)
    datacenter = aggregate_datacenter(data_dir / "datacenter")
    deltas = compute_deltas(orders, prev_snapshot)

    now = datetime.now()
    snapshot = {
        "generated_at": now.strftime("%Y-%m-%d %H:%M:%S"),
        "data_dir": str(data_dir),
        "orders": orders,
        "datacenter": datacenter,
        "deltas": deltas,
    }

    digest_dir.mkdir(parents=True, exist_ok=True)
    history_dir.mkdir(parents=True, exist_ok=True)
    md_text = render_markdown(snapshot)
    json_text = json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n"
    latest_json.write_text(json_text, encoding="utf-8")
    latest_md.write_text(md_text, encoding="utf-8")
    stamp = now.strftime("%Y-%m-%d_%H%M%S")
    (history_dir / f"{stamp}.json").write_text(json_text, encoding="utf-8")
    return snapshot


def main() -> int:
    parser = argparse.ArgumentParser(description="聚合千帆订单与数据中心导出件，生成工作台店铺看板摘要")
    parser.add_argument("--data-dir", required=True, help="千帆导出根目录（内含 orders/ 与 datacenter/）")
    parser.add_argument("--big-order", type=float, default=100.0, help="大单标记阈值（元）")
    args = parser.parse_args()

    data_dir = Path(args.data_dir).expanduser().resolve()
    snapshot = summarize(data_dir, big_order_threshold=args.big_order)
    print(
        json.dumps(
            {
                "ok": True,
                "data_dir": str(data_dir),
                "digest_json": str(data_dir / "digest" / "latest.json"),
                "digest_md": str(data_dir / "digest" / "latest.md"),
                "shops": sorted(set(snapshot["orders"].keys()) | set(snapshot["datacenter"].keys())),
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
