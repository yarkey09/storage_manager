#!/usr/bin/env bash
# 一键初始化 vision_clip；只写入本目录。
set -euo pipefail
cd "$(dirname "$0")/.."

# onnxruntime>=1.20 要求 Python 3.10+。
require_python() {
  "$1" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null
}

# 旧环境若由更老版本 Python 创建，先重建，避免 onnxruntime 安装失败。
if [ -f .venv/bin/python ] && ! .venv/bin/python -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
  echo "检测到旧版本 Python 环境，正在重建 .venv…"
  rm -rf .venv
fi

if command -v uv >/dev/null 2>&1; then
  uv venv .venv --python 3.12
  uv pip install --python .venv/bin/python -r requirements.txt
else
  PYTHON="${VISION_CLIP_PYTHON:-}"
  if [ -n "$PYTHON" ] && ! require_python "$PYTHON"; then
    echo "VISION_CLIP_PYTHON 指定的 Python 版本过低（需要 3.10+）：$("$PYTHON" --version 2>&1)" >&2
    exit 2
  fi
  if [ -z "$PYTHON" ]; then
    for candidate in python3.12 python3.11 python3.10; do
      if command -v "$candidate" >/dev/null 2>&1 && require_python "$candidate"; then
        PYTHON="$candidate"
        break
      fi
    done
  fi
  [ -z "$PYTHON" ] && PYTHON="python3"
  if ! require_python "$PYTHON"; then
    echo "需要 Python 3.10+（onnxruntime>=1.20 不支持更旧版本），当前：$("$PYTHON" --version 2>&1)" >&2
    echo "请先安装 Python 3.12（brew install python@3.12）或安装 uv，然后重新运行本脚本。" >&2
    exit 1
  fi
  "$PYTHON" -m venv .venv
  .venv/bin/python -m pip install --upgrade pip
  .venv/bin/python -m pip install -r requirements.txt
fi

.venv/bin/python scripts/fetch_model.py
.venv/bin/python scripts/fetch_samples.py
if command -v ffmpeg >/dev/null 2>&1; then
  .venv/bin/python scripts/make_demo_videos.py
fi
.venv/bin/python -m vision_clip doctor
