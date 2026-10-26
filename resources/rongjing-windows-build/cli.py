#!/usr/bin/env python3
"""
融景 CLI — 命令行接口，供 Claude Code Skill 调用。
不依赖 PyQt6，直接调用 core/ 的纯 Python 处理函数。

用法：
  python cli.py list-templates
  python cli.py process --input <文件夹或图片路径...> --templates <模板名...> --output <输出目录> [--format PNG|JPEG]
  python cli.py export-material --type ppt|word --input <文件或目录> --output <目录> [--max-pages N]
  python cli.py process ... --cover-source <封面源路径>
  python cli.py create-template --bg <背景图路径> [--name <模板名>] [--category <分类>] \
      [--preview-out <预览图路径>] [--json-result] [--force]
"""

import argparse
import json
import math
import os
import re
import shutil
import sys
from pathlib import Path

def get_data_dir(data_root: str | None = None) -> str:
    """与 GUI 使用相同用户目录；纯 CLI 不导入 GUI 入口。"""
    if data_root is not None:
        root = Path(data_root)
        if not root.is_absolute():
            raise ValueError("--data-root 必须为绝对路径")
        return str(root.resolve())
    if sys.platform == "darwin":
        return os.path.expanduser("~/Library/Application Support/融景")
    if sys.platform == "win32":
        return os.path.join(os.environ.get("APPDATA", os.path.expanduser("~")), "融景")
    return os.path.expanduser("~/.融景")


TEMPLATES_DIR = os.path.join(get_data_dir(), "templates")
COLLAGES_DIR = os.path.join(get_data_dir(), "collages")

if not getattr(sys, "frozen", False):
    sys.path.insert(0, os.path.dirname(__file__))
from models.template_model import (
    default_template_type,
    normalize_render_preset,
    normalize_template_category,
)
from core.output_paths import allocate_unique_directory
from core.file_policy import is_valid_input_file, scan_input_files


def natural_sort_key(s: str):
    return [int(c) if c.isdigit() else c.lower() for c in re.split(r"(\d+)", s)]


def load_template(name: str):
    path = os.path.join(TEMPLATES_DIR, f"{name}.json")
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
        d["_storage_key"] = name
        return d

    matches = []
    if os.path.isdir(TEMPLATES_DIR):
        for fn in sorted(os.listdir(TEMPLATES_DIR), key=natural_sort_key):
            if not fn.endswith(".json"):
                continue
            key = fn[:-5]
            try:
                with open(os.path.join(TEMPLATES_DIR, fn), encoding="utf-8") as f:
                    d = json.load(f)
            except Exception:
                continue
            if d.get("name", key) == name:
                d["_storage_key"] = key
                matches.append(d)

    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        options = [
            f"{m['_storage_key']}（{m.get('name', m['_storage_key'])} · {normalize_template_category(m.get('category', '未分类'))}）"
            for m in matches
        ]
        raise FileNotFoundError(
            f"模板名重复：{name}。请改用模板 key：{', '.join(options)}"
        )
    raise FileNotFoundError(f"模板不存在：{name}（{path}）")


def list_templates():
    if not os.path.isdir(TEMPLATES_DIR):
        print(json.dumps([], ensure_ascii=False))
        return
    templates = []
    for fn in sorted(os.listdir(TEMPLATES_DIR), key=natural_sort_key):
        if fn.endswith(".json"):
            try:
                with open(os.path.join(TEMPLATES_DIR, fn), encoding="utf-8") as f:
                    d = json.load(f)
                bg = d.get("background_path", "")
                key = fn[:-5]
                name = d.get("name", key)
                category = normalize_template_category(d.get("category", "教室场景"))
                d["category"] = category
                d["render_preset"] = normalize_render_preset(category, d.get("render_preset"))
                templates.append({
                    "key": key,
                    "name": name,
                    "category": category,
                    "label": f"{name} · {category}",
                    "background": os.path.basename(bg),
                    "background_exists": os.path.exists(bg),
                })
            except Exception as e:
                templates.append({"key": fn[:-5], "name": fn[:-5], "error": str(e)})
    print(json.dumps(templates, ensure_ascii=False, indent=2))


def collect_images(inputs: list[str]) -> list[str]:
    """从文件夹或文件路径列表收集图片，保持自然排序。"""
    images = []
    for inp in inputs:
        inp = os.path.expanduser(inp)
        if os.path.isdir(inp):
            images.extend(str(path) for path in scan_input_files(inp, "image"))
        elif is_valid_input_file(inp, "image"):
            images.append(inp)
        elif os.path.isfile(inp):
            print(f"[警告] 不是可用图片，跳过：{inp}", file=sys.stderr)
        else:
            print(f"[警告] 路径不存在，跳过：{inp}", file=sys.stderr)
    return images


# 封面文件名映射：源文件名 → 目标文件名
_COVER_RENAME_MAP = [
    ("0(1).jpg", "0.jpg"),
    ("0(2).jpg", "0(1).jpg"),
    ("0(3).jpg", "0(2).jpg"),
]


