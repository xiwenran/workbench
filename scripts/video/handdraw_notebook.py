"""Project-owned notebook inserts, timed pen strokes and measured audio envelopes."""
import math
import os
import re
import subprocess
import numpy as np
from PIL import Image, ImageDraw
import stroke_assets
from video_renderer import asset_tip


def number(n, low, high):
    if isinstance(n, bool) or not isinstance(n, (float, int)) or not math.isfinite(n) or not low <= n <= high:
        raise ValueError('Invalid notebook number')
    return n


def rect(r, bottom=.82):
    x, y, w, h = [number(r[k], 0, 1) for k in ('x', 'y', 'w', 'h')]
    if w <= 0 or h <= 0 or x + w > 1.000001 or y + h > bottom + .000001:
        raise ValueError('Notebook frame exceeds canvas or subtitle boundary')
    return x, y, w, h


class Notebook:
    def __init__(self, layers, base, assets, width, height, duration):
        self.items = []
        self.width, self.height = width, height
        if not isinstance(layers, list) or len(layers) > 100:
            raise ValueError('Invalid notebook layers')
        for index, layer in enumerate(layers):
            start = number(layer['start'], 0, 3600)
            end = number(layer['drawEnd'], start + .01, 3600)
            number(layer['end'], end, 3600)
            if start >= duration:
                continue
            if layer['end'] > duration + .001:
                raise ValueError('Preview must contain the complete notebook layer')
            x, y, w, h = rect(layer['frame'])
            box = tuple(round(v) for v in (x * width, y * height, w * width, h * height))
            color = layer.get('color', '#b75b48')
            if not isinstance(color, str) or not re.fullmatch(r'#[0-9a-fA-F]{6}', color):
                raise ValueError('Invalid notebook color')
            item = dict(layer, box=box, color=color)
            kind = layer['kind']
            if kind == 'handwriting':
                text = layer['text']
                if not isinstance(text, str) or not text.strip() or len(text) > 40 or any(ord(c) < 32 for c in text):
                    raise ValueError('Notebook annotation requires a short single line')
                name = f'notebook-{index:03d}'
                m = stroke_assets.build_text(name, text, round(number(layer.get('size', 38), 18, 80)), color=color)
                if m['handwriting']['mode'] != 'stroke_order' or m['handwriting'].get('compressed'):
                    raise ValueError('Notebook annotation needs available stroke-order handwriting')
                pixels = np.asarray(Image.open(assets / (name + '.png')).convert('RGBA'))
                if pixels.shape[1] > box[2] or pixels.shape[0] > box[3]:
                    raise ValueError('Notebook annotation does not fit its frame; shorten text or enlarge frame')
                item.update(metadata=m, pixels=pixels, reveal=np.load(assets / (name + '.npz'))['reveal'])
            elif kind in ('image', 'waveform'):
                source = (base / layer['path']).resolve()
                source.relative_to(base.resolve())
                if not source.is_file():
                    raise ValueError('Notebook material is not a project file')
                if kind == 'image':
                    image = Image.open(source).convert('RGBA')
                    if layer.get('crop'):
                        a, b, c, d = rect(layer['crop'], 1)
                        image = image.crop((round(a * image.width), round(b * image.height), round((a+c) * image.width), round((b+d) * image.height)))
                    scale = min(box[2]/image.width, box[3]/image.height)
                    image = image.resize((max(1, round(image.width*scale)), max(1, round(image.height*scale))), Image.Resampling.LANCZOS)
                    item['image'] = image
                else:
                    pcm = subprocess.run([os.environ.get('FFMPEG', 'ffmpeg'), '-v', 'error', '-i', str(source), '-t', '3600', '-f', 'f32le', '-ac', '1', '-ar', '8000', 'pipe:1'], capture_output=True, check=True).stdout
                    samples = np.frombuffer(pcm, dtype='<f4')
                    if not len(samples) or not np.isfinite(samples).all():
                        raise ValueError('Notebook waveform has no finite audio samples')
                    peaks = np.array([np.max(np.abs(chunk)) if len(chunk) else 0 for chunk in np.array_split(samples, min(240, box[2]))])
                    item['peaks'] = peaks / max(.001, float(peaks.max()))
            elif kind == 'stroke':
                pts = layer['points']
                if not isinstance(pts, list) or not 2 <= len(pts) <= 200:
                    raise ValueError('Notebook line requires bounded points')
                item['points'] = [(box[0]+number(a, 0, 1)*box[2], box[1]+number(b, 0, 1)*box[3]) for a, b in pts]
                item['lineWidth'] = round(number(layer.get('lineWidth', 3), 1, 12))
            else:
                raise ValueError('Unknown notebook layer')
            self.items.append(item)

    def draw(self, image, t, pen):
        for item in self.items:
            if not item['start'] <= t < item['end']:
                continue
            q = min(1., (t-item['start'])/(item['drawEnd']-item['start']))
            x, y, w, h = item['box']
            if item['kind'] == 'handwriting':
                pixels = item['pixels'].copy()
                pixels[:, :, 3] = np.rint(pixels[:, :, 3] * np.clip((q-item['reveal'])*250, 0, 1)).astype('uint8')
                image.alpha_composite(Image.fromarray(pixels), (x, y))
                if q < 1:
                    tip, lift = asset_tip(item['metadata'], q)
                    pen(image, x+tip[0], y+tip[1]-lift, min(1, (1-q)*15))
            elif item['kind'] == 'image':
                insert = item['image'].copy()
                insert.putalpha(insert.getchannel('A').point(lambda a: round(a*q*q*(3-2*q))))
                image.alpha_composite(insert, (x+(w-insert.width)//2, y+(h-insert.height)//2))
            elif item['kind'] == 'waveform':
                draw = ImageDraw.Draw(image)
                for i, peak in enumerate(item['peaks']):
                    px = x+i*w/max(1, len(item['peaks'])-1)
                    color = item['color'] if i <= q*len(item['peaks']) else '#d9dadd'
                    draw.line((px, y+h/2-peak*h*.45, px, y+h/2+peak*h*.45), fill=color, width=2)
            else:
                pts = np.asarray(item['points'])
                lengths = np.linalg.norm(np.diff(pts, axis=0), axis=1)
                left = q*lengths.sum()
                tip = pts[0]
                draw = ImageDraw.Draw(image)
                for a, b, length in zip(pts[:-1], pts[1:], lengths):
                    if left <= 0:
                        break
                    tip = a+(b-a)*min(1, left/max(.001, length))
                    draw.line((*a, *tip), fill=item['color'], width=item['lineWidth'])
                    left -= length
                if q < 1:
                    pen(image, *tip, min(1, (1-q)*15))
