"""在源码与冻结程序中使用相同的轻量命令分派。"""
import argparse
from contextlib import redirect_stdout, redirect_stderr
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import sys
import tempfile

ROOT = Path(__file__).resolve().parent
SKILL = 'rongjing-note-production'


def software_command():
    if getattr(sys, 'frozen', False):
        executable = Path(sys.executable).resolve()
        unpacked = getattr(sys, '_MEIPASS', None)
        if not executable.is_file() or (unpacked and executable.is_relative_to(Path(unpacked).resolve())):
            raise ValueError('软件入口不可用或位于解包目录，请从长期保存的软件位置重新打开')
        return [str(executable)]
    return [str(Path(sys.executable).resolve()), str(ROOT.parent / 'main.py')]


def skill_install_instructions():
    if not getattr(sys, 'frozen', False):
        raise ValueError('源码运行不提供 Skill 安装指令，请使用打包后的融景软件')
    command = json.dumps(software_command(), ensure_ascii=False)
    return f'''请为融景安装 rongjing-note-production 技能，然后读取软件内置调用说明。
先确认软件已放在长期保存的位置；Mac 使用「应用程序」中的融景.app，Windows 使用长期目录中的融景.exe。软件移动或更新后重新复制并执行安装指令。
当前软件命令数组：{command}
使用本地命令工具执行这个数组，并追加 --agent install-skill --result <本次独立的绝对JSON回执路径>。等待进程结束，完整读取 JSON 回执，核对退出码和 ok。
默认安装到当前用户的 .agents/skills，适用于 Codex。其他支持本地命令和 Skill 的 Agent，请先确认其技能根目录，再追加 --target <已确认的绝对技能根目录>。
已有个人修改或其他文件发生冲突时保留原文件，说明冲突并停止安装。安装只写技能入口和归属记录，不运行制作业务。
安装成功后执行相同命令数组，追加 --agent docs --result <另一份独立的绝对JSON回执路径>，完整读取 data.text 中的调用说明。之后按用户的资料路径和要求调用软件。'''


def install_skill(target=None):
    if not getattr(sys, 'frozen', False):
        raise ValueError('源码运行不支持安装 Skill，请使用打包后的融景软件')
    command = software_command()
    root = Path(target).expanduser() if target else Path.home() / '.agents' / 'skills'
    if not root.is_absolute():
        raise ValueError('--target 必须为绝对技能根目录')
    folder = root / SKILL
    if folder.is_symlink():
        raise ValueError(f'技能目录为符号链接，保留原文件：{folder}')
    marker = folder / '.rongjing-install.json'
    skill_path = folder / 'SKILL.md'
    if folder.exists():
        if not folder.is_dir() or {p.name for p in folder.iterdir()} != {'SKILL.md', '.rongjing-install.json'}:
            raise ValueError(f'技能目录存在其他文件，保留原文件：{folder}')
        if marker.is_symlink() or skill_path.is_symlink():
            raise ValueError(f'技能文件为符号链接，保留原文件：{folder}')
        previous = json.loads(marker.read_text(encoding='utf-8'))
        if previous.get('owner') != SKILL or previous.get('skill_sha256') != hashlib.sha256(skill_path.read_bytes()).hexdigest():
            raise ValueError(f'技能归属不符或被修改，保留原文件：{folder}')
    entry = (ROOT / 'skill-entry.md').read_text(encoding='utf-8').replace('{{COMMAND_JSON}}', json.dumps(command, ensure_ascii=False))
    metadata = {'owner': SKILL, 'command': command, 'skill_sha256': hashlib.sha256(entry.encode('utf-8')).hexdigest()}
    created_folder = not folder.exists()
    originals = {} if created_folder else {path: path.read_bytes() for path in (skill_path, marker)}
    folder.mkdir(parents=True, exist_ok=True)
    temporary_paths = []
    replaced = []

    def stage(content):
        with tempfile.NamedTemporaryFile(mode='wb', dir=folder, delete=False, prefix='.rongjing-') as f:
            path = Path(f.name)
            temporary_paths.append(path)
            f.write(content)
        return path

    try:
        # 两个新内容先落到本次临时文件，再更新本软件拥有的文件。
        prepared = [(skill_path, stage(entry.encode('utf-8'))),
                    (marker, stage((json.dumps(metadata, ensure_ascii=False, indent=2) + '\n').encode('utf-8')))]
        for destination, temporary in prepared:
            os.replace(temporary, destination)
            replaced.append(destination)
    except Exception as error:
        failures = []
        for destination in reversed(replaced):
            try:
                if destination in originals:
                    os.replace(stage(originals[destination]), destination)
                else:
                    destination.unlink()  # 首次安装本轮创建的文件。
            except Exception as rollback_error:
                failures.append(f'恢复 {destination} 失败：{rollback_error}')
        for temporary in temporary_paths:
            try:
                temporary.unlink(missing_ok=True)  # 仅清理本次生成的精确临时路径。
            except Exception as cleanup_error:
                failures.append(f'清理 {temporary} 失败：{cleanup_error}')
        if created_folder:
            try:
                folder.rmdir()  # 仅移除本轮创建且已为空的技能目录。
            except Exception as cleanup_error:
                failures.append(f'清理新建技能目录 {folder} 失败：{cleanup_error}')
        if failures:
            raise RuntimeError(f'安装失败：{error}；回滚未完成：' + '；'.join(failures)) from error
        raise
    return {'skill_path': str(skill_path.resolve()), 'command': command}


