"""主图的纯数据合同与有序资源合并；不包含账号或平台依赖。"""
import hashlib
import re

from product_state import canonical, digest_file

MAIN_OPERATIONS = ('replace_cover', 'append', 'replace_all')


def main_contract(paths, target, operation, source_versions, previous):
    """确认边界的可复算记录；记录本身不能证明人类已批准。"""
    if operation not in MAIN_OPERATIONS:
        raise ValueError('主图需明确 replace_cover / append / replace_all')
    if not isinstance(target, dict) or not target or not isinstance(previous, list):
        raise ValueError('主图确认缺少目标身份或预期旧主图')
    hashes = [digest_file(path) for path in paths]
    if len(hashes)!=len(set(hashes)): raise ValueError('本轮主图文件内容重复')
    if not hashes or (operation == 'replace_cover' and len(hashes) != 1):
        raise ValueError('换首图必须恰好一张，主图素材不得为空')
    content = dict(target=target, operation=operation, ordered_sha256=hashes,
                   count=len(hashes), source_versions=source_versions, previous=previous)
    return {**content, 'fingerprint': hashlib.sha256(canonical(content).encode()).hexdigest()}


def verify_main_contract(approved, candidate):
    if not isinstance(approved, dict) or approved != candidate:
        raise ValueError('主图素材、顺序、目标、操作或旧版本与确认记录不符')


def merge_main_resources(previous, incoming, operation):
    if operation not in MAIN_OPERATIONS: raise ValueError('主图操作必须明确选择')
    if operation == 'replace_cover':
        if len(incoming) != 1 or not previous: raise ValueError('换首图需要旧主图和一张新首图')
        result = list(incoming) + list(previous[1:])
    elif operation == 'append':
        if not previous: raise ValueError('补图需要已有首图')
        result = list(previous) + list(incoming)
    else: result = list(incoming)
    if not 1 <= len(result) <= 10: raise ValueError('最终主图数量须为 1 至 10')
    tokens=[value.get('file_token',value.get('image_id')) if isinstance(value,dict) else value for value in result]
    known=[value for value in tokens if value is not None]
    if len(known)!=len(set(known)): raise ValueError('最终主图资源重复，禁止重复追加')
    return result


def attachment_summary(attachments):
    return [{key:asset.get(key) for key in ('file_token','name','size')} for asset in attachments]


def signed_main_change(content):
    return {**content,'fingerprint':hashlib.sha256(canonical(content).encode()).hexdigest()}


def validate_main_change(receipt):
    fields={'schema_version','status','base_id','product_table_id','product_record','source_version',
            'operation','approval_fingerprint','incoming_assets','final_attachments','fingerprint'}
    if not isinstance(receipt,dict) or set(receipt)!=fields or receipt['schema_version']!=1 or receipt['status']!='complete':
        raise ValueError('需提供完整成功的可携带主图变更回执')
    content={key:value for key,value in receipt.items() if key!='fingerprint'}
    if receipt!=signed_main_change(content): raise ValueError('主图变更回执指纹不符')
    if receipt['operation'] not in MAIN_OPERATIONS: raise ValueError('主图变更回执操作不明确')
    if any(not isinstance(receipt[key],str) or not receipt[key] for key in
           ('base_id','product_table_id','product_record','source_version','approval_fingerprint')):
        raise ValueError('主图变更回执缺少明确目标、源版本或批准指纹')
    incoming=receipt['incoming_assets'];final=receipt['final_attachments']
    if not isinstance(incoming,list) or not incoming or not isinstance(final,list):
        raise ValueError('主图变更回执缺少新素材或最终附件')
    if any(not isinstance(a,dict) or set(a)!={'file_token','name','size'} for a in final):
        raise ValueError('主图变更回执最终附件格式不符')
    merge_main_resources([],final,'replace_all')
    final_tokens=[value.get('file_token') for value in final]
    if any(not isinstance(token,str) or not token for token in final_tokens):
        raise ValueError('主图变更回执最终附件token无效')
    for asset in incoming:
        if (not isinstance(asset,dict) or set(asset)!={'file_token','sha256','bytes','name'}
                or asset['file_token'] not in final_tokens or type(asset['bytes']) is not int or asset['bytes']<=0
                or not isinstance(asset['name'],str) or not asset['name']
                or not isinstance(asset['sha256'],str) or not re.fullmatch('[0-9a-f]{64}',asset['sha256'])):
            raise ValueError('主图变更回执新素材不完整')
        target=final[final_tokens.index(asset['file_token'])]
        if (target['name'],target['size'])!=(asset['name'],asset['bytes']):
            raise ValueError('主图变更回执新素材元数据与最终附件不符')
    tokens=[asset['file_token'] for asset in incoming]
    if len(tokens)!=len(set(tokens)): raise ValueError('主图变更回执新素材重复')
    if len({asset['sha256'] for asset in incoming})!=len(incoming): raise ValueError('主图变更回执新素材内容重复')
    if receipt['operation']=='replace_cover' and len(incoming)!=1:
        raise ValueError('换首图变更回执必须恰好一张新图')
    expected=(final_tokens[:1] if receipt['operation']=='replace_cover' else
              final_tokens[-len(tokens):] if receipt['operation']=='append' else final_tokens)
    if expected!=tokens: raise ValueError('主图变更回执incoming顺序与操作或最终附件不符')
    return receipt


def build_main_change(target, source_version, operation, approval_fingerprint,
                      previous_attachments, incoming_assets, final_attachments):
    """从可信同步回读构造可携带回执；不读取文件、不写远端、不推断批准。"""
    if not isinstance(target,dict) or set(target)!={'base_id','product_table_id','product_record'}:
        raise ValueError('主图回执目标必须明确Base、商品表和商品记录')
    if not isinstance(previous_attachments,list) or not isinstance(incoming_assets,list):
        raise ValueError('主图回执需要明确before和incoming，不能猜测')
    if any(not isinstance(a,dict) or not isinstance(a.get('file_token'),str) or not a['file_token'] for a in previous_attachments):
        raise ValueError('主图回执before缺少有效附件token')
    incoming_summary=[{'file_token':a.get('file_token'),'name':a.get('name'),'size':a.get('bytes')}
                      for a in incoming_assets if isinstance(a,dict)]
    if len(incoming_summary)!=len(incoming_assets): raise ValueError('主图incoming格式不符')
    expected=merge_main_resources(attachment_summary(previous_attachments),incoming_summary,operation)
    if final_attachments!=expected:
        raise ValueError('主图最终回读与before/incoming/operation不一致')
    return validate_main_change(signed_main_change(dict(schema_version=1,status='complete',**target,
        source_version=source_version,operation=operation,approval_fingerprint=approval_fingerprint,
        incoming_assets=incoming_assets,final_attachments=final_attachments)))
