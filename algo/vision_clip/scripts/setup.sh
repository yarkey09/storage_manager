#!/usr/bin/env bash
# 一键初始化 vision_clip；只写入本目录。
set -euo pipefail
cd "$(dirname "$0")/.."

if command -v uv >/dev/null 2>&1; then
  uv venv .venv --python 3.12
  uv pip install --python .venv/bin/python -r requirements.txt
else
  python3 -m venv .venv
  .venv/bin/python -m pip install --upgrade pip
  .venv/bin/python -m pip install -r requirements.txt
fi

.venv/bin/python scripts/fetch_model.py
.venv/bin/python scripts/fetch_samples.py
if command -v ffmpeg >/dev/null 2>&1; then
  .venv/bin/python scripts/make_demo_videos.py
fi
.venv/bin/python -m vision_clip doctor
