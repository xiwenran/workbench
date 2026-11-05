"""进程内复用已核验素材，索引或文件变化后重新读取。"""
from functools import lru_cache
import json
import os
from pathlib import Path
from product_state import digest_file

WORK_ROOT = Path(os.environ.get('XHS_PRODUCT_WORKDIR') or Path(__file__).resolve().parent).expanduser().resolve()
SYNC_INDEX_ROOT = WORK_ROOT/'sync-integration/asset-index'


def file_stamp(path):
    value = path.stat()
    return (value.st_dev,value.st_ino,value.st_size,value.st_mtime_ns,value.st_ctime_ns)


@lru_cache(maxsize=1)
def parsed_indexes(signature):
    indexes = []
    for name, stamp in signature:
        path = Path(name)
        data = json.loads(path.read_text(encoding='utf-8'))
        if file_stamp(path) != stamp:
            raise ValueError('读取期间素材索引变化')
        if not isinstance(data,dict):
            raise ValueError('素材索引须为对象')
        indexes.append(data)
    return indexes


@lru_cache(maxsize=1024)
def verified_file(name, stamp, size, sha256):
    path = Path(name)
    matches = stamp[2] == size and digest_file(path) == sha256
    if file_stamp(path) != stamp:
        raise ValueError('核验期间素材文件变化')
    return matches


def local_asset_path(attachment, owner, config):
    base_id = config.get('base_id')
    if not base_id:
        return None
    root = Path(config.get('asset_index_dir') or SYNC_INDEX_ROOT)
    if not root.is_absolute():
        root = WORK_ROOT/root
    paths = sorted(root.glob('rec*.json'))
    if any(p.is_symlink() for p in paths):
        raise ValueError('素材索引不能为符号链接')
    signature = tuple((str(p.resolve()),file_stamp(p)) for p in paths)
    for index in parsed_indexes(signature):
        identity = index.get('identity',{})
        product = identity.get('product_record')
        if identity.get('base_id') != base_id or not isinstance(product,str):
            raise ValueError('本地素材索引身份与配置不符')
        if owner == product+'-main':
            key = 'main:'+product
        elif owner in (product+'-details',product+'-detail'):
            key = 'detail:'+product
        else:
            key = 'sku:'+owner
        for asset in index.get('groups',{}).get(key,{}).get('assets',[]):
            if asset['file_token'] != attachment['file_token'] or asset['bytes'] != attachment.get('size'):
                continue
            for source in asset.get('local_paths',[]):
                path = Path(source)
                if path.is_symlink() or not path.is_file():
                    continue
                stamp = file_stamp(path)
                if verified_file(str(path.resolve()),stamp,asset['bytes'],asset['sha256']):
                    if path.is_symlink() or file_stamp(path) != stamp:
                        raise ValueError('复用期间素材文件变化')
                    return str(path.resolve())
    return None
