#!/usr/bin/env python3
"""可选校验：OFA-Sys PyTorch 权重 vs 本地 ONNX 拆分模型。

需要先安装 requirements-parity.txt。会下载约 718MB PyTorch 权重。
用法：.venv/bin/python scripts/verify_torch_parity.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from vision_clip.clip import ChineseClip  # noqa: E402
from vision_clip.config import OUTPUT_DIR, PROJECT_DIR, SOURCE_REPO  # noqa: E402
from vision_clip.image import load_image  # noqa: E402


def cosine(left: np.ndarray, right: np.ndarray) -> float:
    left = left / np.linalg.norm(left)
    right = right / np.linalg.norm(right)
    return float(left @ right)


def main() -> int:
    import torch
    from transformers import ChineseCLIPModel, ChineseCLIPProcessor

    image_path = PROJECT_DIR / "samples" / "raw" / "picsum-1025.jpg"
    text = "一只裹着毛毯的八哥犬"
    image, _ = load_image(image_path)

    model = ChineseCLIPModel.from_pretrained(SOURCE_REPO)
    processor = ChineseCLIPProcessor.from_pretrained(SOURCE_REPO)
    model.eval()
    with torch.no_grad():
        image_inputs = processor(images=image, return_tensors="pt")
        image_out = model.get_image_features(**image_inputs)
        image_features = (
            image_out.pooler_output[0].numpy()
            if hasattr(image_out, "pooler_output")
            else image_out[0].numpy()
        )
        text_inputs = processor(text=[text], padding=True, return_tensors="pt")
        text_out = model.get_text_features(**text_inputs)
        text_features = (
            text_out.pooler_output[0].numpy()
            if hasattr(text_out, "pooler_output")
            else text_out[0].numpy()
        )

    result = {"source": SOURCE_REPO, "text": text, "variants": {}}
    for variant in ["fp32", "int8"]:
        clip = ChineseClip(variant=variant)
        onnx_image = clip.encode_images([image])[0]
        onnx_text = clip.encode_texts([text])[0]
        result["variants"][variant] = {
            "image_cosine": round(cosine(onnx_image, image_features), 6),
            "text_cosine": round(cosine(onnx_text, text_features), 6),
        }
        print(variant, result["variants"][variant])

    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    target = OUTPUT_DIR / "parity.json"
    target.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"saved {target}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
