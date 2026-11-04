"""Bounded draw-v2 adapter: semantic illustration parts, real stroke maps, no network or project code."""
import json
import math
import os
import re
from pathlib import Path
import subprocess
import sys
from functools import lru_cache
packages = os.environ.get('VIDEO_PYTHON_PACKAGES')
if packages:
    sys.path.insert(0, packages)
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageColor

os.environ['PYTHONDONTWRITEBYTECODE'] = '1'
os.environ['HANDDRAW_HANZI_FETCH'] = '0'
RESOURCE = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(RESOURCE / 'vendor/video/handdraw/scripts'))
import stroke_assets
import illustration_layers
from hand_assets import prepare_hand
from video_renderer import asset_tip
from handdraw_notebook import Notebook, rect, number

manifest, output, duration = Path(sys.argv[1]), Path(sys.argv[2]), float(sys.argv[3])
closing_marks = sys.argv[4]
p = json.loads(manifest.read_text())
p['captions'] = json.load(sys.stdin)
base = manifest.parent
width, height, fps = p['width'], p['height'], p['fps']
font = base / p['captionFont'] if p.get('captionFont') else RESOURCE / 'vendor/video/stickman/assets/fonts/NotoSans.ttf'
layout = p.get('layout', {})
if not isinstance(layout, dict):
    raise ValueError('Invalid handdraw layout')
caption_size = layout.get('captionSize', round(width / 30))
caption_baseline = layout.get('captionBaseline', height - 24)
label_bottom = layout.get('labelBottom', height * .82)
if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in (caption_size, caption_baseline, label_bottom)) or not (12 if 'captionSize' in layout else 1) <= caption_size <= 96 or not height * .7 <= caption_baseline <= height - 8 or not height * .6 <= label_bottom <= caption_baseline - caption_size:
    raise ValueError('Invalid handdraw layout dimensions')
caption_font = ImageFont.truetype(str(font), round(caption_size))
caption_anchor = 'ms' if 'captionBaseline' in layout else 'mb'

@lru_cache(maxsize=512)
def caption_layout(text):
    def fits(line):
        return caption_font.getlength(line) <= width * .9

    lines = text.split('\n')
    if all(fits(line) for line in lines):
        return lines
    if len(lines) == 1:
        candidates = []
        for index in range(1, len(text)):
            left, right = text[:index].rstrip(), text[index:].lstrip()
            if not left or not right or right[0] in closing_marks or not (fits(left) and fits(right)):
                continue
            balance = abs(caption_font.getlength(left) - caption_font.getlength(right))
            if left[-1] not in closing_marks:
                balance += width * .35
            candidates.append((balance, left, right))
        if candidates:
            _, left, right = min(candidates)
            return [left, right]
    raise ValueError('字幕超过两行或宽度不足，请拆句')

def draw_caption(image, text):
    lines = caption_layout(text)
    draw = ImageDraw.Draw(image)
    points = [(width / 2, caption_baseline - (len(lines) - i - 1) * caption_size * 1.2) for i in range(len(lines))]
    boxes = [draw.textbbox(point, line, font=caption_font, anchor=caption_anchor) for point, line in zip(points, lines)]
    x0 = max(0, math.floor(min(box[0] for box in boxes) - caption_size * .45))
    y0 = max(0, math.floor(min(box[1] for box in boxes) - caption_size * .23))
    x1 = min(width, math.ceil(max(box[2] for box in boxes) + caption_size * .45))
    y1 = min(height, math.ceil(max(box[3] for box in boxes) + caption_size * .23))
    sample = np.asarray(image.crop((x0, y0, x1, y1)).resize((24, 6)).convert('RGB'))
    luma = sample @ np.array([.2126, .7152, .0722])
    if luma.max() <= 104 and luma.max() - luma.min() <= 36:
        top = max(0, y0 - round(caption_size))
        fade = Image.new('RGBA', (width, height - top))
        alpha = Image.fromarray(np.linspace(0, 87, height - top, dtype=np.uint8).reshape(-1, 1))
        fade.putalpha(alpha.resize(fade.size))
        image.alpha_composite(fade, (0, top))
    else:
        pill = Image.new('RGBA', (x1 - x0, y1 - y0))
        ImageDraw.Draw(pill).rounded_rectangle((0, 0, pill.width - 1, pill.height - 1), radius=round(caption_size * .22), fill=(32, 34, 41, 168))
        image.alpha_composite(pill, (x0, y0))
    for point, line in zip(points, lines):
        draw.text(point, line, font=caption_font, fill='white', anchor=caption_anchor)

