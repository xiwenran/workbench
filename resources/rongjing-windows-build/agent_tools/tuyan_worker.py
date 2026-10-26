"""图言开发态单图 worker：固定白名单协议，不加载 GUI 或自动识别。"""
import argparse
from contextlib import contextmanager, redirect_stdout, redirect_stderr
import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile

if not getattr(sys, 'frozen', False):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

PROTOCOL = 'tuyan-rongjing/1'


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError(message)


def absolute(value):
    path = Path(value)
    if not path.is_absolute():
        raise ValueError('路径必须为绝对路径')
    return path.resolve()


def writable(value):
    path = Path(value)
    absolute(value)
    if any(p.is_symlink() for p in (path, *path.parents)):
        raise ValueError('写入路径不能经过符号链接')
    return path.resolve()


def safe_name(value):
    if (not isinstance(value, str) or not value.strip() or value != value.strip()
            or len(value) > 100 or value in ('.', '..')
            or any(c in value for c in '/\\:*?"<>|')
            or any(ord(c) < 32 for c in value) or value.endswith('.')):
        raise ValueError('名称或分类无效')
    if value.split('.')[0].upper() in {'CON', 'PRN', 'AUX', 'NUL',
                                          *('COM' + str(i) for i in range(1, 10)),
                                          *('LPT' + str(i) for i in range(1, 10))}:
        raise ValueError('名称或分类不能为系统保留名')
    return value


def independent_root(value):
    import cli
    root = writable(value)
    legacy = Path(cli.get_data_dir()).resolve()
    if root == legacy or root.is_relative_to(legacy) or legacy.is_relative_to(root):
        raise ValueError('图言数据根必须独立于融景旧数据根')
    return root


@contextmanager
def template_lock(folder):
    """锁文件保留；进程退出（包括强制中断）由操作系统释放锁。"""
    path = writable(str(Path(folder) / '.tuyan-create.lock'))
    with path.open('a+b') as stream:
        try:
            if os.name == 'nt':
                import msvcrt
                if stream.seek(0, os.SEEK_END) == 0:
                    stream.write(b'0')
                    stream.flush()
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise ValueError('另一个模板正在保存，请稍后重试') from exc
        yield


def validate_points(points, width, height):
    if not isinstance(points, list) or len(points) != 4:
        raise ValueError('需要左上、右上、右下、左下四点')
    for point in points:
        if (not isinstance(point, list) or len(point) != 2
                or any(type(v) not in (int, float) or not math.isfinite(v) for v in point)):
            raise ValueError('角点必须为有限数值坐标')
        if not (0 <= point[0] < width and 0 <= point[1] < height):
            raise ValueError('角点超出背景图')
    crosses = []
    for i in range(4):
        a, b, c = points[i], points[(i + 1) % 4], points[(i + 2) % 4]
        crosses.append((b[0]-a[0])*(c[1]-b[1]) - (b[1]-a[1])*(c[0]-b[0]))
    if min(crosses) <= 1e-6:
        raise ValueError('角点必须按顺时针形成非退化凸四边形')
    area = sum(points[i][0] * points[(i+1) % 4][1]
               - points[(i+1) % 4][0] * points[i][1] for i in range(4)) / 2
    if area < 1 or any(math.dist(points[i], points[(i+1) % 4]) < 1 for i in range(4)):
        raise ValueError('承载区域过小')
    # 起点与左右边的方向约定，避免合法凸形但内容旋转或倒置。
    tl, tr, br, bl = points
    if not (tl[0] < tr[0] and bl[0] < br[0] and tl[1] < bl[1] and tr[1] < br[1]):
        raise ValueError('角点顺序必须为左上、右上、右下、左下')
    return points


