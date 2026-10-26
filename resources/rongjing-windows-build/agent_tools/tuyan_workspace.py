"""图言六页的固定动作适配；算法继续调用融景现有 core。"""
import hashlib
import importlib.util
import json
import math
import os
import re
from pathlib import Path
import sys
import uuid

from agent_tools.tuyan_worker import artifact, safe_name, template_data, template_lock, validate_points, writable


def capabilities():
    has = lambda name: importlib.util.find_spec(name) is not None
    return {'autoDetect': has('cv2'), 'templatePreview': True, 'deleteTemplate': True,
            'collage': True, 'collageBackground': True, 'collageTemplates': True, 'diversify': True, 'dewatermark': True,
            'office': has('fitz'), 'video': has('av'), 'pageVideo': has('av'),
            'bgm': has('av'), 'aiBackground': has('openai'), 'backup': True, 'restore': True,
            'cacheStats': True, 'manualCacheCleanup': True, 'dewatermarkPreview': True, 'pageVideoPreview': has('av')}


def _integer(value, low, high, label):
    if type(value) is not int or not low <= value <= high:
        raise ValueError(label + '无效')
    return value


def _number(value, low, high, label):
    if type(value) not in (float, int) or not math.isfinite(value) or not low <= value <= high:
        raise ValueError(label + '无效')
    return value


def _uploaded(root, identifier):
    safe_name(identifier)
    path = writable(str(root / 'uploads' / identifier))
    if path.parent != root / 'uploads' or not path.is_file():
        raise ValueError('背景图片不存在')
    return path


def _sources(payload):
    source_root = writable(payload['source_root'])
    paths = payload.get('sources', [])
    if not isinstance(paths, list) or len(paths) > 500:
        raise ValueError('来源数量无效')
    result = []
    for value in paths:
        path = writable(value)
        if not path.is_file() or not path.is_relative_to(source_root) or path == source_root:
            raise ValueError('来源文件不属于本次任务')
        result.append(path)
    return result


def _background(root, payload):
    if bool(payload.get('backgroundId')) == bool(payload.get('templateKey')):
        raise ValueError('请提供单个背景或模板')
    if payload.get('backgroundId'):
        return _uploaded(root, payload['backgroundId'])
    key = safe_name(payload['templateKey'])
    return Path(template_data(root / 'templates' / (key + '.json'), root)['background_path'])


def media_artifact(path):
    path = writable(str(path))
    if path.suffix.lower() in ('.png', '.jpg', '.jpeg'):
        return dict(artifact(path), kind='image')
    if path.suffix.lower() != '.mp4':
        raise ValueError('返回了不支持的成品格式')
    import av
    with av.open(str(path)) as container:
        if not container.streams.video:
            raise ValueError('视频成品没有画面')
        stream = container.streams.video[0]
        frame = next(container.decode(stream), None)
        if frame is None:
            raise ValueError('视频成品无法解码')
        width, height = frame.width, frame.height
    return {'path': str(path), 'kind': 'video', 'width': width, 'height': height,
            'sha256': _digest(path)}


def _digest(path):
    result = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(block)
    return result.hexdigest()


def _collage(value):
    from models.collage_model import CollageTemplate
    from core.collage_processor import _validate_collage_args
    if not isinstance(value, dict):
        raise ValueError('拼图参数无效')
    name = safe_name(value.get('name', '拼图'))
    layout = value.get('layout')
    rows = _integer(value.get('rows'), 1, 4, '行数')
    cols = _integer(value.get('cols'), 1, 6, '列数')
    gap = _integer(value.get('gap'), 0, 200, '间距')
    padding = _integer(value.get('padding'), 0, 40, '边距')
    width = _integer(value.get('outputWidth'), 100, 8000, '输出宽度')
    height = _integer(value.get('outputHeight'), 0, 8000, '输出高度')
    ratio = _number(value.get('cellAspectRatio'), 0, 10, '单元格比例')
    count = _integer(value.get('outputCount', 0), 0, 100, '输出张数')
    _validate_collage_args(layout, rows, cols, gap, padding)
    from PIL import ImageColor
    color = value.get('backgroundColor')
    ImageColor.getrgb(color)
    # 在载入真实图片前按最坏单元格比例限制画布分配。
    if height and width * height > 40_000_000:
        raise ValueError('拼图画布过大，请降低分辨率或调整比例')
    return CollageTemplate(name, layout, rows, cols, gap, padding, color, ratio, width, height, count)


