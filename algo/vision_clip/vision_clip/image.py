"""图片解码与 Chinese-CLIP 预处理。"""

from __future__ import annotations

from pathlib import Path

import numpy as np
from PIL import Image, ImageOps

from .config import CLIP_MEAN, CLIP_STD, IMAGE_SIZE


def load_image(path: str | Path) -> tuple[Image.Image, dict]:
    """读取图片，应用 EXIF 方向，返回 RGB 图与轻量元数据。"""
    path = Path(path)
    with Image.open(path) as raw:
        image = ImageOps.exif_transpose(raw)
        if image.mode != "RGB":
            image = image.convert("RGB")
        image.load()
        meta = {
            "path": str(path),
            "width": image.width,
            "height": image.height,
            "format": raw.format or path.suffix.lstrip(".").upper(),
            "bytes": path.stat().st_size,
        }
    return image, meta


def preprocess_image(image: Image.Image, size: int = IMAGE_SIZE) -> np.ndarray:
    """按 ChineseCLIPFeatureExtractor 配置：直接缩放到 224×224，不使用中心裁剪。

    preprocessor_config.json 中 do_center_crop=false、size=224×224、resample=3
    （BICUBIC），随后 rescale 与 CLIP mean/std 归一化。返回 [1,3,224,224] float32。
    """
    if image.mode != "RGB":
        image = image.convert("RGB")
    if image.size != (size, size):
        image = image.resize((size, size), Image.Resampling.BICUBIC)
    array = np.asarray(image, dtype=np.float32) / 255.0
    array = (array - np.asarray(CLIP_MEAN, dtype=np.float32)) / np.asarray(
        CLIP_STD, dtype=np.float32
    )
    return np.ascontiguousarray(array.transpose(2, 0, 1)[None, ...])


def preprocess_images(images: list[Image.Image], size: int = IMAGE_SIZE) -> np.ndarray:
    return np.concatenate([preprocess_image(image, size=size) for image in images], axis=0)