labels = p.get('labels', [])
if not isinstance(labels, list) or len(labels) > 100:
    raise ValueError('Handdraw supports at most 100 text labels')
prepared_labels = []
for label in labels:
    if not isinstance(label, dict):
        raise ValueError('Invalid handdraw text label')
    if any(not isinstance(label.get(k), (int, float)) or isinstance(label[k], bool) or not math.isfinite(label[k]) for k in ('start', 'end', 'x', 'y', 'size')):
        raise ValueError('Invalid handdraw label timing or position')
    text = label.get('text')
    if not isinstance(text, str) or not text.strip() or len(text) > 80 or any(ord(c) < 32 for c in text) or not isinstance(label.get('color'), str) or not re.fullmatch(r'#[0-9a-fA-F]{6}', label['color']):
        raise ValueError('Handdraw labels require bounded single-line plain text and hex color')
    if not 0 <= label['start'] < label['end'] or not 12 <= label['size'] <= 96:
        raise ValueError('Invalid handdraw label timing or size')
    if label['start'] >= duration:
        continue
    if label['end'] > duration + .001:
        raise ValueError('Preview must include complete handdraw labels')
    label_font = ImageFont.truetype(str(font), round(label['size']))
    anchor = label.get('anchor', 'lt')
    if anchor not in ('lt', 'ls', 'ms') or not isinstance(label.get('bold', False), bool):
        raise ValueError('Invalid handdraw label alignment or weight')
    if label.get('gradientEnd') is not None and not re.fullmatch(r'#[0-9a-fA-F]{6}', label['gradientEnd']):
        raise ValueError('Invalid emphasis gradient')
    bounds = ImageDraw.Draw(Image.new('RGB', (1, 1))).textbbox((label['x'], label['y']), text, font=label_font, anchor=anchor, stroke_width=1 if label.get('bold') else 0)
    if bounds[0] < 0 or bounds[1] < 0 or bounds[2] > width or bounds[3] > label_bottom:
        raise ValueError('Handdraw label exceeds the canvas or subtitle boundary')
    prepared_labels.append((label, label_font))
assets = output / 'draw-assets'
stroke_assets.configure_assets(assets, str(base / p.get('font', p['captionFont'])), 0, fps)
os.environ['HANDDRAW_ASSET_CACHE'] = str(assets / 'hanzi-cache')
notebook = Notebook(p.get('overlays', []), base, assets, width, height, duration)
actions = p.get('actions', [])
if not actions or len(actions) > 100:
    raise ValueError('Handdraw requires 1–100 semantic illustration actions')
