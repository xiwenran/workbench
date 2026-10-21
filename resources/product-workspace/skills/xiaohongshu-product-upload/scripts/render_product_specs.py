"""用固定背景、真实首页与可改文字批量合成规格图。"""
import argparse
import hashlib
import json
from pathlib import Path
import re
from PIL import Image, ImageDraw, ImageFont, ImageOps

PALETTES = {
    'blue-orange': ('#063F87', '#0066FF', '#FF8500', '#F0F8FF'),
    'purple-yellow': ('#36106D', '#5423A7', '#FFC83D', '#F4F0FF'),
    'teal-coral': ('#005E57', '#00877D', '#FF7759', '#EFFBF8'),
}

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--manifest', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--font', type=Path)
    args = parser.parse_args()
    data = json.loads(args.manifest.read_text(encoding='utf-8'))
    ink, primary, accent, paper = PALETTES[data['style']]
    items = data['specs']
    if not items or len({x['key'] for x in items}) != len(items):
        raise ValueError('规格清单为空或编号重复')
    for field in ('shop', 'product'):
        if not isinstance(data[field], str) or not data[field].strip():
            raise ValueError(f'{field} 须为非空文字')
    candidates = [args.font] if args.font else [
        Path('/System/Library/Fonts/Hiragino Sans GB.ttc'),
        Path('C:/Windows/Fonts/msyh.ttc'), Path('C:/Windows/Fonts/simhei.ttf')]
    font_path = next((p for p in candidates if p and p.is_file()), None)
    if font_path is None:
        raise FileNotFoundError('未找到中文字体，请用 --font 指定')
    def font(size):
        return ImageFont.truetype(str(font_path), size, index=2 if font_path.name == 'Hiragino Sans GB.ttc' else 0)
    def text(im, xy, value, size, color, width=1120):
        while font(size).getlength(value) > width and size > 24:
            size -= 1
        if font(size).getlength(value) > width:
            raise ValueError('文字过长，请缩短或拆行：' + value)
        ImageDraw.Draw(im).text(xy, value, fill=color, font=font(size))
    background = Image.new('RGB', (1254, 1254), paper)
    draw = ImageDraw.Draw(background)
    draw.rectangle((0, 0, 1254, 108), fill=primary)
    draw.arc((620, -260, 1530, 450), 20, 160, fill=accent, width=12)
    draw.rectangle((0, 1232, 1254, 1254), fill=primary)
    prepared = []
    # 先验证全部输入、排字与输出文件名，再落盘。
    for item in items:
        if not isinstance(item['key'], str) or not re.fullmatch(r'[A-Za-z0-9-]+', item['key']):
            raise ValueError('规格编号只接受字母、数字和短横线')
        lines = item['title_lines']
        if not isinstance(lines, list) or not 1 <= len(lines) <= 2 or any(not isinstance(x, str) or not x.strip() or '\n' in x for x in lines):
            raise ValueError('标题须为一至两行非空文字')
        if not isinstance(item['label'], str) or not item['label'].strip():
            raise ValueError('须填写真实配套资料标签')
        if 'pages' in item and (type(item['pages']) is not int or item['pages'] <= 0):
            raise ValueError('页数须为正整数')
        source = Path(item['preview'])
        if not source.is_absolute():
            source = args.manifest.resolve().parent / source
        with Image.open(source) as raw:
            picture = ImageOps.contain(raw.convert('RGB'), (1090, 613), Image.Resampling.LANCZOS)
        im = background.copy()
        text(im, (52, 26), data['shop'], 33, '#FFFFFF')
        text(im, (76, 136), data['product'], 28, ink)
        for i, line in enumerate(lines):
            text(im, (76, 225 if len(lines) == 1 else 190 + i*96), line, 92 if len(lines) == 1 else 79, ink)
        x, y = 82+(1090-picture.width)//2, 425+(613-picture.height)//2
        ImageDraw.Draw(im).rectangle((75, 418, 1179, 1045), fill='#FFFFFF')
        im.paste(picture, (x, y))
        ImageDraw.Draw(im).rounded_rectangle((82, 1081, 1172, 1166), radius=16, fill=primary)
        label = item['label'] + (f" · {item['pages']}页" if 'pages' in item else '')
        text(im, (118, 1096), label, 41, '#FFFFFF', 1000)
        text(im, (82, 1193), '虚拟电子资料 · 非实物', 24, ink)
        prepared.append((item, im, source))
    targets = [args.output/(item['key']+'.jpg') for item, _, _ in prepared]
    targets += [args.output/'00-fixed-background.png', args.output/'render-receipt.json']
    if any(p.exists() for p in targets):
        raise FileExistsError('输出文件已存在，请使用新的本轮输出目录')
    args.output.mkdir(parents=True, exist_ok=True)
    records = []
    for item, im, source in prepared:
        target = args.output/(item['key']+'.jpg')
        im.save(target, quality=94, subsampling=0)
        records.append({'key': item['key'], 'image': target.name,
                        'preview_sha256': hashlib.sha256(source.read_bytes()).hexdigest()})
    background.save(args.output/'00-fixed-background.png')
    (args.output/'render-receipt.json').write_text(json.dumps(
        {'style': data['style'], 'images': records, 'ai_calls': 0}, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'specs': len(records), 'ai_calls': 0}, ensure_ascii=False))

if __name__ == '__main__':
    main()
