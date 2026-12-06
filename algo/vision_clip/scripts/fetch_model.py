#!/usr/bin/env python3
"""下载 Chinese-CLIP ONNX 并拆分。用法：.venv/bin/python scripts/fetch_model.py"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from vision_clip.config import VARIANTS  # noqa: E402
from vision_clip.download import ensure_model  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--variants", nargs="*", default=list(VARIANTS))
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--keep-full", action="store_true")
    args = parser.parse_args()
    meta = ensure_model(tuple(args.variants), force=args.force, keep_full=args.keep_full)
    for row in meta["variants"]:
        print(
            f"{row['variant']:5} {row['model_id']:28} "
            f"vision={row['vision_mb']:6.1f}MB text={row['text_mb']:6.1f}MB"
        )
    print(f"模型目录：{Path(__file__).resolve().parent.parent / 'models'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