prepared = []
contexts = []
titles = []
for index, action in enumerate(actions):
    start, end = action['start'], action['end']
    scene_end = action.get('sceneEnd', duration)
    if not isinstance(scene_end, (int, float)) or not math.isfinite(scene_end) or scene_end < end:
        raise ValueError('Invalid handdraw scene end')
    if not (0 <= start < end <= duration + .001):
        if start >= duration:
            continue
        raise ValueError('Drawing action must fit the preview; preview should include complete drawing actions')
    if scene_end > duration + .001:
        raise ValueError('Preview must include the complete handdraw scene')
    if action.get('settleFrame') is not None:
        rect(action['settleFrame'])
        number(action.get('settleEnd'), end + .001, scene_end)
        action = dict(action, settleStart=end)
    if action.get('title'):
        title = str(action['title'])
        if len(title) > 20:
            raise ValueError('Handwritten scene title must fit twenty characters')
        title_name = f'title-{index:03d}'
        title_metadata = stroke_assets.build_text(title_name, title, round(width / 27), color='#253841')
        handwriting = title_metadata['handwriting']
        if handwriting.get('mode') != 'stroke_order' or handwriting.get('compressed'):
            raise ValueError('Scene title requires available uncompressed stroke-order handwriting')
        title_seconds = float(handwriting['seconds'])
        if start + title_seconds >= end:
            raise ValueError('Narration window is too short for the handwritten title and illustration')
        titles.append({'metadata': title_metadata, 'pixels': np.asarray(Image.open(assets / (title_name + '.png')).convert('RGBA')),
                       'reveal': np.load(assets / (title_name + '.npz'))['reveal'], 'start': start,
                       'end': start + title_seconds, 'sceneEnd': scene_end, 'x': round(width * .055), 'y': round(height * .035)})
        start += title_seconds
    if not action.get('parts'):
        raise ValueError('Semantic drawing parts are required; a brush reveal is not substituted')
    for key in ('x', 'y', 'w', 'h'):
        value = action[key]
        if not isinstance(value, (int, float)) or not math.isfinite(value) or abs(value) > 3840:
            raise ValueError('Invalid drawing dimensions')
    if action['w'] <= 0 or action['h'] <= 0:
        raise ValueError('Positive illustration dimensions required')
    name = f'action-{index:03d}'
    if action.get('context'):
        context=action['context'];r=context['crop']
        if not all(isinstance(r.get(k),(int,float)) and math.isfinite(r[k]) for k in ('x','y','w','h')) or r['x']<0 or r['y']<0 or r['w']<=0 or r['h']<=0 or r['x']+r['w']>1.000001 or r['y']+r['h']>1.000001:
            raise ValueError('Invalid context crop')
        if not all(isinstance(context.get(k),(int,float)) and math.isfinite(context[k]) for k in ('x','y','w','h')) or context['x']<0 or context['y']<0 or context['w']<=0 or context['h']<=0 or context['x']+context['w']>width or context['y']+context['h']>height*.82:
            raise ValueError('Invalid context display bounds')
        context_path=(base/context.get('path',action['path'])).resolve()
        try:
            context_path.relative_to(base.resolve())
        except ValueError:
            raise ValueError('Context image escapes the video project')
        if not context_path.is_file():
            raise ValueError('Context image must be a project-owned file')
        original=Image.open(context_path).convert('RGBA')
        crop=original.crop((round(r['x']*original.width),round(r['y']*original.height),round((r['x']+r['w'])*original.width),round((r['y']+r['h'])*original.height)))
        scale=min(context['w']/crop.width,context['h']/crop.height)
        crop=crop.resize((max(1,round(crop.width*scale)),max(1,round(crop.height*scale))),Image.Resampling.LANCZOS)
        contexts.append((action,crop,round(context['x']+(context['w']-crop.width)/2),round(context['y']+(context['h']-crop.height)/2)))
    source_path = base / action['path']
    if action.get('crop'):
        r = action['crop']
        if not all(isinstance(r.get(k), (int, float)) and math.isfinite(r[k]) for k in ('x', 'y', 'w', 'h')) or r['x'] < 0 or r['y'] < 0 or r['w'] <= 0 or r['h'] <= 0 or r['x'] + r['w'] > 1.000001 or r['y'] + r['h'] > 1.000001:
            raise ValueError('Invalid source crop')
        original = Image.open(source_path).convert('RGBA')
        source_path = output / f'{name}-source-crop.png'
        cropped=original.crop((round(r['x'] * original.width), round(r['y'] * original.height), round((r['x'] + r['w']) * original.width), round((r['y'] + r['h']) * original.height)))
        if action.get('polygon') is not None:
            polygon=action['polygon']
            if not isinstance(polygon,list) or not 3<=len(polygon)<=100 or any(not isinstance(point,list) or len(point)!=2 or any(not isinstance(n,(int,float)) or isinstance(n,bool) or not math.isfinite(n) or not 0<=n<=1 for n in point) for point in polygon):
                raise ValueError('Invalid semantic crop polygon')
            mask=Image.new('L',cropped.size)
            ImageDraw.Draw(mask).polygon([(round(x*cropped.width),round(y*cropped.height)) for x,y in polygon],fill=255)
            cropped.putalpha(Image.fromarray(np.minimum(np.asarray(cropped.getchannel('A')),np.asarray(mask))))
        paper_source=Image.new('RGBA',cropped.size,'white')
        paper_source.alpha_composite(cropped)
        paper_source.convert('RGB').save(source_path)
    outline_mask = None
    if action.get('outlineMask') is not None:
        if not isinstance(action['outlineMask'], str) or action.get('crop'):
            raise ValueError('Outline mask requires an uncropped project image')
        outline_mask = (base / action['outlineMask']).resolve()
        try:
            outline_mask.relative_to(base.resolve())
        except ValueError:
            raise ValueError('Outline mask escapes the video project')
        if not outline_mask.is_file():
            raise ValueError('Outline mask must be a project-owned file')
    drawing_speed = action.get('drawingSpeed', 1.)
    if isinstance(drawing_speed, bool) or not isinstance(drawing_speed, (int, float)) or not math.isfinite(drawing_speed) or not .25 <= drawing_speed <= 4:
        raise ValueError('Drawing speed must be within 0.25..4')
    playback_rate = action.get('drawingPlaybackRate', 1.)
    if isinstance(playback_rate, bool) or not isinstance(playback_rate, (int, float)) or not math.isfinite(playback_rate) or not 1 <= playback_rate <= 8:
        raise ValueError('Drawing playback rate must be within 1..8')
    drawing_window = (end - start) * playback_rate
    metadata = stroke_assets.build_illustration(name, source_path, int(action['w']), int(action['h']), parts=action['parts'], outline_mask_path=outline_mask, seconds=drawing_window, drawing={'speed': drawing_speed})
    if metadata['engine'] != 'draw-v2':
        raise ValueError('Expected real draw-v2 strokes')
    if metadata['drawability']['minimum_seconds'] > drawing_window:
        raise ValueError('Drawing window is too short for the measured stroke complexity')
    if metadata.get('time_compression', 1) > 1.001:
        raise ValueError('Illustration cannot be compressed to fit the narration window')
    action = dict(action, drawingSpeed=drawing_speed, drawingPlaybackRate=playback_rate, start=start, end=start + metadata['seconds'] / playback_rate, x=action['x'] + (action['w'] - metadata['width']) / 2,
                  y=action['y'] + (action['h'] - metadata['height']) / 2)
    original = stroke_assets.prepare_artwork(source_path, int(action['w']), int(action['h']))['pixels']
    layers = illustration_layers.load(assets, name)
    if outline_mask is not None:
        layers['clean_outline'] = stroke_assets.prepare_artwork(source_path, int(action['w']), int(action['h']), outline_mask_path=outline_mask)['outline'].astype(np.float32)
    prepared.append((action, metadata, layers, Image.fromarray(original)))
