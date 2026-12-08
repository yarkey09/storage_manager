#!/usr/bin/env bash
# 一键初始化 vision_clip；只写入本目录。
set -euo pipefail
cd "$(dirname "$0")/.."

# 设置页只准备正在使用的模型，不下载演示素材。
runtime_variant=""
model_options=()
if [ "${1:-}" = "--runtime" ]; then
  runtime_variant="${2:-}"
  case "$runtime_variant" in int8|fp32) ;; *) echo "不支持模型版本：$runtime_variant" >&2; exit 2 ;; esac
  model_options=(--variants "$runtime_variant")
  if [ "${3:-}" = "--force-model" ]; then
    model_options+=(--force)
  fi
fi

# Keep Python within the versions covered by ONNX Runtime across Intel and Apple Silicon Macs.
require_python() {
  "$1" -c 'import sys; sys.exit(0 if (3, 10) <= sys.version_info < (3, 14) else 1)' 2>/dev/null
}

find_python() {
  local candidate executable
  for candidate in python3.12 python3.13 python3.11 python3.10 python3; do
    executable=$(command -v "$candidate") || continue
    # On a clean Mac /usr/bin/python3 may be an installer shim, not Python.
    if [[ "$OSTYPE" == darwin* && "$executable" == /usr/bin/python3 ]] && ! /usr/bin/xcode-select -p >/dev/null 2>&1; then
      continue
    fi
    if require_python "$executable"; then
      printf '%s\n' "$candidate"
      return
    fi
  done
  return 1
}

# Used by the settings check; does not install packages or download Python.
if [ "${1:-}" = "--probe-python" ]; then
  if require_python .venv/bin/python; then printf 'venv\n'
  elif candidate=$(find_python); then printf 'system:%s\n' "$candidate"
  elif command -v uv >/dev/null 2>&1; then printf 'uv\n'
  else printf 'missing\n'
  fi
  exit 0
fi

setup_phase() {
  if [ -n "$runtime_variant" ]; then printf 'CUBBY_SETUP_PHASE:%s\n' "$1"
  else printf '%s\n' "$1"
  fi
}

# 旧环境若由更老版本 Python 创建，先重建，避免 onnxruntime 安装失败。
if [ -n "$runtime_variant" ] && [ -n "${VISION_CLIP_PYTHON:-}" ]; then
  # 使用后端指定的解释器下载模型，不修改用户自己的 Python 环境。
  if ! require_python "$VISION_CLIP_PYTHON" || ! "$VISION_CLIP_PYTHON" -c 'import vision_clip.cli, psutil'; then
    echo "请先为指定的 Python（$VISION_CLIP_PYTHON）安装 requirements.txt 中的依赖" >&2
    exit 2
  fi
  setup_phase "准备 Chinese-CLIP 模型（缺失时会联网下载）"
  "$VISION_CLIP_PYTHON" scripts/fetch_model.py "${model_options[@]}"
  exit 0
fi

if ! require_python .venv/bin/python; then
  PYTHON="${VISION_CLIP_PYTHON:-}"
  if [ -z "$PYTHON" ]; then
    PYTHON=$(find_python) || PYTHON=""
  fi
  if [ -z "$PYTHON" ] && ! command -v uv >/dev/null 2>&1; then
    echo "需要 Python 3.10–3.13（推荐 3.12）。macOS 可运行 brew install python@3.12。" >&2
    exit 1
  fi
fi

if { [ -e .venv/bin/python ] || [ -L .venv/bin/python ]; } && ! require_python .venv/bin/python; then
  echo "检测到旧版本 Python 环境，正在重建 .venv…"
  rm -rf .venv
fi

if ! require_python .venv/bin/python; then
  setup_phase "创建 Python 环境"
fi
if command -v uv >/dev/null 2>&1; then
  if ! require_python .venv/bin/python; then
    if [ -n "$PYTHON" ]; then
      uv venv --allow-existing .venv --python "$(command -v "$PYTHON")"
    else
      uv venv --allow-existing .venv --python 3.12
    fi
  fi
  setup_phase "安装 Python 依赖"
  uv pip install --python .venv/bin/python -r requirements.txt
else
  if ! require_python .venv/bin/python; then
    "$PYTHON" -m venv .venv
  fi
  setup_phase "安装 Python 依赖"
  .venv/bin/python -m pip --disable-pip-version-check install -r requirements.txt
fi

if [ -n "$runtime_variant" ]; then
  setup_phase "准备 Chinese-CLIP 模型（缺失时会联网下载）"
  .venv/bin/python scripts/fetch_model.py "${model_options[@]}"
  exit 0
fi

.venv/bin/python scripts/fetch_model.py
.venv/bin/python scripts/fetch_samples.py
if command -v ffmpeg >/dev/null 2>&1; then
  .venv/bin/python scripts/make_demo_videos.py
fi
.venv/bin/python -m vision_clip doctor
