"""Validate the fixed map in an isolated mirror with the bundled YAML parser."""

import json
from pathlib import Path

import yaml


class UniqueLoader(yaml.SafeLoader):
    pass


def mapping(loader, node):
    result = {}
    for key_node, value_node in node.value:
        key = loader.construct_object(key_node)
        if not isinstance(key, str) or key in result:
            raise ValueError("Invalid or duplicate YAML field")
        result[key] = loader.construct_object(value_node)
    return result


UniqueLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, mapping)
source = Path("map.yml").read_text(encoding="utf-8")
for index, token in enumerate(yaml.scan(source)):
    if index > 50000 or isinstance(token, (yaml.tokens.AnchorToken, yaml.tokens.AliasToken)):
        raise ValueError("Unsupported YAML token")
document = yaml.load(source, Loader=UniqueLoader)
print(json.dumps({key: document.get(key) for key in ("approved_living_docs", "mappings")},
                 ensure_ascii=False))
