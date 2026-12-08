"""Chinese-CLIP ONNX 下载与 vision/text 子图拆分。"""

from __future__ import annotations

import json
from pathlib import Path

from huggingface_hub import hf_hub_download
from onnx.utils import extract_model

from .config import (
    MODEL_DIR,
    MODEL_KEY,
    MODEL_LICENSE,
    ONNX_REPO,
    SOURCE_REPO,
    VARIANTS,
    variant_paths,
)

COMMON_FILES = (
    "tokenizer.json",
    "config.json",
    "preprocessor_config.json",
    "tokenizer_config.json",
    "special_tokens_map.json",
    "vocab.txt",
)
FULL_FILES = {
    "fp32": "onnx/model.onnx",
    "int8": "onnx/model_quantized.onnx",
}


def ensure_common_files(force: bool = False) -> None:
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    for filename in COMMON_FILES:
        target = MODEL_DIR / filename
        if force or not target.exists():
            hf_hub_download(repo_id=ONNX_REPO, filename=filename, local_dir=MODEL_DIR, force_download=force)


def ensure_variant(variant: str, force: bool = False, keep_full: bool = False) -> dict:
    if variant not in VARIANTS:
        raise KeyError(f"未知变体：{variant}")
    vision_path, text_path = variant_paths(variant)
    if vision_path.exists() and text_path.exists() and not force:
        return {"variant": variant, "split": True, "downloaded": False}
    full_path = MODEL_DIR / FULL_FILES[variant]
    if force or not full_path.exists():
        hf_hub_download(
            repo_id=ONNX_REPO, filename=FULL_FILES[variant], local_dir=MODEL_DIR, force_download=force,
        )
    extract_model(
        str(full_path), str(vision_path), ["pixel_values"], ["image_embeds"]
    )
    extract_model(
        str(full_path), str(text_path), ["input_ids", "attention_mask"], ["text_embeds"]
    )
    if not keep_full:
        full_path.unlink(missing_ok=True)
    return {"variant": variant, "split": True, "downloaded": True}


def ensure_model(
    variants: tuple[str, ...] = tuple(VARIANTS), force: bool = False, keep_full: bool = False
) -> dict:
    ensure_common_files(force=force)
    rows = [
        ensure_variant(variant, force=force, keep_full=keep_full) for variant in variants
    ]
    meta = {
        "model_key": MODEL_KEY,
        "source_repo": SOURCE_REPO,
        "onnx_repo": ONNX_REPO,
        "license": MODEL_LICENSE,
        "variants": [],
    }
    for row in rows:
        variant = row["variant"]
        vision, text = variant_paths(variant)
        meta["variants"].append(
            {
                **row,
                "model_id": VARIANTS[variant].model_id,
                "precision": VARIANTS[variant].precision,
                "vision_file": str(vision.relative_to(MODEL_DIR)),
                "text_file": str(text.relative_to(MODEL_DIR)),
                "vision_mb": round(vision.stat().st_size / 1024 / 1024, 1),
                "text_mb": round(text.stat().st_size / 1024 / 1024, 1),
            }
        )
    (MODEL_DIR / "model-meta.json").write_text(
        json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return meta


def model_status() -> list[dict]:
    rows = []
    for key, spec in VARIANTS.items():
        vision, text = variant_paths(key)
        rows.append(
            {
                "variant": key,
                "model_id": spec.model_id,
                "ready": vision.exists() and text.exists(),
                "size_mb": round(
                    sum(
                        path.stat().st_size
                        for path in (vision, text)
                        if path.exists()
                    )
                    / 1024
                    / 1024,
                    1,
                ),
                "vision": str(vision),
                "text": str(text),
            }
        )
    return rows