if not prepared:
    raise ValueError('No drawing actions in preview')
paper = layout.get('paperColor', '#fdfcf7')
if not isinstance(paper, str) or not re.fullmatch(r'#[0-9a-fA-F]{6}', paper) or not isinstance(layout.get('paperGrain', False), bool):
    raise ValueError('Invalid handdraw paper style')
paper_frame = Image.new('RGBA', (width, height), paper)
if layout.get('paperGrain'):
    grain = np.random.default_rng(20261026).integers(-1, 2, (height, width, 1), dtype=np.int16)
    pixels = np.asarray(paper_frame).copy()
    pixels[:, :, :3] = np.clip(pixels[:, :, :3].astype(np.int16) + grain, 0, 255).astype('uint8')
    paper_frame = Image.fromarray(pixels)
if layout:
    ImageDraw.Draw(paper_frame).line((width * .07, caption_baseline - 56, width * .93, caption_baseline - 56), fill='#ddd6c9', width=1)
hand, nib = None, [0, 0]
hand_calibration = None
if p.get('hand'):
    calibrated = prepare_hand(dict(p['hand'], source=str(base / p['hand']['path'])), base, output, height, str(font), 0)
    source = Image.open(calibrated['source']).convert('RGBA')
    forearm_to_edge = p['hand'].get('forearmToEdge', False)
    if not isinstance(forearm_to_edge, bool):
        raise ValueError('forearmToEdge must be boolean')
    # Custom long sleeves retain the calibrated off-canvas cut edge.
    scale = calibrated['scale'] if forearm_to_edge else min(calibrated['scale'], height * .32 / source.height)
    hand = source.resize((max(1, round(source.width * scale)), max(1, round(source.height * scale))), Image.Resampling.LANCZOS)
    nib = [v * scale for v in calibrated['nib']]
    hand_calibration = {'sourceSize': list(source.size), 'scale': scale, 'nib': nib, 'forearmToEdge': forearm_to_edge, 'bottomAtTipZero': (source.height - calibrated['nib'][1]) * scale}