def _place_covers(output_root: str, cover_source: str, *, quiet: bool = False):
    """
    将封面图复制到融景输出目录的每个模板子目录。

    支持两种模式（自动识别）：
    - 模式 A：cover_source 下直接有 0(1).jpg 等文件 → 复制到所有模板子目录
    - 模式 B：cover_source 下有多个主题子目录 → 按主题名前 6 字符匹配后复制
    """
    cover_source = os.path.expanduser(cover_source)
    if not os.path.isdir(cover_source):
        print(f"[封面] 警告：封面源路径不存在，跳过：{cover_source}", file=sys.stderr)
        return

    has_covers_directly = any(
        os.path.isfile(os.path.join(cover_source, src_n))
        for src_n, _ in _COVER_RENAME_MAP
    )

    total_folders = 0
    total_copied = 0
    failed_topics = []

    if has_covers_directly:
        # 模式 A：output_root 下每个子目录都是模板目录
        for tmpl_name in sorted(os.listdir(output_root), key=natural_sort_key):
            tmpl_path = os.path.join(output_root, tmpl_name)
            if not os.path.isdir(tmpl_path):
                continue
            total_folders += 1
            for src_n, dst_n in _COVER_RENAME_MAP:
                src = os.path.join(cover_source, src_n)
                if os.path.isfile(src):
                    shutil.copy2(src, os.path.join(tmpl_path, dst_n))
                    total_copied += 1
    else:
        # 模式 B：cover_source 下有主题子目录，按名称前 6 字符匹配 output_root 下主题目录
        cover_topics = [
            d for d in os.listdir(cover_source)
            if os.path.isdir(os.path.join(cover_source, d))
        ]
        output_topics = [
            d for d in os.listdir(output_root)
            if os.path.isdir(os.path.join(output_root, d))
        ]
        for ct in cover_topics:
            matched = next(
                (ot for ot in output_topics if ot[:6] == ct[:6]),
                None
            )
            if not matched:
                failed_topics.append(ct)
                continue
            topic_out = os.path.join(output_root, matched)
            # topic_out 下每个子目录是模板目录
            for tmpl_name in sorted(os.listdir(topic_out), key=natural_sort_key):
                tmpl_path = os.path.join(topic_out, tmpl_name)
                if not os.path.isdir(tmpl_path):
                    continue
                total_folders += 1
                for src_n, dst_n in _COVER_RENAME_MAP:
                    src = os.path.join(cover_source, ct, src_n)
                    if os.path.isfile(src):
                        shutil.copy2(src, os.path.join(tmpl_path, dst_n))
                        total_copied += 1

    if not quiet:
        print(f"\n封面放置完成：")
        print(f"  处理 {total_folders} 个模板文件夹")
        print(f"  复制 {total_copied} 张封面")
        if failed_topics:
            print(f"  匹配失败 {len(failed_topics)} 个主题：{', '.join(failed_topics)}")


def process(inputs: list[str], template_names: list[str], output_dir: str, fmt: str,
            cover_source: str | None = None, fit: str = "stretch",
            realism_enabled: bool = True, realism_strength: int = 70,
            realism_strength_explicit: bool = False,
            json_result: bool = False, output_width: int = 0, diversify: str = 'none'):
    from models.template_model import Template
    from core.render_geometry import scaled_size_for_width, scale_points_for_size
    from core.diversifier import DiversifyConfig, diversify_image, randomize_jpeg_quality
    import random
    if diversify not in ('none', 'low', 'medium', 'high'):
        raise ValueError('批次差异化强度无效')
    diversify_config = None if diversify == 'none' else DiversifyConfig.preset(diversify)
    # 延迟导入，避免系统没装 Pillow 时 list-templates 也报错
    sys.path.insert(0, os.path.dirname(__file__))
    from PIL import Image
    from core.image_processor import (
        embed_document_paper_pil,
        embed_image_pil_fast,
        precompute_template_cache,
        fit_source_to_quad,
    )
    from core.realism_filter import apply_realism, precompute_realism

    output_dir = os.path.expanduser(output_dir)
    os.makedirs(output_dir, exist_ok=True)

    source_groups = _collect_process_sources(inputs)
    if not source_groups:
        print("[错误] 没有找到任何图片文件", file=sys.stderr)
        sys.exit(1)

    ext = ".png" if fmt.upper() == "PNG" else ".jpg"
    save_kwargs = {} if fmt.upper() == "PNG" else {"quality": 95}

    loaded_templates = []
    for tpl_name in template_names:
        try:
            loaded_templates.append((tpl_name, load_template(tpl_name)))
        except FileNotFoundError as exc:
            print(f"[错误] {exc}", file=sys.stderr)
            sys.exit(1)

    source_runs = [
        (name, images, str(allocate_unique_directory(output_dir, name)))
        for name, images in source_groups
    ]
    total = sum(len(images) for _name, images, _out in source_runs) * len(template_names)
    done = 0

    for _source_name, images, source_output_dir in source_runs:
        for tpl_name, tpl in loaded_templates:
            tpl_key = tpl.get("_storage_key", tpl_name)
            category = normalize_template_category(tpl.get("category", "未分类"))
            tpl["category"] = category
            tpl["render_preset"] = normalize_render_preset(category, tpl.get("render_preset"))
            tpl_label = f"{tpl.get('name', tpl_key)} · {category}"
            bg_path = tpl["background_path"]
            if not os.path.exists(bg_path):
                print(f"[错误] 模板 {tpl_label} 的背景图不存在：{bg_path}", file=sys.stderr)
                sys.exit(1)

            bg_img = Image.open(bg_path)
            points = tpl['screen_points']
            render_size = Template.from_dict(tpl).output_size
            if output_width > 0:
                render_size = scaled_size_for_width(render_size or bg_img.size, output_width)
            if render_size:
                if render_size[0] * render_size[1] > 40_000_000 or max(render_size) > 30000:
                    raise ValueError('输出尺寸过大，请降低分辨率')
                points = scale_points_for_size(points, bg_img.size, render_size)
                bg_img = bg_img.convert('RGB').resize(render_size, Image.Resampling.LANCZOS)
            is_document = tpl.get("template_type") == "document_paper"
            cache = None if is_document else precompute_template_cache(bg_img, points)
            realism_default_off = is_document and not realism_strength_explicit
            realism_strength_effective = 0 if (not realism_enabled or realism_default_off) else realism_strength
            realism_cache = precompute_realism(bg_img, points, strength=realism_strength_effective)

            out_sub = os.path.join(source_output_dir, tpl_key)
            os.makedirs(out_sub, exist_ok=True)

            for i, img_path in enumerate(images, 1):
                with Image.open(img_path) as ppt_img:
                    if fit in ("contain", "cover"):
                        ppt_img = fit_source_to_quad(ppt_img, points, mode=fit)
                    if is_document:
                        result = embed_document_paper_pil(
                            ppt_img, bg_img, points, tpl.get("render_preset", "paper")
                        )
                    else:
                        result = embed_image_pil_fast(ppt_img, cache)
                result = apply_realism(result, realism_cache)
                current_save_kwargs = save_kwargs
                if diversify_config:
                    seed = random.SystemRandom().getrandbits(64)
                    result = diversify_image(result, diversify_config, seed=seed)
                    if fmt.upper() == 'JPEG':
                        current_save_kwargs = {'quality': randomize_jpeg_quality(95, diversify_config.jpeg_quality_range, random.Random(seed))}
                out_path = os.path.join(out_sub, f"{i}{ext}")
                result.save(out_path, **current_save_kwargs)
                done += 1
                print(
                    f"[{done}/{total}] 模板={tpl_label} 图={i} → {out_path}",
                    file=sys.stderr if json_result else sys.stdout,
                )

    if cover_source:
        for _name, _images, source_output_dir in source_runs:
            _place_covers(source_output_dir, cover_source, quiet=json_result)
    payload = {"processed": done, "output_dirs": [out for _name, _images, out in source_runs]}
    if json_result:
        print(json.dumps(payload, ensure_ascii=False))
    else:
        print(f"\n完成！共处理 {done} 张，输出目录：{', '.join(payload['output_dirs'])}")
    return payload