def memo(argv):
    parser = argparse.ArgumentParser(prog='memo')
    parser.add_argument('--config', required=True)
    parser.add_argument('--output', required=True)
    args = parser.parse_args(argv)
    cfg = json.loads(Path(args.config).read_text(encoding='utf-8'))
    render = runpy.run_path(str(ROOT / 'resources' / 'make_cover_memo.py'))['render_all']
    # 与既有导出一致，每次使用新目录，避免覆盖上轮多页卡片。
    from core.output_paths import allocate_unique_directory
    Path(args.output).mkdir(parents=True, exist_ok=True)
    output = allocate_unique_directory(args.output, 'memo')
    return render(cfg, output)


def cover(argv):
    parser = argparse.ArgumentParser(prog='cover')
    parser.add_argument('--title', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--template', choices=['pink', 'opossum'], default='pink')
    parser.add_argument('--copy-style', choices=['clear', 'day', 'open'], default='clear')
    parser.add_argument('--subject')
    parser.add_argument('--method')
    args = parser.parse_args(argv)
    if Path(args.output).exists():
        raise ValueError(f'输出文件已存在：{args.output}')
    make = runpy.run_path(str(ROOT / 'resources' / 'lead_cover' / 'make_lead_cover.py'))['make']
    return {'output': make(args.title, args.output, template=args.template, copy_style=args.copy_style, subject=args.subject, method=args.method, title=args.title)}


def assemble_memo(argv):
    parser = argparse.ArgumentParser(prog='assemble-memo')
    parser.add_argument('--receipt', required=True)
    parser.add_argument('--photos', nargs=4, required=True)
    parser.add_argument('--output', required=True)
    args = parser.parse_args(argv)
    receipt = json.loads(Path(args.receipt).read_text(encoding='utf-8'))
    report = receipt.get('data', receipt)
    cards = report['out_paths']
    if report.get('pages') and report['pages'][-1].get('fill_ratio', 0) < 0.30:
        raise ValueError('备忘录末页内容不足 30%，请回源调整自然分页')
    if len(cards) not in (4, 5):
        raise ValueError(f'备忘录需 4–5 卡，实际 {len(cards)} 卡')
    sources = [Path(p).resolve() for p in cards + args.photos]
    if len(set(sources)) != len(sources):
        raise ValueError('组包源图存在重复路径')
    from PIL import Image
    for path in sources:
        with Image.open(path) as im:
            if im.width * 4 != im.height * 3:
                raise ValueError(f'图片不是精确 3:4：{path}')
            im.verify()
    from core.output_paths import allocate_unique_directory
    Path(args.output).mkdir(parents=True, exist_ok=True)
    output = Path(allocate_unique_directory(args.output, 'note'))
    paths = []
    for i, source in enumerate(sources):
        destination = output / f'{i}{source.suffix.lower()}'
        shutil.copyfile(source, destination)
        paths.append(str(destination))
    return {'output_dir': str(output), 'out_paths': paths}


def pdf(argv):
    parser = argparse.ArgumentParser(prog='pdf')
    parser.add_argument('--input', required=True)
    parser.add_argument('--output', required=True)
    args = parser.parse_args(argv)
    import fitz
    from core.output_paths import allocate_unique_directory
    Path(args.output).mkdir(parents=True, exist_ok=True)
    output = allocate_unique_directory(args.output, Path(args.input).stem)
    paths = []
    with fitz.open(args.input) as document:
        if document.needs_pass:
            raise ValueError('PDF 有密码保护，请提供可读取的资料')
        for index, page in enumerate(document):
            path = output / f'{index + 1:03d}.png'
            page.get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False).save(path)
            paths.append(str(path))
    if not paths:
        raise ValueError('PDF 没有可渲染页面')
    return {'out_paths': paths, 'output_dir': str(output)}