def _collage_dto(t):
    return dict(name=t.name, layout=t.layout, rows=t.rows, cols=t.cols, gap=t.gap,
                padding=t.padding, backgroundColor=t.background_color,
                cellAspectRatio=t.cell_aspect_ratio, outputWidth=t.output_width,
                outputHeight=t.output_height, outputCount=t.output_count)


def _soft_move(root, source):
    source = writable(str(source))
    target = root / 'trash' / uuid.uuid4().hex
    writable(str(target))
    target.mkdir(parents=True)
    os.rename(source, target / source.name)


def _runner(runner):
    outcome = []
    runner.finished.connect(lambda success, message: outcome.append((success, message)))
    runner.progress.connect(lambda done, total, message: print(json.dumps({
        'event': 'progress', 'done': done, 'total': total}, allow_nan=False),
        file=sys.__stdout__, flush=True))
    runner.run()
    if not outcome or not outcome[-1][0]:
        raise RuntimeError('处理未完成，请检查素材、依赖和任务参数')


def execute(action, payload, root, output, secrets=None):
    from PIL import Image
    sys._tuyan_headless = True
    sys._tuyan_data_root = str(root)
    if not isinstance(payload, dict):
        raise ValueError('动作参数无效')
    if action.startswith(('backup-', 'cache-', 'activity-')):
        from agent_tools.tuyan_archive import execute as manage
        return manage(action, payload, root)
    if action in ('dewatermark-preview', 'page-video-preview'):
        return execute_preview(action, payload, root, output)
    if action == 'detect':
        from core.screen_detector import detect_screen_points, detect_paper_points
        source = _background(root, payload)
        with Image.open(source) as image:
            image.load()
            points = detect_paper_points(image) if payload.get('templateType') == 'document_paper' else detect_screen_points(image)
            if not points:
                raise ValueError('未找到可靠的四角，请手工标记')
            points = validate_points(points, *image.size)
            return {'points': points, 'width': image.width, 'height': image.height}
    if action == 'trash-template':
        key = safe_name(payload['key'])
        if payload.get('confirm') is not True or payload.get('expectedKey') != key:
            raise ValueError('请确认要移除的单个模板')
        with template_lock(root / 'templates'):
            template_data(root / 'templates' / (key + '.json'), root)
            _soft_move(root, root / 'templates' / (key + '.json'))
        return {'ok': True}
    if action.startswith('collage-template-'):
        from models.collage_model import CollageManager
        folder = root / 'collages'
        writable(str(folder))
        manager = CollageManager(str(folder))
        if action == 'collage-template-list':
            # 严格读取，避免原 GUI 容错读取把损坏模板静默跳过。
            templates = []
            for file in sorted(folder.glob('*.json')):
                writable(str(file))
                templates.append(_collage_dto(_collage(json.loads(file.read_text()))))
            return {'templates': templates}
        name = safe_name(payload['name'])
        with template_lock(folder):
            if action == 'collage-template-save':
                template = _collage(payload['template'])
                if template.name != name:
                    raise ValueError('拼图模板名称不一致')
                destination = writable(str(folder / (name + '.json')))
                temporary = folder / (uuid.uuid4().hex + '.stage')
                temporary.write_text(json.dumps(_collage_dto(template), ensure_ascii=False))
                os.replace(temporary, destination)
            elif action == 'collage-template-trash':
                if payload.get('confirm') is not True or payload.get('expectedKey') != name:
                    raise ValueError('请确认要移除的单个拼图模板')
                source = folder / (name + '.json')
                if not source.is_file():
                    raise ValueError('拼图模板不存在')
                _soft_move(root, source)
            else:
                raise ValueError('未知拼图模板操作')
        return {'ok': True}
    if action in ('music-list', 'music-import', 'music-content'):
        from core.music_library import MusicLibrary
        music_root = writable(str(root / 'music'))
        library = MusicLibrary(music_root)
        if action == 'music-content':
            tracks = library.resolve_tracks([payload['id']])
            return {'path': tracks[0]['path']}
        if action == 'music-import':
            sources = _sources(payload)
            if len(sources) != 1:
                raise ValueError('请选择单个音乐或视频文件')
            if sources[0].suffix.lower() in ('.mp4', '.mov', '.mkv', '.avi', '.m4v', '.webm'):
                library.import_video(sources[0])
            else:
                library.import_audio(sources[0])
        return {'tracks': [{'id': t['id'], 'name': t['display_name'], 'duration': t['duration']}
                           for t in library.list()]}
    if action == 'office-backends':
        from core.document_exporter import detect_backends
        return {'backends': detect_backends()}
    if action == 'inspect-asset':
        paths = _sources(payload)
        if len(paths) != 1:
            raise ValueError('请选择单个文件')
        source = paths[0]
        kind = payload.get('kind')
        if kind == 'office':
            suffix = source.suffix.lower()
            if suffix not in ('.pptx', '.docx', '.ppt', '.doc'):
                raise ValueError('请选择 PPT 或 Word 文件')
            with source.open('rb') as stream:
                magic = stream.read(8)
            if suffix in ('.ppt', '.doc'):
                if magic != b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1':
                    raise ValueError('Office 文件内容与格式不一致')
            else:
                import zipfile
                with zipfile.ZipFile(source) as archive:
                    entries = archive.infolist()
                    if len(entries) > 50000 or sum(e.file_size for e in entries) > 1024**3:
                        raise ValueError('Office 文件展开体积过大')
                    expected = 'ppt/presentation.xml' if suffix == '.pptx' else 'word/document.xml'
                    if expected not in archive.namelist():
                        raise ValueError('Office 文件内容与格式不一致')
        elif kind in ('video', 'audio'):
            import av
            with av.open(str(source)) as container:
                streams = container.streams.video if kind == 'video' else container.streams.audio
                if not streams or next(container.decode(streams[0]), None) is None:
                    raise ValueError('媒体文件无法解码或没有所需轨道')
                if kind == 'video' and streams[0].width * streams[0].height > 40_000_000:
                    raise ValueError('视频分辨率过大')
                if container.duration and container.duration / av.time_base > 7200:
                    raise ValueError('单个媒体文件最长两小时')
        else:
            raise ValueError('素材类型无效')
        return {'ok': True}
    output = writable(str(output))
    output.mkdir(parents=True, exist_ok=True)
    if action == 'preview':
        from core.image_processor import embed_image_pil, embed_document_paper_pil, fit_source_to_quad
        with Image.open(_background(root, payload)) as bg, Image.open(_uploaded(root, payload['sourceBackgroundId'])) as source:
            points = validate_points(payload['points'], *bg.size)
            fit = payload.get('fit', 'contain')
            if fit not in ('contain', 'cover', 'stretch'):
                raise ValueError('适配模式无效')
            if fit != 'stretch':
                source = fit_source_to_quad(source, points, mode=fit)
            result = embed_document_paper_pil(source, bg, points, 'paper') if payload.get('templateType') == 'document_paper' else embed_image_pil(source, bg, points)
            result.save(output / 'preview.png')
    elif action == 'ai-background':
        from core.ai_background import AIConfig, generate_backgrounds
        from core.bg_prompt import build_prompt
        config = (secrets or {}).get('image', {})
        if not config.get('apiKey'):
            raise ValueError('请先在设置中连接出图服务')
        count = _integer(payload.get('count'), 1, 8, '生成张数')
        ratio = payload.get('aspectRatio')
        if ratio not in ('1:1', '16:9', '9:16', '4:3', '3:4'):
            raise ValueError('图片比例无效')
        prompt = build_prompt(payload['target'], payload['device'], payload['scene'], payload['greenscreen'],
                              decor=payload['decor'], light=payload['light'], angle=payload['angle'], extra=payload['extra'])
        try:
            images = generate_backgrounds(AIConfig(config['apiKey'], config['baseUrl'], config['model']), prompt, count, ratio)
        except Exception:
            raise ValueError('出图服务调用失败，请检查设置、余额与网络后重试') from None
        if len(images) != count:
            raise RuntimeError('出图服务未返回完整数量，请检查服务响应')
        for index, image in enumerate(images):
            if image.width * image.height > 40_000_000:
                raise ValueError('服务返回图片过大')
            image.save(output / (str(index) + '.png'))
    else:
        sources = _sources(payload)
        if not sources:
            raise ValueError('请选择来源文件')
        if action == 'office':
            from core.document_exporter import export_material
            max_pages = _integer(payload.get('maxPages'), 1, 500, '每文件最多页数')
            for source in sources:
                summary = export_material(document_type=payload['documentType'], input_path=source,
                                          output_dir=output, max_pages=max_pages, backend=payload.get('backend', 'auto'))
                if summary.failed_count or not summary.success_count:
                    raise RuntimeError('资料转换失败，请检查转换程序与文件')
        elif action == 'dewatermark':
            from core.dewatermark import dewatermark_image, _prepare_for_save
            fmt = payload.get('format')
            if fmt not in ('PNG', 'JPEG'):
                raise ValueError('图片格式无效')
            for index, source in enumerate(sources):
                with Image.open(source) as image:
                    result = dewatermark_image(image, payload['strength'])
                result = _prepare_for_save(result, fmt)
                result.save(output / (str(index) + ('.png' if fmt == 'PNG' else '.jpg')), fmt)
        elif action == 'collage':
            from core.collage_batch_runner import CollageBatchRunner
            from core.diversifier import DiversifyConfig
            value = payload['template']
            template = _collage(dict(value, name=value.get('name') or '拼图') if isinstance(value, dict) else value)
            blur = _integer(payload.get('backgroundBlur', 0), 0, 50, '背景模糊')
            background_id = payload.get('backgroundId')
            if background_id is not None and (not isinstance(background_id, str) or not re.fullmatch(r'[a-f0-9-]+\.(png|jpg)', background_id)):
                raise ValueError('背景图片标识无效')
            background = _uploaded(root, background_id) if background_id is not None else None
            diversify = payload.get('diversify', 'none')
            config = None if diversify == 'none' else DiversifyConfig.preset(diversify)
            _runner(CollageBatchRunner([str(p) for p in sources], template, str(output),
                                      output_format=payload['format'], total_output_images=template.output_count,
                                      diversify_config=config, background_image_path=str(background) if background else None,
                                      background_blur=blur))
        elif action in ('video', 'page-video'):
            from models.template_model import Template
            from core.batch_runner import VideoRunner
            from core.render_geometry import scaled_size_for_width
            templates = []
            for key in payload['templateKeys']:
                safe_name(key)
                data = template_data(root / 'templates' / (key + '.json'), root)
                template = Template.from_dict(data)
                template.storage_key = key
                # VideoRunner 接收独立任务模板，不改存储模板。
                width = _integer(payload.get('maxWidth', 0), 0, 3840, '输出宽度')
                if width:
                    size = scaled_size_for_width(template.output_size or (data['background']['width'], data['background']['height']), width)
                    if size[0] * size[1] > 40_000_000:
                        raise ValueError('输出尺寸过大')
                    template.output_width, template.output_height = size
                templates.append(template)
            if not templates:
                raise ValueError('请选择模板')
            realism = payload.get('realismEnabled', True)
            strength = _integer(payload.get('realismStrength', 70), 0, 100, '实拍强度')
            if action == 'video':
                _runner(VideoRunner([(str(p), templates) for p in sources], str(output), realism_enabled=realism, realism_strength=strength))
            else:
                from core.page_video_runner import ImageSequenceVideoRunner
                from core.music_library import MusicLibrary
                hold = _number(payload.get('holdSeconds'), 0.1, 60, '停留时长')
                turn = _number(payload.get('turnSeconds'), 0.1, 5, '翻页时长')
                fps = _integer(payload.get('fps'), 1, 60, '帧率')
                if len(sources) * (hold + turn) > 7200:
                    raise ValueError('视频预计时长超过两小时')
                _runner(ImageSequenceVideoRunner([('页面', [str(p) for p in sources], templates)], str(output),
                        hold_seconds=hold, turn_seconds=turn, fps=fps, realism_enabled=realism,
                        realism_strength=strength, output_width=payload.get('maxWidth', 0),
                        direction=payload.get('direction', 'right_to_left'), page_curl_work_root=str(output / 'curl'),
                        music_library=MusicLibrary(root / 'music'), music_mode=payload.get('musicMode', 'none'),
                        music_selected_ids=payload.get('musicIds', []), music_volume=_integer(payload.get('musicVolume', 35), 0, 100, '配乐音量')))
        else:
            raise ValueError('未知处理动作')
    paths = sorted(p for p in output.rglob('*') if p.is_file() and p.suffix.lower() in ('.png', '.jpg', '.jpeg', '.mp4') and 'curl' not in p.relative_to(output).parts)
    if not paths or len(paths) > 500:
        raise RuntimeError('处理未返回有效数量的成品')
    for path in paths:
        writable(str(path))
        if not path.is_relative_to(output):
            raise ValueError('成品路径越界')
    return {'output_dir': str(output), 'artifacts': [media_artifact(p) for p in paths]}


