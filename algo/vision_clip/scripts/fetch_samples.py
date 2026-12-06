#!/usr/bin/env python3
"""下载固定 ID 的示例照片。用法：.venv/bin/python scripts/fetch_samples.py"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from vision_clip.samples import fetch_samples  # noqa: E402


def main() -> int:
    manifest = fetch_samples()
    for row in manifest:
        print(f"ok {row['id']}")
    print(f"共 {len(manifest)} 张，manifest: samples/manifest.json")
    return 0 if manifest else 1


if __name__ == "__main__":
    raise SystemExit(main())
