#!/usr/bin/env python3
"""本地轻量热更新脚本单元测试。"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

SCRIPT_PATH = Path(__file__).resolve().parent / "apply-local-overlay.py"
SPEC = importlib.util.spec_from_file_location("apply_local_overlay", SCRIPT_PATH)
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class ApplyLocalOverlayTests(unittest.TestCase):
    def _make_fake_repo(self, root: Path, html: str = "<html>v1</html>") -> Path:
        root.mkdir(parents=True, exist_ok=True)
        (root / "package.json").write_text('{"version": "1.1.0"}\n', encoding="utf-8")
        (root / "web/dist/assets").mkdir(parents=True, exist_ok=True)
        (root / "web/dist/index.html").write_text(html, encoding="utf-8")
        (root / "web/dist/assets/app.js").write_text("console.log('ok');", encoding="utf-8")
        for name in MOD.PRODUCT_SKILLS:
            skill_dir = root / "resources/product-workspace/skills" / name
            (skill_dir / "__pycache__").mkdir(parents=True, exist_ok=True)
            (skill_dir / "SKILL.md").write_text(f"# {name}\n", encoding="utf-8")
            (skill_dir / "__pycache__/junk.pyc").write_bytes(b"pyc")
        return root

    def _make_fake_app(self, root: Path, version: str = "v1.1.0 (cf7b0e4b)") -> Path:
        app = root / "工作台.app"
        res = app / "Contents/Resources"
        res.mkdir(parents=True, exist_ok=True)
        (res / "candidate.json").write_text(json.dumps({"version": version}), encoding="utf-8")
        return app

    def test_apply_writes_valid_manifest_rotates_previous_and_clears(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = self._make_fake_repo(base / "repo", "<html>v1</html>")
            app = self._make_fake_app(base)
            app_data = base / "app_data"

            with mock.patch.object(MOD, "detect_rust_changes_since", return_value=[]), mock.patch.object(
                MOD,
                "run_cmd",
                side_effect=[
                    mock.Mock(stdout="8c4fb240\n"),
                    mock.Mock(stdout=""),
                    mock.Mock(stdout="9999aaaa\n"),
                    mock.Mock(stdout=""),
                ],
            ):
                r1 = MOD.apply_overlay(repo, app_data, app)
                self.assertTrue(r1["ok"])
                self.assertEqual(r1["version"], "v1.1.0 (8c4fb240)")
                self.assertEqual(set(r1["syncedSkills"]), set(MOD.PRODUCT_SKILLS))

                active = app_data / "updates/active"
                manifest = json.loads((active / "manifest.json").read_text(encoding="utf-8"))
                self.assertEqual(manifest["schemaVersion"], 1)
                self.assertEqual(manifest["minHostVersion"], "1.1.0")
                self.assertEqual(
                    manifest["overlay"]["rendererIndexSha256"],
                    MOD.sha256_file(active / "renderer/index.html"),
                )
                self.assertFalse((active / "product-workspace/skills/xiaohongshu-shop-ops/__pycache__").exists())

                # 第二次写入自动轮转旧版到 previous
                (repo / "web/dist/index.html").write_text("<html>v2</html>", encoding="utf-8")
                r2 = MOD.apply_overlay(repo, app_data, app)
                self.assertEqual(r2["version"], "v1.1.0 (9999aaaa)")
                self.assertEqual((app_data / "updates/previous/renderer/index.html").read_text(encoding="utf-8"), "<html>v1</html>")
                self.assertEqual((app_data / "updates/active/renderer/index.html").read_text(encoding="utf-8"), "<html>v2</html>")

            # 清空回退
            cleared = MOD.clear_overlay(app_data)
            self.assertTrue(cleared["ok"])
            self.assertFalse((app_data / "updates/active").exists())

    def test_blocks_when_rust_changes_detected_unless_forced(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repo = self._make_fake_repo(base / "repo")
            app = self._make_fake_app(base)
            app_data = base / "app_data"

            with mock.patch.object(
                MOD,
                "detect_rust_changes_since",
                return_value=["apps/desktop-rust/src/backend/rongjing.rs"],
            ):
                with self.assertRaises(RuntimeError) as ctx:
                    MOD.apply_overlay(repo, app_data, app)
                self.assertIn("Rust 宿主代码改动", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