def notebook_pen(image, x, y, opacity):
    if hand is None:
        return
    tool = Image.new('RGBA', (width, height))
    tool.alpha_composite(hand, (round(x-nib[0]), round(y-nib[1])))
    alpha = np.asarray(tool.getchannel('A')).astype(float)
    fade = np.clip((height*.81-np.arange(height))/(height*.04), 0, 1)
    tool.putalpha(Image.fromarray((alpha*fade[:, None]*opacity).astype('uint8')))
    image.alpha_composite(tool)

def frame(t):
    image = paper_frame.copy()
    for title in titles:
        if not title['start'] <= t < title['sceneEnd']:
            continue
        progress = min(1., max(0., (t - title['start']) / (title['end'] - title['start'])))
        pixels = title['pixels'].copy()
        pixels[:, :, 3] = np.rint(pixels[:, :, 3] * np.clip((progress - title['reveal']) * 250, 0, 1)).astype('uint8')
        image.alpha_composite(Image.fromarray(pixels), (title['x'], title['y']))
        if hand is not None and progress < 1:
            tip, lift = asset_tip(title['metadata'], progress)
            image.alpha_composite(hand, (round(title['x'] + tip[0] - nib[0]), round(title['y'] + tip[1] - nib[1] - lift)))
    for action, context, x, y in contexts:
        if action['start'] <= t < action.get('sceneEnd',duration):
            image.alpha_composite(context,(x,y))
    for action, metadata, layers, original in prepared:
        if t < action['start'] or t >= action.get('sceneEnd', duration):
            continue
        progress = min(1., max(0., (t - action['start']) / (action['end'] - action['start'])))
        # Once all strokes and fills are complete, retain the original artwork's
        # exact edges/colors instead of reconstruction noise in the layer cache.
        if progress >= 1:
            artwork = original
        elif 'clean_outline' in layers:
            # Keep the confirmed art intact; reveal its detail only where the
            # existing marker schedule has painted, beneath the actual ink path.
            coverage = np.where(progress >= layers['full'], 1., np.where(progress >= layers['color'], layers['cover'], 0.))
            colored = np.asarray(original).copy()
            colored[:, :, 3] = np.rint(colored[:, :, 3] * coverage).astype('uint8')
            artwork = Image.fromarray(colored)
            ink = np.zeros_like(colored)
            ink[:, :, :3] = (48, 52, 50)
            ink[:, :, 3] = np.rint(255 * layers['clean_outline'] * np.clip((progress - layers['ink']) * illustration_layers.SHARP, 0, 1)).astype('uint8')
            artwork.alpha_composite(Image.fromarray(ink))
            # The last fill phase settles source hatching/white detail smoothly;
            # it does not claim to draw every source hatch as an individual stroke.
            detail_mix = min(1., max(0., (progress - .82) / .18))
            if detail_mix:
                artwork = Image.blend(artwork, original, detail_mix)
        else:
            artwork = Image.fromarray(illustration_layers.compose(layers, progress))
        x, y = action['x'], action['y']
        if action.get('settleFrame') and t >= action['settleStart']:
            q = min(1., (t-action['settleStart'])/(action['settleEnd']-action['settleStart']))
            q = q*q*(3-2*q)
            a, b, c, d = rect(action['settleFrame'])
            scale = min(c*width/original.width, d*height/original.height)
            target_w, target_h = original.width*scale, original.height*scale
            x += (a*width+(c*width-target_w)/2-x)*q
            y += (b*height+(d*height-target_h)/2-y)*q
            artwork = artwork.resize((max(1, round(original.width+(target_w-original.width)*q)), max(1, round(original.height+(target_h-original.height)*q))), Image.Resampling.LANCZOS)
        image.alpha_composite(artwork, (round(x), round(y)))
        if hand is not None and progress < 1:
            tip, lift = asset_tip(metadata, progress)
            tool = Image.new('RGBA', (width, height))
            tool.alpha_composite(hand, (round(action['x'] + tip[0] - nib[0]), round(action['y'] + tip[1] - nib[1] - lift)))
            # Keep the tool out of the subtitle band; fade its cut edge and exit.
            alpha = np.asarray(tool.getchannel('A')).astype(float)
            bottom = height * .81
            fade = np.clip((bottom - np.arange(height)) / max(1, height * .04), 0, 1)
            exit_alpha = min(1., (1 - progress) / .06)
            tool.putalpha(Image.fromarray((alpha * fade[:, None] * exit_alpha).astype('uint8')))
            image.alpha_composite(tool)
    notebook.draw(image, t, notebook_pen)
    for label, label_font in prepared_labels:
        if label['start'] <= t < label['end']:
            style = dict(font=label_font, anchor=label.get('anchor', 'lt'), stroke_width=1 if label.get('bold') else 0)
            if label.get('gradientEnd'):
                mask = Image.new('L', image.size)
                ImageDraw.Draw(mask).text((label['x'], label['y']), label['text'], fill=255, **style)
                bounds = mask.getbbox()
                if bounds:
                    left, top, right, bottom = bounds
                    a, b = np.array(ImageColor.getrgb(label['color'])), np.array(ImageColor.getrgb(label['gradientEnd']))
                    colors = np.rint(a+(b-a)*np.linspace(0, 1, right-left)[:, None]).astype('uint8')
                    gradient = Image.fromarray(np.tile(colors[None, :, :], (bottom-top, 1, 1))).convert('RGBA')
                    gradient.putalpha(mask.crop(bounds))
                    image.alpha_composite(gradient, (left, top))
            else:
                ImageDraw.Draw(image).text((label['x'], label['y']), label['text'], fill=label['color'], **style)
    cue = next((c for c in p['captions'] if c['start'] <= t < c['end']), None)
    if cue:
        draw_caption(image, cue['text'])
    return image.convert('RGB')
