"""Read-only runtime check. Run with the same Python and cwd as the media worker."""

import importlib
import json
import platform
import stat
import sys
from pathlib import Path

root = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(root / "vision_clip"))
from config import DIM, MODEL_DIR, VARIANTS, variant_paths
sys.path.pop(0)
sys.path.insert(0, str(root))


def check(variant):
    checks = {}

    def record(key, state, detail):
        checks[key] = {"state": state, "detail": detail}

    python_ok = (3, 10) <= sys.version_info < (3, 14)
    python_requirement = "需要 Python 3.10–3.13（推荐 3.12）"
    record("python", "ready" if python_ok else "error",
           f"{platform.python_version()} · {sys.executable}" + ("" if python_ok else f"（{python_requirement}）"))
    dependencies = ("onnxruntime", "numpy", "PIL", "tokenizers", "huggingface_hub", "onnx", "psutil")
    versions, problems = {}, []
    if python_ok:
        for name in dependencies:
            try:
                module = importlib.import_module(name)
                if name == "onnxruntime" and "CPUExecutionProvider" not in module.get_available_providers():
                    raise RuntimeError("缺少 CPU 推理支持")
                versions[name] = module.__version__
            except Exception as exc:
                problems.append(f"{name}: {exc}")
        if not problems:
            try:
                import vision_clip.cli
            except Exception as exc:
                problems.append(f"视觉模块：{exc}")
    record("dependencies", "skipped" if not python_ok else "error" if problems else "ready",
           python_requirement if not python_ok else "；".join(problems) if problems else
           " · ".join(f"{'Pillow' if name == 'PIL' else name} {versions[name]}"
                      for name in ("onnxruntime", "numpy", "PIL", "tokenizers")))

    if variant not in VARIANTS:
        for key in ("vision", "text", "tokenizer", "inference"):
            record(key, "skipped", f"不支持模型版本 {variant}，可用版本：{'、'.join(VARIANTS)}")
        return checks

    vision, text = variant_paths(variant)
    for key, path in (("vision", vision), ("text", text), ("tokenizer", MODEL_DIR / "tokenizer.json")):
        try:
            info = path.stat()
            if not stat.S_ISREG(info.st_mode) or info.st_size == 0:
                raise ValueError("不是有效的非空文件")
            with path.open("rb") as stream:
                stream.read(1)
            size = f"{info.st_size / 1024**2:.1f} MB" if info.st_size >= 1024**2 else f"{info.st_size / 1024:.0f} KB"
            record(key, "ready", f"{path.resolve()} · {size}")
        except FileNotFoundError:
            record(key, "missing", f"未找到 {path.resolve()}")
        except (OSError, ValueError) as exc:
            record(key, "error", f"{path.resolve()}：{exc}")

    if all(checks[key]["state"] == "ready" for key in ("dependencies", "vision", "text", "tokenizer")):
        try:
            import numpy as np
            from PIL import Image
            from vision_clip import ChineseClip

            clip = ChineseClip(variant, threads=2)
            image = clip.encode_images([Image.new("RGB", (224, 224), "green")])
            text = clip.encode_texts(["绿色图片"])
            for name, vector in (("图像", image), ("文本", text)):
                if vector.shape != (1, DIM) or not np.isfinite(vector).all() or not np.linalg.norm(vector):
                    raise RuntimeError(f"{name}编码未产生有效的 {DIM} 维向量")
            record("inference", "ready", f"图像与中文文本均成功生成 {DIM} 维向量")
        except Exception as exc:
            record("inference", "error", str(exc)[:500] or type(exc).__name__)
    else:
        record("inference", "skipped", "模型文件和 Python 依赖可用后才能验证推理")
    return checks


if __name__ == "__main__":
    print(json.dumps(check(sys.argv[1]), ensure_ascii=False))