def _collect_process_sources(inputs: list[str]) -> list[tuple[str, list[str]]]:
    directory_sources = []
    file_groups: dict[str, list[str]] = {}
    for raw_input in inputs:
        input_path = os.path.expanduser(raw_input)
        if os.path.isdir(input_path):
            images = collect_images([input_path])
            if images:
                directory_sources.append((os.path.basename(os.path.normpath(input_path)), images))
        elif is_valid_input_file(input_path, "image"):
            parent = os.path.dirname(input_path)
            file_groups.setdefault(parent, []).append(input_path)
        elif os.path.isfile(input_path):
            print(f"[警告] 不是可用图片，跳过：{input_path}", file=sys.stderr)
        else:
            print(f"[警告] 路径不存在，跳过：{input_path}", file=sys.stderr)
    for parent, files in file_groups.items():
        files.sort(key=lambda path: natural_sort_key(os.path.basename(path)))
        source_name = (
            os.path.basename(os.path.normpath(parent))
            if len(files) > 1
            else os.path.splitext(os.path.basename(files[0]))[0]
        )
        directory_sources.append((source_name, files))
    return directory_sources


def _parse_pages(pages_arg: str | None, total: int) -> list[int]:
    """解析 --pages 逗号分隔的 1-based 页序号，返回 0-based 索引列表。"""
    if not pages_arg:
        return list(range(total))
    indices = []
    for part in pages_arg.split(","):
        part = part.strip()
        if not part:
            continue
        try:
            n = int(part)
        except ValueError:
            print(f"[错误] --pages 包含非法页序号：{part}", file=sys.stderr)
            sys.exit(1)
        if n < 1 or n > total:
            print(f"[错误] --pages 页序号 {n} 超出范围（共 {total} 张图）", file=sys.stderr)
            sys.exit(1)
        indices.append(n - 1)
    return indices