def execute_preview(action, payload, root, output):
    import re
    from PIL import Image
    from agent_tools.tuyan_worker import writable, template_data, safe_name
    from agent_tools.tuyan_workspace import _sources, _integer, _runner, media_artifact
    sys._tuyan_headless = True
    sys._tuyan_data_root = str(root)
    output = writable(str(output))
    output.mkdir(parents=True, exist_ok=True)
    sources = _sources(payload)
    expected = 1 if action == 'dewatermark-preview' else 2
    if action not in ('dewatermark-preview', 'page-video-preview') or len(sources) != expected:
        raise ValueError('预览需要单图或两张有效页面')
    for source in sources:
        with Image.open(source) as image:
            if image.format not in ('PNG', 'JPEG') or image.width * image.height > 40_000_000:
                raise ValueError('预览仅支持四千万像素以内的页面图片')
            image.load()
    if action == 'dewatermark-preview':
        from core.dewatermark import dewatermark_image, _prepare_for_save
        strength = payload.get('strength')
        if strength not in ('low', 'medium', 'high'):
            raise ValueError('去水印预览强度无效')
        with Image.open(sources[0]) as image:
            original = image.copy()
        _prepare_for_save(original.copy(), 'PNG').save(output / 'original.png', 'PNG')
        result = dewatermark_image(original.copy(), strength)
        _prepare_for_save(result, 'PNG').save(output / 'preview.png', 'PNG')
        paths = [output / 'original.png', output / 'preview.png']
    else:
        from models.template_model import Template
        from core.page_video_runner import ImageSequenceVideoRunner
        from core.music_library import MusicLibrary
        keys = payload.get('templateKeys')
        if not isinstance(keys, list) or not 1 <= len(keys) <= 100:
            raise ValueError('请选择场景模板')
        selected = None
        for key in keys:
            data = template_data(root / 'templates' / (safe_name(key) + '.json'), root)
            if data['template_type'] == 'screen':
                selected = Template.from_dict(data)
                selected.storage_key = key
                break
        if selected is None:
            raise ValueError('快速翻页预览需要屏幕类模板')
        realism = payload.get('realismEnabled')
        if type(realism) is not bool:
            raise ValueError('实拍开关无效')
        strength = _integer(payload.get('realismStrength'), 0, 100, '实拍强度')
        direction = payload.get('direction')
        mode, ids = payload.get('musicMode'), payload.get('musicIds')
        if (direction not in ('right_to_left', 'left_to_right') or mode not in ('none', 'fixed', 'random')
                or not isinstance(ids, list) or len(ids) > 100
                or any(not isinstance(key, str) or not re.fullmatch(r'[a-f0-9]{64}', key) for key in ids)):
            raise ValueError('翻页方向或配乐参数无效')
        volume = _integer(payload.get('musicVolume'), 0, 100, '配乐音量')
        file = output / 'preview.mp4'
        runner = ImageSequenceVideoRunner([('快速预览', [str(source) for source in sources], [selected])], str(output),
                hold_seconds=0.5, turn_seconds=0.7, fps=15, output_width=960, output_path=str(file),
                realism_enabled=realism, realism_strength=strength, direction=direction,
                page_curl_work_root=str(output / 'curl'), music_library=MusicLibrary(root / 'music'),
                music_mode=mode, music_selected_ids=ids, music_volume=volume)
        _runner(runner)
        paths = [file]
    return {'output_dir': str(output), 'artifacts': [media_artifact(file) for file in paths]}
