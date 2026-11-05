"""素材进程缓存的身份、变更与字节核验回归。"""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode=True
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'runtime'))
import local_assets as assets


class LocalAssetTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name).resolve()
        self.file=self.root/'image.png';self.file.write_bytes(b'original')
        self.index=self.root/'rec-product.json'
        self.asset={'file_token':'token','bytes':8,'sha256':hashlib.sha256(b'original').hexdigest(),
                    'local_paths':[str(self.file)]}
        self.data={'identity':{'base_id':'base','product_record':'p'},
                   'groups':{'sku:r':{'assets':[self.asset]}}}
        self.save_index()
        self.config={'base_id':'base','asset_index_dir':str(self.root)}
        self.attachment={'file_token':'token','size':8}
        assets.parsed_indexes.cache_clear();assets.verified_file.cache_clear()

    def save_index(self):self.index.write_text(json.dumps(self.data))
    def lookup(self):return assets.local_asset_path(self.attachment,'r',self.config)

    def test_unchanged_image_is_hashed_only_once(self):
        with patch.object(assets,'digest_file',wraps=assets.digest_file) as digest:
            self.assertEqual(self.lookup(),str(self.file))
            self.assertEqual(self.lookup(),str(self.file))
        self.assertEqual(digest.call_count,1)
        self.assertEqual(assets.parsed_indexes.cache_info().misses,1)

    def test_same_size_changed_bytes_invalidate_hash_cache(self):
        self.assertIsNotNone(self.lookup())
        self.file.write_bytes(b'modified')
        self.assertIsNone(self.lookup())

    def test_index_content_change_invalidates_parsed_cache(self):
        self.assertIsNotNone(self.lookup())
        self.asset['file_token']='other';self.save_index()
        self.assertIsNone(self.lookup())
        self.assertEqual(assets.parsed_indexes.cache_info().misses,2)

    def test_index_addition_and_removal_invalidate_cache(self):
        self.assertIsNotNone(self.lookup())
        other=self.root/'rec-other.json';other.write_text(json.dumps({'identity':{'base_id':'base','product_record':'other'},'groups':{}}))
        self.assertIsNotNone(self.lookup())
        other.unlink()
        self.assertIsNotNone(self.lookup())
        self.assertEqual(assets.parsed_indexes.cache_info().misses,3)
        self.assertEqual(assets.parsed_indexes.cache_info().currsize,1)

    def test_base_identity_is_rechecked_on_cache_hit(self):
        self.assertIsNotNone(self.lookup())
        with self.assertRaisesRegex(ValueError,'身份'):
            assets.local_asset_path(self.attachment,'r',{**self.config,'base_id':'foreign'})

    def test_other_owner_and_attachment_do_not_reuse_same_file(self):
        self.assertIsNone(assets.local_asset_path(self.attachment,'other',self.config))
        self.assertIsNone(assets.local_asset_path({'file_token':'other','size':8},'r',self.config))

    def test_symlink_and_deleted_image_are_not_reused(self):
        linked=self.root/'linked.png';linked.symlink_to(self.file)
        self.asset['local_paths']=[str(linked)];self.save_index()
        self.assertIsNone(self.lookup())
        linked.unlink();self.asset['local_paths']=[str(self.file)];self.save_index()
        self.assertIsNotNone(self.lookup())
        self.file.unlink()
        self.assertIsNone(self.lookup())

    def test_file_change_during_hash_fails_explicitly(self):
        def changed(path):
            self.file.write_bytes(b'modified')
            return self.asset['sha256']
        with patch.object(assets,'digest_file',side_effect=changed):
            with self.assertRaisesRegex(ValueError,'期间'):
                self.lookup()

    def test_bad_json_is_not_silently_cached_as_empty(self):
        self.index.write_text('{broken')
        with self.assertRaises(ValueError):self.lookup()


if __name__=='__main__':unittest.main()
