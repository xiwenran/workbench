"""Compute a preview from a private mirror using the pinned capture source."""
import json
import os
from pathlib import Path
import runpy
import sys
import types


if os.name == "nt":
    # The original module imports fcntl, but the pure computation takes no lock.
    sys.modules["fcntl"] = types.ModuleType("fcntl")

root = Path.cwd()
capture = runpy.run_path(str(root / "scripts/obsidian_capture/capture.py"))
protocol = capture["load_write_protocol"](root / "protocol.json")
draft = (root / "draft.md").read_bytes().decode("utf-8")
result = capture["_compute_write"](protocol, draft, vault=root / "mirror")

if result.blocked:
    print(json.dumps({"blocked": result.message}))
else:
    print(json.dumps({"content": result.after_text, "diff": result.diff}, ensure_ascii=False))