def collage(input_dir: str, output: str, template_name: str | None,
            rows: int | None, cols: int | None, pages: str | None,
            json_result: bool = False):
    import hashlib

    sys.path.insert(0, os.path.dirname(__file__))
    from PIL import Image
    from core.collage_processor import create_collage
    from models.collage_model import CollageManager

    if template_name and (rows or cols):
        print("[错误] --template 与 --rows/--cols 二选一，不能同时给出", file=sys.stderr)
        sys.exit(1)
    if not template_name and not (rows and cols):
        print("[错误] 必须指定 --template，或同时指定 --rows 和 --cols", file=sys.stderr)
        sys.exit(1)

    manager = CollageManager(COLLAGES_DIR)

    if template_name:
        tpl = manager.load(template_name)
        if tpl is None:
            available = manager.names()
            print(f"[错误] 拼图预设不存在：{template_name}", file=sys.stderr)
            if available:
                print(f"  可用预设：{', '.join(available)}", file=sys.stderr)
            else:
                print(f"  预设目录为空：{COLLAGES_DIR}", file=sys.stderr)
            sys.exit(1)
        layout = tpl.layout
        use_rows = tpl.rows
        use_cols = tpl.cols
        gap = tpl.gap
        padding = tpl.padding
        background_color = tpl.background_color
        cell_aspect_ratio = tpl.cell_aspect_ratio
        output_width = tpl.output_width
        output_height = tpl.output_height
    else:
        layout = "grid"
        use_rows = rows
        use_cols = cols
        gap = 4
        padding = 0
        background_color = "#FFFFFF"
        cell_aspect_ratio = 0
        output_width = 1920
        output_height = 0

    input_dir = os.path.expanduser(input_dir)
    if os.path.isdir(input_dir):
        image_paths = [str(path) for path in scan_input_files(input_dir, "image")]
        source_name = Path(input_dir).name or "拼图"
    elif is_valid_input_file(input_dir, "image"):
        image_paths = [input_dir]
        source_name = Path(input_dir).stem or "拼图"
    elif os.path.isfile(input_dir):
        print(f"[错误] 输入文件不是可用图片：{input_dir}", file=sys.stderr)
        sys.exit(1)
    else:
        print(f"[错误] 输入路径不存在：{input_dir}", file=sys.stderr)
        sys.exit(1)

    if not image_paths:
        print(f"[错误] 输入路径下没有找到任何图片：{input_dir}", file=sys.stderr)
        sys.exit(1)

    page_indices = _parse_pages(pages, len(image_paths))
    selected_paths = [image_paths[i] for i in page_indices]
    images = [Image.open(p) for p in selected_paths]

    result = create_collage(
        images,
        layout=layout,
        rows=use_rows,
        cols=use_cols,
        gap=gap,
        padding=padding,
        background_color=background_color,
        cell_aspect_ratio=cell_aspect_ratio,
        output_width=output_width,
        output_height=output_height,
    )

    requested_output = os.path.expanduser(output)
    out_parent = os.path.dirname(requested_output) or "."
    os.makedirs(out_parent, exist_ok=True)
    actual_output_dir = allocate_unique_directory(out_parent, source_name)
    output = str(actual_output_dir / os.path.basename(requested_output))
    result.save(output)

    sha256 = hashlib.sha256()
    with open(output, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            sha256.update(chunk)

    info = {
        "output": output,
        "output_dir": str(actual_output_dir),
        "size": list(result.size),
        "sha256": sha256.hexdigest(),
        "template": {
            "name": template_name,
            "layout": layout,
            "rows": use_rows,
            "cols": use_cols,
            "gap": gap,
            "padding": padding,
            "background_color": background_color,
            "cell_aspect_ratio": cell_aspect_ratio,
            "output_width": output_width,
            "output_height": output_height,
        },
        "input_images": len(image_paths),
        "used_images": len(selected_paths),
    }

    if json_result:
        print(json.dumps(info, ensure_ascii=False))
    else:
        print(f"完成！拼图已生成：{output}")
        print(f"  尺寸：{result.size[0]}x{result.size[1]}")
        print(f"  sha256：{sha256.hexdigest()}")


def _default_template_name(manager, category: str, bg_path: str) -> str:
    """从背景图文件名派生一个不与现有「同名同分类」模板冲突的默认模板名。"""
    stub = os.path.splitext(os.path.basename(bg_path))[0].strip()
    stub = re.sub(r'[\\/:\*\?"<>\|]+', "_", stub)[:24] or "模板"
    candidate = f"{stub}_自动识别"
    idx = 2
    while manager.key_for_name_category(candidate, category) is not None:
        candidate = f"{stub}_自动识别_{idx}"
        idx += 1
    return candidate


def _quad_quality(points: list, img_w: int, img_h: int) -> dict:
    """计算四边形质量指标：面积占比、宽高比、是否触及图像边缘。"""
    n = len(points)
    area = 0.0
    for i in range(n):
        x1, y1 = points[i]
        x2, y2 = points[(i + 1) % n]
        area += x1 * y2 - x2 * y1
    area = abs(area) / 2.0
    image_area = float(img_w * img_h) or 1.0

    tl, tr, br, bl = points
    top_w = math.hypot(tr[0] - tl[0], tr[1] - tl[1])
    bottom_w = math.hypot(br[0] - bl[0], br[1] - bl[1])
    left_h = math.hypot(bl[0] - tl[0], bl[1] - tl[1])
    right_h = math.hypot(br[0] - tr[0], br[1] - tr[1])
    avg_w = (top_w + bottom_w) / 2.0
    avg_h = (left_h + right_h) / 2.0

    margin = max(2.0, min(img_w, img_h) * 0.01)
    touches_edge = any(
        x <= margin or x >= img_w - margin or y <= margin or y >= img_h - margin
        for x, y in points
    )

    return {
        "area_ratio": round(area / image_area, 4),
        "aspect_ratio": round(avg_w / avg_h, 3) if avg_h > 0 else 0.0,
        "touches_edge": touches_edge,
    }


def _draw_quad_preview(bg_path: str, points: list, out_path: str) -> None:
    from PIL import Image, ImageDraw

    with Image.open(bg_path) as src:
        im = src.convert("RGB")
    draw = ImageDraw.Draw(im)
    pts = [tuple(p) for p in points]
    line_width = max(3, int(min(im.size) * 0.004))
    draw.line(pts + [pts[0]], fill=(255, 32, 32), width=line_width)
    r = max(6, int(min(im.size) * 0.01))
    for x, y in pts:
        draw.ellipse([x - r, y - r, x + r, y + r], fill=(32, 220, 32), outline=(255, 32, 32), width=2)

    out_dir = os.path.dirname(out_path)
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    save_kwargs = {"quality": 95} if os.path.splitext(out_path)[1].lower() in (".jpg", ".jpeg") else {}
    im.save(out_path, **save_kwargs)


def create_template(bg: str, name: str | None, category: str, preview_out: str | None,
                     json_result: bool, force: bool, use_vlm: bool = True,
                     min_screen_width: int = 1600, detect_mode: str = "screen",
                     inset_ratio: float = 0.03):
    sys.path.insert(0, os.path.dirname(__file__))
    import math
    import tempfile
    from PIL import Image
    from core.screen_detector import (
        detect_screen_points,
        detect_screen_points_vlm,
        detect_green_screen_points,
        detect_paper_points,
    )
    from models.template_model import Template, TemplateManager

    # --inset-ratio 越界（<0 或 >=0.5）此前被 core.screen_detector 的
    # _inset_quad_toward_center 静默钳制到 [0, 0.49]，用户传错值（如误把 5%
    # 打成 0.5）拿到的模板承载区被悄悄砍掉一半却毫无提示。这里在真正开始识别前
    # 显式校验、直接报错退出，不做默认值兜底（2026-07-25 冷眼审查 🟡7）。
    if not (0.0 <= inset_ratio < 0.5):
        print(
            f"[错误] --inset-ratio 取值非法：{inset_ratio}，合法区间 [0, 0.49]",
            file=sys.stderr,
        )
        sys.exit(2)

    bg = os.path.expanduser(bg)
    if not os.path.isfile(bg):
        print(f"[错误] 背景图不存在：{bg}", file=sys.stderr)
        sys.exit(1)

    category = normalize_template_category(category or "教师场景")
    manager = TemplateManager(TEMPLATES_DIR)

    detect_method = None
    if detect_mode == "paper":
        # 内缩延后到入库前做：质量指标（尤其 touches_edge 触边一票否决）必须
        # 基于内缩前的原始识别角点计算，否则「纸张出画」会被内缩掩盖成永远
        # 不触边（2026-07-25 冷眼审查 🔴2）。
        points = detect_paper_points(bg, inset_ratio=0.0)
        detect_method = "paper"
    else:
        points = detect_green_screen_points(bg)
        if points:
            detect_method = "greenscreen"
        elif use_vlm:
            points = detect_screen_points_vlm(bg)
            detect_method = "vlm_fusion"
        else:
            points = detect_screen_points(bg)
            detect_method = "classic"
    if not points:
        print(f"[错误] 未能从背景图中识别出屏幕四角，请检查图片内容或改用 GUI 手工标注：{bg}", file=sys.stderr)
        sys.exit(1)

    # 屏幕区域宽度（TL-TR 距离）过窄时，放大整张背景图以降低 PPT 内容压缩比，避免嵌入后文字模糊
    naming_bg = bg  # 用于默认模板命名，放大后仍取原始文件名
    edge_tl_tr = math.hypot(points[1][0] - points[0][0], points[1][1] - points[0][1])
    if detect_mode == "paper":
        # --detect paper 场景常是竖版实拍（纸张短边朝左右），TL→TR 天然是短边；
        # 用面向横屏设备设计的 min_screen_width 阈值卡这条短边，会把每张竖版
        # 纸张模板都判成「过窄」进而整图放大 2-3 倍（2026-07-25 冷眼审查 🟡9）。
        # 改用四边形长边（TL→TR 与 TL→BL 中较大者）与 min_screen_width 比较，
        # 竖版模板的长边通常已经足够大，不再被误判触发放大；screen 通道不受影响
        # （下面 else 分支的 edge_tl_tr 逻辑原样保留，零变化）。
        edge_tl_bl = math.hypot(points[3][0] - points[0][0], points[3][1] - points[0][1])
        screen_width = max(edge_tl_tr, edge_tl_bl)
    else:
        screen_width = edge_tl_tr
    upscale_factor = 1.0
    if screen_width > 0 and screen_width < min_screen_width:
        upscale_factor = min(min_screen_width / screen_width, 3.0)

    if upscale_factor > 1.0:
        with Image.open(bg) as src_im:
            src_im = src_im.convert("RGB")
            new_w = round(src_im.width * upscale_factor)
            new_h = round(src_im.height * upscale_factor)
            upscaled = src_im.resize((new_w, new_h), Image.LANCZOS)
        ext = os.path.splitext(bg)[1] or ".png"
        tmp_fd, tmp_path = tempfile.mkstemp(suffix=f"_upscaled{ext}")
        os.close(tmp_fd)
        save_kwargs = {"quality": 95} if ext.lower() in (".jpg", ".jpeg") else {}
        upscaled.save(tmp_path, **save_kwargs)
        points = [[x * upscale_factor, y * upscale_factor] for x, y in points]
        screen_width *= upscale_factor
        bg = tmp_path

    if name:
        existing_key = manager.key_for_name_category(name, category)
        if existing_key and not force:
            print(
                f"[错误] 模板名「{name}」（分类：{category}）已存在，冲突项：{existing_key}.json。"
                f"如需覆盖请加 --force",
                file=sys.stderr,
            )
            sys.exit(1)
        final_name = name
        storage_key_hint = existing_key if (existing_key and force) else None
    else:
        final_name = _default_template_name(manager, category, naming_bg)
        storage_key_hint = None

    with Image.open(bg) as im:
        bg_w, bg_h = im.size

    # 与 Template.from_dict 的默认类型推断规则共用同一来源
    # models.template_model.default_template_type（该规则原本只在“JSON 里缺
    # template_type 字段”时生效）：分类为「文档纸张」应产出 document_paper 类模板，
    # 才能被 process() 路由到 embed_document_paper_pil 的纸张光影合成路径，而不是
    # 屏幕透视合成路径。此前这里另写一份字面量比较 `category == "文档纸张"`——虽然
    # 本函数顶部已把 category 归一化过，当下不会算错，但两处判据各自维护、只靠
    # “归一化时机凑巧在比较之前”保持一致，属未来漂移风险，不是当前可复现 bug。
    # 抽成共用函数消除风险；default_template_type 同样只认归一化后的「文档纸张」，
    # 不擅自扩别名清单。
    template_type = default_template_type(category)

    # paper 通道：质量指标用上方的原始角点 points 计算；入库与预览用内缩后的
    # stored_points（内容不压纸张物理边缘）。screen 通道两者相同。
    stored_points = points
    if detect_mode == "paper" and inset_ratio > 0:
        from core.screen_detector import _inset_quad_toward_center
        stored_points = _inset_quad_toward_center(points, inset_ratio)

    tpl = Template(
        name=final_name,
        background_path=bg,
        screen_points=stored_points,
        category=category,
        template_type=template_type,
    )
    storage_key = manager.save(tpl, storage_key=storage_key_hint)

    if upscale_factor > 1.0 and os.path.exists(bg):
        os.remove(bg)  # 已被 manager.save 复制进 backgrounds_dir，清理放大产生的临时文件

    template_path = os.path.join(TEMPLATES_DIR, f"{storage_key}.json")
    with open(template_path, encoding="utf-8") as f:
        saved_data = json.load(f)
    persisted_bg_path = saved_data["background_path"]

    quality = _quad_quality(points, bg_w, bg_h)
    quality["method"] = detect_method
    quality["upscale_factor"] = round(upscale_factor, 3)
    quality["screen_width"] = round(screen_width, 1)

    if preview_out:
        preview_out = os.path.expanduser(preview_out)
    else:
        preview_out = os.path.join(os.path.dirname(bg) or ".", f"{final_name}_preview.jpg")
    _draw_quad_preview(persisted_bg_path, stored_points, preview_out)

    result = {
        "name": final_name,
        "key": storage_key,
        "category": category,
        "template_path": template_path,
        "background_path": persisted_bg_path,
        "preview_path": preview_out,
        "screen_points": stored_points,
        "quality": quality,
    }

    if json_result:
        print(json.dumps(result, ensure_ascii=False))
    else:
        print(f"模板已创建：{final_name}（key={storage_key}，分类={category}）")
        print(f"  模板文件：{template_path}")
        print(f"  背景图：{persisted_bg_path}")
        print(f"  预览图：{preview_out}")
        print(f"  四角坐标：{points}")
        print(f"  质量指标：面积占比={quality['area_ratio']}，宽高比={quality['aspect_ratio']}，"
              f"触及边缘={quality['touches_edge']}，识别方式={quality['method']}，"
              f"放大倍数={quality['upscale_factor']}，屏幕宽度={quality['screen_width']}px")


def bg_prompt_cmd(
    target: str,
    device: str,
    scene: str,
    greenscreen: bool,
    decor: str,
    light: str,
    angle: str,
    extra: str,
    json_result: bool,
):
    """拼装 AI 背景生成 prompt，与 GUI（AIGenerateTab._build_prompt 委托调用）共用同一份规则。"""
    from core.bg_prompt import build_prompt

    prompt = build_prompt(
        target, device, scene, greenscreen,
        decor=decor, light=light, angle=angle, extra=extra,
    )
    if json_result:
        print(json.dumps({"prompt": prompt}, ensure_ascii=False))
    else:
        print(prompt)


def dewatermark_cmd(input_path: str, output_path: str, strength: str, json_result: bool):
    """对单张图片做去水印处理，纯函数调用 core.dewatermark.dewatermark_image，无需 GUI 显示环境。"""
    from PIL import Image

    from core.dewatermark import dewatermark_image, _format_for_suffix, _prepare_for_save, _save_kwargs

    input_path = os.path.expanduser(input_path)
    output_path = os.path.expanduser(output_path)

    if not os.path.isfile(input_path):
        print(f"[错误] 输入图片不存在：{input_path}", file=sys.stderr)
        sys.exit(1)

    ext = os.path.splitext(output_path)[1].lower()
    save_format = _format_for_suffix(ext)
    save_kwargs = _save_kwargs(save_format)

    with Image.open(input_path) as img:
        result = dewatermark_image(img, strength)
    result = _prepare_for_save(result, save_format)

    out_dir = os.path.dirname(output_path)
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    result.save(output_path, save_format, **save_kwargs)

    payload = {
        "input": input_path,
        "output": output_path,
        "strength": strength,
        "metadata_stripped": True,
    }
    if json_result:
        print(json.dumps(payload, ensure_ascii=False))
    else:
        print(f"已去水印：{output_path}（强度={strength}）")


def export_material_cmd(document_type: str, input_path: str, output_dir: str,
                        max_pages: int, backend: str | None) -> int:
    """运行资料导出服务，并将本轮结构化汇总输出到 stdout。"""
    from core.document_exporter import export_material

    try:
        summary = export_material(
            document_type=document_type,
            input_path=input_path,
            output_dir=output_dir,
            max_pages=max_pages,
            backend=backend,
            log=lambda message: print(message, file=sys.stderr),
        )
    except (FileNotFoundError, RuntimeError, ValueError) as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        return 1
    print(summary.to_json())
    if summary.failed_count > 0 or summary.success_count < 1:
        return 1
    if len(summary.results) != summary.success_count:
        return 1
    for result in summary.results:
        png_count = sum(1 for path in Path(result.output_dir).glob("*.png") if path.is_file())
        if not result.success or result.pages_exported < 1 or png_count < result.pages_exported:
            return 1
    return 0


def main(argv: list[str] | None = None):
    global TEMPLATES_DIR, COLLAGES_DIR
    parser = argparse.ArgumentParser(description="融景命令行工具")
    parser.add_argument("--data-root", help="独立数据根目录（绝对路径）")
    sub = parser.add_subparsers(dest="cmd")

    sub.add_parser("list-templates", help="列出所有可用模板")

    p = sub.add_parser("process", help="批量合成图片")
    p.add_argument("--input", nargs="+", required=True, help="输入：文件夹或图片路径（可多个）")
    p.add_argument("--templates", nargs="+", required=True, help="模板 key 或唯一模板名称（可多个）")
    p.add_argument("--output", required=True, help="输出目录")
    p.add_argument("--format", default="JPEG", choices=["PNG", "JPEG"], help="输出格式（默认 JPEG）")
    p.add_argument("--cover-source", default=None,
                   help="封面源目录：单一目录（含 0(1).jpg/0(2).jpg/0(3).jpg）或多主题父目录（按名称前 6 字符匹配）")
    p.add_argument("--fit", default="stretch", choices=["stretch", "contain", "cover"],
                   help="源图与模板承载区宽高比不一致时的适配方式（默认 stretch）："
                        "stretch 保持现有行为，直接拉伸铺满；contain 先等比缩放并补白"
                        "（letterbox）到承载区等效宽高比，再走透视合成，避免内容变形；"
                        "cover 等比铺满并居中裁掉溢出，内容满版直达纸边不留补白（封面/"
                        "满版页推荐，密排正文页顶底会被裁）")
    p.add_argument("--no-realism", action="store_true",
                   help="关闭实拍质感滤镜（默认开启）：模拟随手拍摄的光照适配与拍摄损耗，让合成结果更像实拍")
    p.add_argument("--realism-strength", type=int, default=None,
                   help="实拍质感滤镜强度，0-100（屏幕类默认 70，文档纸张类默认 0 即关闭）；"
                        "显式传入时对两类模板都以传入值为准")
    p.add_argument("--json-result", action="store_true", help="以 JSON 格式返回本轮实际输出目录")
    p.add_argument('--output-width', type=int, choices=[0, 1920, 2560, 3840], default=0,
                   help='按原批处理规则设置输出宽度，0 使用模板尺寸')
    p.add_argument('--diversify', choices=['none', 'low', 'medium', 'high'], default='none')

    c = sub.add_parser("collage", help="将一批图片拼接成单张拼图")
    c.add_argument("--input-dir", required=True, help="输入图片目录")
    c.add_argument("--output", required=True, help="输出文件路径")
    c.add_argument("--template", default=None, help="拼图预设名（如 1 / 2 / 逐字稿），与 --rows/--cols 二选一")
    c.add_argument("--rows", type=int, default=None, help="行数（与 --cols 搭配使用，不与 --template 同时给出）")
    c.add_argument("--cols", type=int, default=None, help="列数（与 --rows 搭配使用，不与 --template 同时给出）")
    c.add_argument("--pages", default=None, help="逗号分隔的 1-based 页序号，默认使用全部图片")
    c.add_argument("--json-result", action="store_true", help="以 JSON 格式输出结果到 stdout")

    ct = sub.add_parser("create-template", help="从背景图自动识别屏幕四角并创建模板")
    ct.add_argument("--bg", required=True, help="背景图路径")
    ct.add_argument("--name", default=None, help="模板名称（缺省自动从背景图文件名生成不冲突的名字）")
    ct.add_argument("--category", default="教师场景", help="模板分类（默认：教师场景）")
    ct.add_argument("--preview-out", default=None,
                     help="识别结果预览图输出路径（缺省为背景图同目录 <名字>_preview.jpg）")
    ct.add_argument("--json-result", action="store_true", help="以 JSON 格式输出结果到 stdout")
    ct.add_argument("--force", action="store_true", help="与现有同名同分类模板冲突时覆盖，不加则报错退出")
    ct.add_argument("--no-vlm", action="store_true",
                     help="禁用 VLM 粗定位融合，只用纯经典算法识别（默认走 VLM 融合，VLM 不可用时自动降级为纯经典）")
    ct.add_argument("--min-screen-width", type=int, default=1600,
                     help="屏幕区域最小宽度（像素，默认 1600）；识别出的屏幕宽度低于此值时放大整张背景图（最多 3 倍）以降低 PPT 内容压缩比")
    ct.add_argument("--detect", default="screen", choices=["screen", "paper"],
                     help="识别方式（默认 screen）：screen 走既有绿幕/VLM/经典三级识别路径；"
                          "paper 走亮区分割识别纸张四角（适用于文档纸张模板的实拍背景），"
                          "识别到的四角会朝质心方向内缩（见 --inset-ratio）")
    ct.add_argument("--inset-ratio", type=float, default=0.03,
                     help="仅 --detect paper 生效：识别到的纸张四角朝质心方向内缩的比例（默认 0.03，即内缩 3%%），"
                          "避免合成内容压在纸张物理边缘")

    bp = sub.add_parser("bg-prompt", help="拼装 AI 背景生成 prompt（与 GUI 的 AIGenerateTab._build_prompt 共用同一份规则）")
    bp.add_argument("--target", required=True, help="背景场景（如：教室场景/台式机电脑/笔记本室内/文档纸张/自定义场景）")
    bp.add_argument("--device", default="", help="主体类型（如：希沃白板/台式显示器/笔记本电脑...）")
    bp.add_argument("--scene", default="", help="环境位置（如：小学教室/教师办公桌...）")
    bp.add_argument("--greenscreen", action="store_true", help="屏幕显示绿幕（默认关闭；文档纸张场景下会被自动忽略）")
    bp.add_argument("--decor", default="", help="教室元素或桌面摆件（如：学生背影/有植物...）")
    bp.add_argument("--light", default="", help="灯光（如：自然光/暖色灯光...）")
    bp.add_argument("--angle", default="", help="拍摄角度（如：正面平视/略偏侧角...）")
    bp.add_argument("--extra", default="", help="额外描述（可选）")
    bp.add_argument("--json-result", action="store_true", help="以 JSON 格式输出结果到 stdout")

    dw = sub.add_parser("dewatermark", help="对单张图片做去水印处理（core.dewatermark.dewatermark_image，无需 GUI 显示环境）")
    dw.add_argument("--input", required=True, help="输入图片路径")
    dw.add_argument("--output", required=True, help="输出图片路径")
    dw.add_argument("--strength", required=True, choices=["low", "medium", "high"], help="去水印强度")
    dw.add_argument("--json-result", action="store_true", help="以 JSON 格式输出结果到 stdout")

    em = sub.add_parser("export-material", help="将 PPT 或 Word 资料递归导出为 PNG 页面")
    em.add_argument("--type", dest="document_type", required=True, choices=["ppt", "word"],
                    help="资料类型；目录扫描只处理所选类型")
    em.add_argument("--input", required=True, help="输入 PPT/Word 文件或目录（目录递归扫描）")
    em.add_argument("--output", required=True, help="输出根目录；每个来源自动分配不覆盖子目录")
    em.add_argument("--max-pages", "--max-slides", dest="max_pages", type=int, default=17,
                    help="每个文件最多导出页数（默认 17；兼容 --max-slides）")
    em.add_argument("--backend", default=None,
                    choices=["ppt_mac", "ppt_com", "word_mac", "word_com", "libreoffice"],
                    help="指定转换后端；默认按当前平台自动选择并回退")

    args = parser.parse_args(argv)
    data_root = get_data_dir(args.data_root)
    TEMPLATES_DIR = os.path.join(data_root, "templates")
    COLLAGES_DIR = os.path.join(data_root, "collages")

    if args.cmd == "list-templates":
        list_templates()
    elif args.cmd == "process":
        process(args.input, args.templates, args.output, args.format,
                cover_source=args.cover_source, fit=args.fit,
                realism_enabled=not args.no_realism,
                realism_strength=70 if args.realism_strength is None else args.realism_strength,
                realism_strength_explicit=args.realism_strength is not None,
                json_result=args.json_result, output_width=args.output_width, diversify=args.diversify)
    elif args.cmd == "collage":
        collage(args.input_dir, args.output, args.template, args.rows, args.cols,
                args.pages, json_result=args.json_result)
    elif args.cmd == "create-template":
        create_template(args.bg, args.name, args.category, args.preview_out,
                         args.json_result, args.force, use_vlm=not args.no_vlm,
                         min_screen_width=args.min_screen_width, detect_mode=args.detect,
                         inset_ratio=args.inset_ratio)
    elif args.cmd == "bg-prompt":
        bg_prompt_cmd(args.target, args.device, args.scene, args.greenscreen,
                      args.decor, args.light, args.angle, args.extra, args.json_result)
    elif args.cmd == "dewatermark":
        dewatermark_cmd(args.input, args.output, args.strength, args.json_result)
    elif args.cmd == "export-material":
        return export_material_cmd(
            args.document_type, args.input, args.output, args.max_pages, args.backend
        )
    else:
        parser.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
