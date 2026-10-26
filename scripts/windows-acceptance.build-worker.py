"""Build the frozen Rongjing worker only; no GUI or personal data."""
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import platform
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'resources/rongjing-windows-build'
MODULES = ['core.image_processor', 'core.realism_filter', 'core.collage_processor',
           'core.diversifier', 'core.screen_detector', 'models.template_model', 'models.collage_model']


def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def build():
    if sys.platform != 'win32' or platform.machine().lower() not in ('amd64', 'x86_64'):
        raise RuntimeError('Worker must be built on Windows x64')
    manifest = json.loads((SOURCE / 'source-manifest.json').read_text(encoding='utf-8'))
    if manifest['commit'] != 'fdd4693d703d7edee905a8ac3e6f32eabb020444':
        raise ValueError('Unexpected frozen worker commit')
    for name, expected in manifest['files'].items():
        file = SOURCE / name
        if not file.resolve().is_relative_to(SOURCE.resolve()) or file.is_symlink() or sha(file) != expected:
            raise ValueError('Frozen worker file mismatch: ' + name)
    work = ROOT / '.tmp/windows-worker-build'
    work.mkdir(parents=True, exist_ok=True)
    bootstrap = work / 'worker.py'
    bootstrap.write_text('import runpy,sys\nsys._tuyan_headless=True\n'
                         'for s in (sys.stdin,sys.stdout,sys.stderr):\n'
                         ' if s is not None:s.reconfigure(encoding="utf-8")\n'
                         'runpy.run_module("agent_tools.tuyan_worker",run_name="__main__")\n', encoding='utf-8')
    hidden = sorted(name[:-3].replace('/', '.') for name in manifest['files'] if name.endswith('.py'))
    datas = [(str(SOURCE / name), str(Path(name).parent)) for name in manifest['files']
             if not name.endswith('.py') or name.startswith('agent_tools/resources/')]
    # Preserve dependency attribution and license files in the delivered worker.
    for distribution in importlib.metadata.distributions():
        for entry in distribution.files or []:
            lower = str(entry).lower()
            if '.dist-info/' in lower and any(token in lower for token in ('license', 'copying', 'notice')):
                datas.append((str(distribution.locate_file(entry)), 'licenses/' + distribution.metadata['Name']))
    spec = work / 'worker.spec'
    spec.write_text('from PyInstaller.utils.hooks import collect_all,collect_submodules\n'
                    'd,b,h=collect_all("av",exclude_datas=["filter/loudnorm_impl.c"])\n'
                    f'a=Analysis([{str(bootstrap)!r}],pathex=[{str(SOURCE)!r}],binaries=b,datas={datas!r}+d,hiddenimports={hidden!r}+h+collect_submodules("openai"),excludes=["PyQt5","PyQt6","PySide6","tkinter"],noarchive=False,optimize=0)\n'
                    'p=PYZ(a.pure)\n'
                    'e=EXE(p,a.scripts,[],exclude_binaries=True,name="tuyan-rongjing-worker",console=True,upx=False)\n'
                    'c=COLLECT(e,a.binaries,a.datas,strip=False,upx=False,name="tuyan-rongjing-worker")\n', encoding='utf-8')
    subprocess.run([sys.executable, '-m', 'PyInstaller', '--distpath', str(work / 'dist'),
                    '--workpath', str(work / 'work'), str(spec)], check=True, timeout=1800)
    bundle = work / 'dist/tuyan-rongjing-worker'
    files = {file.relative_to(bundle).as_posix(): {'sha256': sha(file)} for file in bundle.rglob('*') if file.is_file()}
    (bundle / 'worker-manifest.json').write_text(json.dumps({
        'schema': 1, 'protocol': 'tuyan-rongjing/1', 'mode': 'windows-python-onedir',
        'entrypoint': 'tuyan-rongjing-worker.exe', 'platform': {'system': 'win32', 'machine': 'x64'},
        'source_head': manifest['commit'], 'python_core_modules': MODULES, 'bundle_files': files,
    }, ensure_ascii=False, indent=2), encoding='utf-8')
    print(bundle)


if __name__ == '__main__':
    build()
