"""小红书商品上传统一入口，运行产物固定在显式工作目录。"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sys

sys.dont_write_bytecode = True
PACKAGE = Path(__file__).resolve().parents[1]
RUNTIME = PACKAGE / 'runtime'
MODULES = ('uploader', 'optimized_uploader', 'product_updates', 'sku_updates', 'promotions',
           'promotion_browser', 'promotion_results', 'promotion_rules', 'product_state',
           'browser_pages', 'sku_order', 'delivery_shares', 'local_assets', 'main_assets')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['doctor', 'create', 'update', 'sku', 'promotion', 'prepare-main-change'])
    parser.add_argument('--workdir', help='运行数据目录，不得位于Skill目录内')
    parser.add_argument('--config', help='本机配置，位于工作目录内；不含认证凭据')
    parser.add_argument('--sync-result', help='已获授权的上游成功同步结果；本命令不执行同步')
    parser.add_argument('--output', help='本地输出回执，须位于工作目录内')
    args, rest = parser.parse_known_args(argv)
    missing = [n + '.py' for n in MODULES if not (RUNTIME / (n + '.py')).is_file()]
    python_ok = sys.version_info >= (3, 10)
    playwright_ok = importlib.util.find_spec('playwright') is not None
    pillow_ok = importlib.util.find_spec('PIL') is not None
    lark_ok = shutil.which('lark-cli') is not None
    if args.command == 'doctor':
        result = {'python_3_10_or_later':python_ok, 'runtime_missing':missing,
                  'playwright_installed':playwright_ok, 'pillow_installed':pillow_ok, 'lark_cli_on_path':lark_ok,
                  'real_connections_checked':False,
                  'connection_steps':['飞书授权及表权限', '比特本机API与指定店铺窗口', '千帆店铺登录', '百度网盘Skill的独立MCP授权']}
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0 if python_ok and not missing and playwright_ok and pillow_ok and lark_ok else 2
    local_change = args.command == 'prepare-main-change'
    if not local_change and (args.sync_result or args.output):
        raise ValueError('--sync-result和--output仅用于prepare-main-change')
    if missing or not python_ok or (not local_change and (not playwright_ok or not pillow_ok or not lark_ok)):
        raise ValueError('本机依赖不完整，先运行 doctor')
    if not args.workdir or not args.config: raise ValueError('需显式 --workdir 和 --config')
    work = Path(args.workdir).expanduser().resolve()
    if work == PACKAGE or work.is_relative_to(PACKAGE): raise ValueError('工作目录必须在Skill目录之外')
    config_path = Path(args.config).expanduser()
    if not config_path.is_absolute(): config_path = work / config_path
    config_path = config_path.resolve()
    if not config_path.is_relative_to(work): raise ValueError('配置必须位于本次工作目录内')
    config = json.loads(config_path.read_text(encoding='utf-8'))
    required = ('base_id','product_table','product_record') if local_change else (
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
    except (ValueError, OSError, RuntimeError) as error:
        print(json.dumps({'status':'blocked','error':str(error)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(2)
