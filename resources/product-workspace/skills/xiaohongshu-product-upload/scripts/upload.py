"""小红书商品上传统一入口，运行产物固定在显式工作目录。"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import sys
import urllib.parse

sys.dont_write_bytecode = True
PACKAGE = Path(__file__).resolve().parents[1]
RUNTIME = PACKAGE / 'runtime'
MODULES = ('uploader', 'optimized_uploader', 'product_updates', 'sku_updates', 'promotions',
           'promotion_browser', 'promotion_results', 'promotion_rules', 'product_state',
           'browser_pages', 'sku_order', 'delivery_shares', 'local_assets', 'main_assets',
           'audit_log', 'operation_control', 'batch_upload')


def _probe_bit_browser_port(bit_api_url='http://127.0.0.1:54345'):
    parsed = urllib.parse.urlsplit(bit_api_url)
    host = parsed.hostname or '127.0.0.1'
    port = parsed.port or 54345
    try:
        with socket.create_connection((host, port), timeout=1.0):
            return {
                'url': f'http://{host}:{port}',
                'host': host,
                'port': port,
                'reachable': True,
                'detail': '本机比特浏览器端口可连通',
            }
    except OSError as exc:
        return {
            'url': f'http://{host}:{port}',
            'host': host,
            'port': port,
            'reachable': False,
            'detail': f'未探测到本机比特浏览器监听（{exc.__class__.__name__}），请确认比特浏览器已启动且端口配置一致',
        }


def _resolve_doctor_bit_api(args):
    default_url = os.environ.get('BIT_BROWSER_URL', 'http://127.0.0.1:54345').strip() or 'http://127.0.0.1:54345'
    if args.config:
        try:
            cfg_path = Path(args.config).expanduser()
            if not cfg_path.is_absolute() and args.workdir:
                cfg_path = Path(args.workdir).expanduser().resolve() / cfg_path
            if cfg_path.is_file():
                cfg = json.loads(cfg_path.read_text(encoding='utf-8'))
                if isinstance(cfg, dict):
                    candidate = str(cfg.get('bit_api') or '').strip()
                    if candidate and 'YOUR_' not in candidate:
                        return candidate
        except (OSError, ValueError):
            pass
    return default_url


def _lark_search_path():
    raw = os.environ.get('PATH', '')
    if os.name == 'nt':
        return raw or None
    extras = [str(Path.home() / '.local' / 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
    parts = [p for p in raw.split(os.pathsep) if p]
    for item in reversed(extras):
        if item not in parts:
            parts.insert(0, item)
    return os.pathsep.join(parts)


def main(argv=None):
    values = list(sys.argv[1:] if argv is None else argv)
    if values and values[0] == 'batch':
        sys.path.insert(0, str(RUNTIME))
        from batch_upload import main as batch_main
        return batch_main(values[1:], cli=Path(__file__).resolve())
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['doctor', 'create', 'update', 'sku', 'promotion', 'prepare-main-change', 'control-status', 'acknowledge-stop', 'batch'])
    parser.add_argument('--workdir', help='运行数据目录，不得位于Skill目录内')
    parser.add_argument('--config', help='本机配置，位于工作目录内；不含认证凭据')
    parser.add_argument('--confirm', help='仅解除停机时绑定刚核对的控制状态摘要')
    parser.add_argument('--reason', help='仅解除停机时填写人工核对说明，不写分享链接或凭据')
    parser.add_argument('--sync-result', help='已获授权的上游成功同步结果；本命令不执行同步')
    parser.add_argument('--output', help='本地输出回执，须位于工作目录内')
    args, rest = parser.parse_known_args(argv)
    sku_mode = argparse.ArgumentParser(add_help=False)
    sku_mode.add_argument('--mode')
    selected_sku_mode = sku_mode.parse_known_args(rest)[0].mode
    snapshot = args.command == 'sku' and selected_sku_mode == 'snapshot'
    sku_recovery = args.command == 'sku' and selected_sku_mode == 'recover'
    missing = [n + '.py' for n in MODULES if not (RUNTIME / (n + '.py')).is_file()]
    python_ok = sys.version_info >= (3, 10)
    playwright_ok = importlib.util.find_spec('playwright') is not None
    pillow_ok = importlib.util.find_spec('PIL') is not None
    lark_ok = shutil.which('lark-cli', path=_lark_search_path()) is not None
    durable_control_supported = os.name in ('posix', 'nt')
    if args.command == 'doctor':
        bit_api = _resolve_doctor_bit_api(args)
        bit_probe = _probe_bit_browser_port(bit_api)
        static_ok = python_ok and not missing and playwright_ok and pillow_ok and durable_control_supported
        ok = static_ok and bool(bit_probe['reachable'])
        hints = []
        if not python_ok:
            hints.append('当前 python3 版本低于 3.10（macOS 系统默认通常为 3.9），请改用 Python 3.10+ 或虚拟环境 .venv/bin/python 执行')
        if not playwright_ok or not pillow_ok:
            hints.append('当前 Python 环境缺少依赖，请在虚拟环境运行 pip install -r requirements.txt')
        if not bit_probe['reachable']:
            hints.append(f'本机比特浏览器接口 {bit_probe["url"]} 未连通，执行上架前请先启动比特浏览器并确认端口配置一致')
        if not lark_ok:
            hints.append('未在 PATH 或 /opt/homebrew/bin 中找到 lark-cli，请先安装并完成 lark-cli auth login')
        result = {'ok': ok, 'python_3_10_or_later': python_ok, 'python_version': '.'.join(map(str, sys.version_info[:3])),
                  'python_executable': sys.executable, 'runtime_missing': missing,
                  'playwright_installed': playwright_ok, 'pillow_installed': pillow_ok, 'lark_cli_on_path': lark_ok,
                  'durable_control_supported': durable_control_supported,
                  'bit_api': bit_probe['url'],
                  'bit_browser_probe': bit_probe,
                  'lark_cli_required_for': ['create', 'update', 'sku (非 snapshot 模式)', 'promotion'],
                  'real_connections_checked': False,
                  'hints': hints,
                  'connection_steps': ['飞书授权及表权限（涉及飞书读写命令时）', '比特本机 API 与指定店铺窗口', '千帆店铺登录', '百度网盘 Skill 的独立 MCP 授权']}
        print(json.dumps(result, ensure_ascii=False, indent=2))
        if not static_ok:
            return 2
        return 0 if ok else 1
    local_change = args.command == 'prepare-main-change'
    control_command = args.command in ('control-status', 'acknowledge-stop')
    needs_lark = args.command in ('create', 'update', 'promotion') or (args.command == 'sku' and not snapshot)
    if not local_change and (args.sync_result or args.output):
        raise ValueError('--sync-result 和 --output 仅用于 prepare-main-change')
    if missing or not python_ok or (not (local_change or control_command) and (not playwright_ok or (not snapshot and not pillow_ok))):
        raise ValueError('本机依赖不完整，请先运行 doctor')
    if needs_lark and not lark_ok:
        raise ValueError('当前命令涉及飞书多维表读写，但 PATH 中未找到 lark-cli')
    if not args.workdir or not args.config: raise ValueError('需显式 --workdir 和 --config')
    work = Path(args.workdir).expanduser().resolve()
    if work == PACKAGE or work.is_relative_to(PACKAGE): raise ValueError('工作目录必须在Skill目录之外')
    config_path = Path(args.config).expanduser()
    if not config_path.is_absolute(): config_path = work / config_path
    config_path = config_path.resolve()
    if not config_path.is_relative_to(work): raise ValueError('配置必须位于本次工作目录内')
    config = json.loads(config_path.read_text(encoding='utf-8'))
    required = ('shop_name','window_id','product_record') if control_command else ('shop_name','window_id','product_record','bit_api') if snapshot else ('base_id','product_table','product_record') if local_change else (
        'base_id','product_table','sku_table','product_record','shop_name','source_shop','window_id','bit_api')
    for key in required:
        value = config.get(key)
        if not isinstance(value,str) or not value.strip() or 'YOUR_' in value:
            raise ValueError('先填写自己的配置：'+key)
    if config.get('identity', 'bot') not in ('user','bot'): raise ValueError('identity须为user或bot')
    # 仅配置本进程，不修改系统环境或MCP配置。
    os.environ['XHS_PRODUCT_WORKDIR'] = str(work)
    os.environ['PYTHONUTF8'] = '1'
    work.mkdir(parents=True, exist_ok=True)
    os.chdir(work); sys.path.insert(0, str(RUNTIME))
    if control_command:
        if rest: raise ValueError('控制命令包含不适用参数')
        if args.command == 'control-status' and (args.confirm or args.reason):
            raise ValueError('状态读取不接受解除停机参数')
        from operation_control import control_status, acknowledge_stop
        result = (control_status(work,config) if args.command == 'control-status'
                  else acknowledge_stop(work,config,args.confirm,args.reason))
        print(json.dumps(result,ensure_ascii=False));return result
    if args.confirm or args.reason:
        raise ValueError('confirm/reason仅用于解除停机')
    if local_change:
        if rest or not args.sync_result or not args.output:
            raise ValueError('prepare-main-change需明确--sync-result和--output，不执行外部操作')
        from main_assets import build_main_change, validate_main_change
        from product_state import atomic_json
        source = Path(args.sync_result).expanduser().resolve()
        output = Path(args.output).expanduser().resolve()
        if not output.is_relative_to(work) or output == source:
            raise ValueError('输出须在工作目录内，且不能覆盖上游输入')
        payload = json.loads(source.read_text(encoding='utf-8'))
        if not isinstance(payload,dict) or payload.get('status') != 'complete':
            raise ValueError('需要上游已成功的同步结果或完整主图回执')
        if isinstance(payload.get('main_change'),dict):
            change = validate_main_change(payload['main_change'])
        elif 'schema_version' in payload:
            change = validate_main_change(payload)
        else:
            keys = ('target','source_version','operation','approval_fingerprint',
                    'previous_attachments','incoming_assets','final_attachments')
            if any(k not in payload for k in keys):
                raise ValueError('上游结果缺少before/incoming等构造依据，不能从完整字段猜测')
            change = build_main_change(**{k:payload[k] for k in keys})
        expected = (config['base_id'],config['product_table'],config['product_record'])
        if tuple(change[k] for k in ('base_id','product_table_id','product_record')) != expected:
            raise ValueError('主图回执目标与本机任务配置不符')
        if output.exists() and json.loads(output.read_text(encoding='utf-8')) != change:
            raise ValueError('输出已有不同回执，请为新任务指定独立路径')
        atomic_json(output,change)
        result={'status':'prepared','main_change_file':str(output),'fingerprint':change['fingerprint'],
                'remote_writes':0}
        print(json.dumps(result,ensure_ascii=False));return result
    call_args = ['--config',str(config_path),*rest]
    from operation_control import ProductRun
    recovery = snapshot or sku_recovery or (args.command == 'update' and any(value == '--resume' or value.startswith('--resume=') for value in rest))
    allow_result_writeback = args.command == 'update' and recovery and '--apply' in rest and '--writeback' in rest
    with ProductRun(config,work,args.command,recovery=recovery,allow_result_writeback=allow_result_writeback):
        if args.command == 'create':
            import optimized_uploader
            sys.argv = ['optimized_uploader.py', *rest, '--config',str(config_path)]
            return optimized_uploader._legacy_main()
        if args.command == 'update':
            import product_updates
            return product_updates.main(call_args)
        if args.command == 'sku':
            import sku_updates
            return sku_updates.main(call_args)
        import promotions
        return promotions.main(call_args)


if __name__ == '__main__':
    try:
        result = main()
        sys.exit(result if isinstance(result,int) else 0)
    except Exception as error:
        # Raw exceptions can contain platform request URLs or pasted delivery values.
        code = getattr(error, 'code', None)
        if code not in ('previous-result-needs-review', 'cooldown', 'clock-changed', 'continuous-budget', 'recovery-is-readonly'):
            code = 'validation-failed' if isinstance(error, ValueError) else 'io-failed' if isinstance(error, OSError) else 'operation-unconfirmed'
        print(json.dumps({'status':'blocked','error_code':code,'error_type':type(error).__name__,
                          'message':'商品步骤未完成，请根据本轮审计事件及原断点核对，不自动重试'}, ensure_ascii=False), file=sys.stderr)
        sys.exit(2)