def dispatch(argv):
    if '--agent' in argv and argv[argv.index('--agent') + 1:][:1] == ['tuyan-worker']:
        from agent_tools.tuyan_worker import main
        index = argv.index('--agent')
        return main(argv[:index] + argv[index + 2:])
    parser = argparse.ArgumentParser(prog='融景 --agent', add_help=False)
    parser.add_argument('--agent', required=True)
    parser.add_argument('--result', required=True)
    args, remainder = parser.parse_known_args(argv)
    result_path = Path(args.result).expanduser()
    if not result_path.is_absolute():
        parser.error('--result 必须为绝对路径')
    stdout, stderr = io.StringIO(), io.StringIO()
    exit_code, data = 0, None
    with redirect_stdout(stdout), redirect_stderr(stderr):
        try:
            if args.agent == 'docs':
                p = argparse.ArgumentParser(prog='docs')
                p.add_argument('--topic', choices=['note-production', 'memo-example', 'copy-example'], default='note-production')
                topic = p.parse_args(remainder).topic
                resource = {'note-production': 'note-production.md', 'memo-example': 'examples/memo.json', 'copy-example': 'examples/copy.json'}[topic]
                data = {'topic': topic, 'text': (ROOT / resource).read_text(encoding='utf-8')}
            elif args.agent == 'install-skill':
                p = argparse.ArgumentParser(prog='install-skill')
                p.add_argument('--target')
                data = install_skill(p.parse_args(remainder).target)
            elif args.agent == 'memo':
                data = memo(remainder)
            elif args.agent == 'cover':
                data = cover(remainder)
            elif args.agent == 'pdf':
                data = pdf(remainder)
            elif args.agent == 'assemble-memo':
                data = assemble_memo(remainder)
            else:
                import cli
                exit_code = cli.main([args.agent] + remainder) or 0
        except SystemExit as exc:
            exit_code = exc.code if isinstance(exc.code, int) else 1
            if not isinstance(exc.code, (int, type(None))):
                print(str(exc.code), file=sys.stderr)
        except Exception as exc:
            exit_code = 1
            print(f'{type(exc).__name__}: {exc}', file=sys.stderr)
    if data is None:
        try:
            data = json.loads(stdout.getvalue())
        except (ValueError, TypeError):
            pass
    result = {'ok': exit_code == 0, 'exit_code': exit_code, 'stdout': stdout.getvalue(), 'stderr': stderr.getvalue(), 'data': data}
    result_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=result_path.parent, delete=False, prefix='.rongjing-result-') as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
        staging = f.name
    os.replace(staging, result_path)
    return exit_code