def artifact(path):
    from PIL import Image
    path = Path(path).resolve()
    with Image.open(path) as image:
        image.load()
        width, height = image.size
    return {'path': str(path), 'width': width, 'height': height,
            'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}


def template_data(path, root):
    path = Path(path)
    if path.is_symlink() or path.resolve().parent != root / 'templates':
        raise ValueError('模板路径越界')
    data = json.loads(path.read_text(encoding='utf-8'))
    safe_name(data['name'])
    safe_name(data['category'])
    bg = writable(data['background_path'])
    if bg.parent != root / 'backgrounds' or not bg.is_file():
        raise ValueError('模板背景必须归属独立数据根')
    if data.get('template_type') not in ('screen', 'document_paper'):
        raise ValueError('模板类型无效')
    info = artifact(bg)
    validate_points(data['screen_points'], info['width'], info['height'])
    return dict(data, key=path.stem, template_path=str(path), background=info)


def execute(args):
    import cli
    from PIL import Image
    from models.template_model import Template, TemplateManager, normalize_template_category

    root = independent_root(args.data_root)
    sys._tuyan_headless = True
    sys._tuyan_data_root = str(root)
    for folder in (root / 'templates', root / 'backgrounds'):
        writable(str(folder))
    cli.TEMPLATES_DIR = str(root / 'templates')
    if args.command == 'workspace':
        from agent_tools.tuyan_workspace import execute as workspace_execute
        request = writable(args.payload)
        if request.stat().st_size > 4 * 1024 * 1024:
            raise ValueError('任务参数过大')
        payload = json.loads(request.read_text(encoding='utf-8'))
        sensitive = json.loads(sys.stdin.read(65536) or '{}')
        return workspace_execute(args.action, payload, root, args.output, sensitive)
    if args.command == 'list-templates':
        paths = sorted((root / 'templates').glob('*.json'))
        from agent_tools.tuyan_workspace import capabilities
        return {'workspace_version': 4, 'capabilities': capabilities(), 'templates': [template_data(p, root) for p in paths]}
    if args.command == 'inspect-image':
        source = writable(args.input)
        with Image.open(source) as image:
            if image.format not in ('PNG', 'JPEG') or image.width * image.height > 40_000_000:
                raise ValueError('仅支持四千万像素以内的 PNG 或 JPEG')
            image.load()
        return artifact(source)
    if args.command in ('create-template', 'update-template'):
        name = safe_name(args.name)
        category = normalize_template_category(safe_name(args.category))
        bg = absolute(args.bg)
        with Image.open(bg) as image:
            image.load()
            points = validate_points(json.loads(args.points), *image.size)
        if not ((args.output_width == args.output_height == 0) or
                (1 <= args.output_width <= 10000 and 1 <= args.output_height <= 10000
                 and args.output_width * args.output_height <= 40_000_000)):
            raise ValueError('输出尺寸需同时为自动或有效宽高')
        manager = TemplateManager(str(root / 'templates'), str(root / 'backgrounds'))
        with template_lock(root / 'templates'):
            editing = args.command == 'update-template'
            existing = manager.key_for_name_category(name, category)
            if existing and (not editing or existing != args.template_key):
                raise ValueError('该分类中已存在同名模板')
            key = safe_name(args.template_key) if editing else manager._storage_key_for(name, category)
            if editing:
                template_data(root / 'templates' / (key + '.json'), root)
            if not editing and (root / 'templates' / (key + '.json')).exists():
                raise ValueError('模板存储位置已存在')
            # 保存中断留下的暂存文件不占用正式 key；完整 JSON 最后原子登记。
            stage = Path(tempfile.mkdtemp(prefix='.tuyan-stage-', dir=root))
            staged_manager = TemplateManager(str(stage), str(root / 'backgrounds'))
            staged_key = key + '__' + stage.name.removeprefix('.tuyan-stage-')
            staged_manager.save(Template(name=name, background_path=str(bg), screen_points=points,
                                         output_width=args.output_width, output_height=args.output_height,
                                         category=category, template_type=args.template_type,
                                         render_preset='paper' if args.template_type == 'document_paper' else 'clear'),
                                storage_key=staged_key)
            if editing:
                os.replace(stage / (staged_key + '.json'), root / 'templates' / (key + '.json'))
            else:
                os.link(stage / (staged_key + '.json'), root / 'templates' / (key + '.json'))
        return {'template': template_data(root / 'templates' / (key + '.json'), root)}
    safe_name(args.template_key)
    tpl = template_data(root / 'templates' / (args.template_key + '.json'), root)
    source = absolute(args.input)
    artifact(source)
    output = independent_root(args.output)
    if output == root or output.is_relative_to(root):
        raise ValueError('成品目录必须位于模板数据根之外')
    # 每次一个独占子目录，再复用既有单图合成路径与同源算法。
    output.mkdir(parents=True, exist_ok=True)
    run = Path(tempfile.mkdtemp(prefix=args.request_id + '-', dir=output))
    summary = cli.process([str(source)], [args.template_key], str(run), args.format,
                          fit=args.fit, realism_enabled=not args.no_realism,
                          realism_strength=args.realism_strength, realism_strength_explicit=True,
                          json_result=True, output_width=args.output_width, diversify=args.diversify)
    paths = [p for folder in summary['output_dirs'] for p in Path(folder).rglob('*') if p.is_file()]
    if summary['processed'] != 1 or len(paths) != 1:
        raise RuntimeError('合成未返回唯一成品')
    if paths[0].resolve() in (source, Path(tpl['background_path'])):
        raise RuntimeError('成品与输入重叠')
    if paths[0].is_symlink() or not paths[0].resolve().is_relative_to(run):
        raise RuntimeError('成品路径越界')
    return {'template_key': args.template_key, 'output_dir': str(run), 'artifacts': [artifact(paths[0])]}


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    receipt = {'protocol': PROTOCOL, 'request_id': None, 'command': None,
               'ok': False, 'exit_code': 1, 'data': None, 'error': None}
    result = None
    try:
        initial = Parser(add_help=False, allow_abbrev=False)
        initial.add_argument('--result', required=True)
        initial.add_argument('--request-id', required=True)
        initial.add_argument('--data-root', required=True)
        known, _ = initial.parse_known_args(argv)
        receipt['request_id'] = known.request_id
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,79}', known.request_id):
            raise ValueError('request-id 无效')
        root = independent_root(known.data_root)
        candidate = writable(known.result)
        import cli
        if candidate.is_relative_to(root) or candidate.is_relative_to(Path(cli.get_data_dir()).resolve()):
            raise ValueError('回执必须位于模板数据根和融景旧数据根之外')
        candidate.parent.mkdir(parents=True, exist_ok=True)
        # 排他预留回执，拒绝已有文件、符号链接和并发重复请求。
        with candidate.open('x', encoding='utf-8'):
            pass
        result = candidate
        parser = Parser(allow_abbrev=False)
        parser.add_argument('--result', required=True)
        parser.add_argument('--request-id', required=True)
        parser.add_argument('--data-root', required=True)
        sub = parser.add_subparsers(dest='command', required=True, parser_class=Parser)
        sub.add_parser('list-templates', allow_abbrev=False)
        workspace = sub.add_parser('workspace', allow_abbrev=False)
        workspace.add_argument('--action', required=True, choices=['detect', 'preview', 'trash-template',
            'collage-template-list', 'collage-template-save', 'collage-template-trash', 'music-list',
            'music-import', 'music-content', 'office-backends', 'inspect-asset', 'office', 'collage', 'dewatermark',
            'video', 'page-video', 'ai-background', 'dewatermark-preview', 'page-video-preview',
            'backup-export', 'backup-preview', 'backup-apply', 'backup-finalize', 'backup-rollback',
            'cache-stats', 'cache-plan', 'cache-commit', 'activity-begin', 'activity-end', 'activity-renew'])
        workspace.add_argument('--payload', required=True)
        workspace.add_argument('--output', required=True)
        inspect = sub.add_parser('inspect-image', allow_abbrev=False)
        inspect.add_argument('--input', required=True)
        for command in ('create-template', 'update-template'):
            create = sub.add_parser(command, allow_abbrev=False)
            for flag in ('bg', 'name', 'category', 'points'):
                create.add_argument('--' + flag, required=True)
            create.add_argument('--template-type', choices=['screen', 'document_paper'], required=True)
            create.add_argument('--output-width', type=int, default=0)
            create.add_argument('--output-height', type=int, default=0)
            if command == 'update-template':
                create.add_argument('--template-key', required=True)
        process = sub.add_parser('process', allow_abbrev=False)
        for flag in ('input', 'template-key', 'output'):
            process.add_argument('--' + flag, required=True)
        process.add_argument('--format', choices=['PNG', 'JPEG'], default='PNG')
        process.add_argument('--fit', choices=['stretch', 'contain', 'cover'], default='stretch')
        process.add_argument('--no-realism', action='store_true')
        process.add_argument('--realism-strength', type=int, choices=range(101), default=70)
        process.add_argument('--output-width', type=int, choices=[0, 1920, 2560, 3840], default=0)
        process.add_argument('--diversify', choices=['none', 'low', 'medium', 'high'], default='none')
        args = parser.parse_args(argv)
        receipt['command'] = args.command
        root = writable(args.data_root)
        if result.is_relative_to(root):
            raise ValueError('回执必须位于模板数据根之外')
        from agent_tools.tuyan_archive import root_lock, ensure_ready
        write_actions = {'trash-template', 'collage-template-save', 'collage-template-trash', 'music-import',
                         'backup-apply', 'backup-finalize', 'backup-rollback', 'cache-commit'}
        exclusive = args.command in ('create-template', 'update-template') or (
            args.command == 'workspace' and args.action in write_actions)
        with root_lock(root, exclusive=exclusive):
            if not (args.command == 'workspace' and args.action in ('backup-finalize', 'backup-rollback', 'activity-end', 'activity-renew')):
                ensure_ready(root)
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                receipt['data'] = execute(args)
        receipt.update(ok=True, exit_code=0)
    except (Exception, SystemExit) as exc:
        receipt['error'] = {'type': type(exc).__name__, 'message': str(exc)}
    if result is not None:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=result.parent,
                                         prefix='.tuyan-result-', delete=False) as stream:
            json.dump(receipt, stream, ensure_ascii=False, indent=2, allow_nan=False)
            staged = stream.name
        os.replace(staged, result)
    print(json.dumps(receipt, ensure_ascii=False, allow_nan=False))
    return receipt['exit_code']


if __name__ == '__main__':
    raise SystemExit(main())
