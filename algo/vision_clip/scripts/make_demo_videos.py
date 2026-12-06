#!/usr/bin/env python3
"""生成示例视频：.venv/bin/python scripts/make_demo_videos.py"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from vision_clip.demo_media import make_demo_videos  # noqa: E402


def main() -> int:
    for path in make_demo_videos():
        print(f"ok {path} {path.stat().st_size // 1024} KB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
