"""Bounded draw-v2 adapter: semantic illustration parts, real stroke maps, no network or project code."""
import json
import math
import os
from pathlib import Path
import subprocess
import sys
packages = os.environ.get('VIDEO_PYTHON_PACKAGES')
if packages:
    sys.path.insert(0, packages)
import numpy as np
from PIL import Image, ImageDraw, ImageFont

os.environ['PYTHONDONTWRITEBYTECODE'] = '1'
RESOURCE = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(RESOURCE / 'vendor/video/handdraw/scripts'))
import stroke_assets
import illustration_layers
from hand_assets import prepare_hand
from video_renderer import asset_tip

manifest, output, duration = Path(sys.argv[1]), Path(sys.argv[2]), float(sys.argv[3])
p = json.loads(manifest.read_text())
base = manifest.parent
width, height, fps = p['width'], p['height'], p['fps']
font = base / p['captionFont'] if p.get('captionFont') else RESOURCE / 'vendor/video/stickman/assets/fonts/NotoSans.ttf'
caption_font = ImageFont.truetype(str(font), round(width / 30))
assets = output / 'draw-assets'
stroke_assets.configure_assets(assets, str(font), 0, fps)
actions = p.get('actions', [])
if not actions or len(actions) > 100:
    raise ValueError('Handdraw requires 1–100 semantic illustration actions')
prepared = []
for index, action in enumerate(actions):
    start, end = action['start'], action['end']
    scene_end = action.get('sceneEnd', duration)
    if not isinstance(scene_end, (int, float)) or not math.isfinite(scene_end) or scene_end < end:
        raise ValueError('Invalid handdraw scene end')
    if not (0 <= start < end <= duration + .001):
        if start >= duration:
            continue
        raise ValueError('Drawing action must fit the preview; preview should include complete drawing actions')
    if not action.get('parts'):
        raise ValueError('Semantic drawing parts are required; a brush reveal is not substituted')
    for key in ('x', 'y', 'w', 'h'):
        value = action[key]
        if not isinstance(value, (int, float)) or not math.isfinite(value) or abs(value) > 3840:
            raise ValueError('Invalid drawing dimensions')
    if action['w'] <= 0 or action['h'] <= 0:
        raise ValueError('Positive illustration dimensions required')
    name = f'action-{index:03d}'
    metadata = stroke_assets.build_illustration(name, base / action['path'], int(action['w']), int(action['h']), parts=action['parts'], seconds=end - start)
    if metadata['engine'] != 'draw-v2':
        raise ValueError('Expected real draw-v2 strokes')
    if metadata['drawability']['minimum_seconds'] > end - start:
        raise ValueError('Drawing window is too short for the measured stroke complexity')
    action = dict(action, x=action['x'] + (action['w'] - metadata['width']) / 2,
                  y=action['y'] + (action['h'] - metadata['height']) / 2)
    prepared.append((action, metadata, illustration_layers.load(assets, name)))
if not prepared:
    raise ValueError('No drawing actions in preview')
paper = '#fdfcf7'
hand, nib = None, [0, 0]
if p.get('hand'):
    calibrated = prepare_hand(dict(p['hand'], source=str(base / p['hand']['path'])), base, output, height, str(font), 0)
    source = Image.open(calibrated['source']).convert('RGBA')
    scale = calibrated['scale']
    hand = source.resize((max(1, round(source.width * scale)), max(1, round(source.height * scale))), Image.Resampling.LANCZOS)
    nib = [v * scale for v in calibrated['nib']]
def frame(t):
    image = Image.new('RGBA', (width, height), paper)
    for action, metadata, layers in prepared:
        if t < action['start'] or t >= action.get('sceneEnd', duration):
            continue
        progress = min(1., (t - action['start']) / (action['end'] - action['start']))
        image.alpha_composite(Image.fromarray(illustration_layers.compose(layers, progress)), (round(action['x']), round(action['y'])))
        if hand is not None and progress < 1:
            tip, lift = asset_tip(metadata, progress)
            image.alpha_composite(hand, (round(action['x'] + tip[0] - nib[0]), round(action['y'] + tip[1] - nib[1] - lift)))
    cue = next((c for c in p['captions'] if c['start'] <= t < c['end']), None)
    if cue:
        draw = ImageDraw.Draw(image)
        lines, line = [], ''
        for char in cue['text']:
            if draw.textlength(line + char, font=caption_font) > width * .9 and line:
                lines.append(line)
                line = ''
            line += char
        if line:
            lines.append(line)
        if len(lines) > 2:
            raise ValueError('Caption exceeds two lines')
        for i, text in enumerate(lines):
            draw.text((width / 2, height - 24 - (len(lines) - i - 1) * width / 25), text, font=caption_font, fill='#20242b', stroke_width=2, stroke_fill='white', anchor='mb')
    return image.convert('RGB')
frame(min(duration / 2, .8)).save(output / 'cover.png')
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
(output / 'drawing-report.json').write_text(json.dumps({'engine': 'draw-v2', 'actions': [{'path': a['path'], 'drawability': m['drawability']} for a, m, _ in prepared]}, indent=2))
