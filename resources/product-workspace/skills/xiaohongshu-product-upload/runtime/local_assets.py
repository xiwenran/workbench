"""只读复用已核验本机素材，不包含素材生产配置或上传入口。"""
import json
import os
from pathlib import Path
from product_state import digest_file

WORK_ROOT = Path(os.environ.get('XHS_PRODUCT_WORKDIR') or Path(__file__).resolve().parent).expanduser().resolve()
SYNC_INDEX_ROOT = WORK_ROOT / 'sync-integration' / 'asset-index'


def local_asset_path(attachment, owner, config):
    base_id = config.get('base_id')
    if not base_id: return None
    root = Path(config.get('asset_index_dir') or SYNC_INDEX_ROOT)
    if not root.is_absolute(): root = WORK_ROOT / root
    for index_path in sorted(root.glob('rec*.json')):
        index = json.loads(index_path.read_text(encoding='utf-8'))
        identity = index.get('identity', {}); product = identity.get('product_record')
        if not base_id or identity.get('base_id') != base_id or not isinstance(product, str):
            raise ValueError('本地素材索引身份与配置不符')
        if owner == product + '-main': key = 'main:' + product
        elif owner in (product + '-details', product + '-detail'): key = 'detail:' + product
        else: key = 'sku:' + owner
        for asset in index.get('groups', {}).get(key, {}).get('assets', []):
            if asset['file_token'] != attachment['file_token'] or asset['bytes'] != attachment.get('size'): continue
            for source in asset.get('local_paths', []):
                path = Path(source)
                if path.is_symlink(): continue
                if path.is_file() and path.stat().st_size == asset['bytes'] and digest_file(path) == asset['sha256']:
                    return str(path.resolve())
    return None