# Use the completed first scene, after the pen has left the illustration.
first_action = min((action for action, _, _, _ in prepared), key=lambda action: action['start'])
first_scene_end = min(first_action.get('sceneEnd', duration), duration)
scene_actions = [action for action, _, _, _ in prepared if action['start'] < first_scene_end]
cover_time = min(max(action['end'] for action in scene_actions) + .1, first_scene_end - 1 / fps)
frame(max(0, cover_time)).save(output / 'cover.png')
command = [os.environ.get('FFMPEG', 'ffmpeg'), '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{width}x{height}', '-r', str(fps), '-i', 'pipe:0', '-an', '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p', str(output / 'picture.mp4')]
encoder = subprocess.Popen(command, stdin=subprocess.PIPE)
try:
    for index in range(math.ceil(duration * fps - 1e-6)):
        encoder.stdin.write(frame(index / fps).tobytes())
    encoder.stdin.close()
    if encoder.wait() != 0:
        raise RuntimeError('ffmpeg failed')
except BaseException:
    encoder.terminate()
    encoder.wait()
    raise
(output / 'drawing-report.json').write_text(json.dumps({'engine': 'draw-v2', 'handCalibration': hand_calibration, 'handwriting': [{'start': title['start'], 'end': title['end'], 'mode': title['metadata']['handwriting']['mode'], 'minimumSeconds': float(title['metadata']['handwriting']['minimum_seconds'])} for title in titles], 'actions': [{'path': a['path'], 'drawability': m['drawability'], 'semanticParts': m['parts'], 'start': a['start'], 'end': a['end'], 'sceneEnd': a.get('sceneEnd', duration), 'sourceCrop': a.get('crop'), 'drawingSpeed': a['drawingSpeed'], 'drawingPlaybackRate': a['drawingPlaybackRate'], 'sourceDrawingSeconds': m['seconds'], 'renderedDrawingSeconds': a['end'] - a['start'], 'timeCompression': m.get('time_compression', 1)} for a, m, _, _ in prepared]}, indent=2))
