"""vision_clip 的路径、模型变体与运行参数。

模型固定为 OFA-Sys/chinese-clip-vit-base-patch16（中文 CLIP，ViT-B/16，512 维）。
ONNX 权重使用 Xenova 的同源转换，并在本地拆成 vision / text 两个子图，避免
单图推理时同时执行文本分支。
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

PROJECT_DIR = Path(__file__).resolve().parent.parent
MODELS_DIR = Path(os.environ.get("CUBBY_CLIP_MODELS", PROJECT_DIR / "models"))
SAMPLES_DIR = Path(os.environ.get("CUBBY_CLIP_SAMPLES", PROJECT_DIR / "samples"))
OUTPUT_DIR = Path(os.environ.get("CUBBY_CLIP_OUTPUT", PROJECT_DIR / "output"))

MODEL_KEY = "chinese-clip-vit-b16"
MODEL_DIR = MODELS_DIR / MODEL_KEY
SOURCE_REPO = "OFA-Sys/chinese-clip-vit-base-patch16"
ONNX_REPO = "Xenova/chinese-clip-vit-base-patch16"
MODEL_LICENSE = "模型卡未声明；代码基于 Apache-2.0 的 open_clip，分发前需确认权重许可"
IMAGE_SIZE = 224
DIM = 512
TEXT_MAX_LENGTH = 52

CLIP_MEAN = (0.48145466, 0.4578275, 0.40821073)
CLIP_STD = (0.26862954, 0.26130258, 0.27577711)


@dataclass(frozen=True)
class ModelVariant:
    key: str
    label: str
    vision_file: str
    text_file: str
    precision: str
    approx_size_mb: int

    @property
    def model_id(self) -> str:
        return f"{MODEL_KEY}-{self.key}"


VARIANTS: dict[str, ModelVariant] = {
    "fp32": ModelVariant(
        key="fp32",
        label="Chinese-CLIP ViT-B/16 fp32",
        vision_file="onnx/vision_model_fp32.onnx",
        text_file="onnx/text_model_fp32.onnx",
        precision="fp32",
        approx_size_mb=718,
    ),
    "int8": ModelVariant(
        key="int8",
        label="Chinese-CLIP ViT-B/16 int8",
        vision_file="onnx/vision_model_int8.onnx",
        text_file="onnx/text_model_int8.onnx",
        precision="int8",
        approx_size_mb=182,
    ),
}

DEFAULT_VARIANT = "int8"
DEFAULT_TOP_K = 10
DEFAULT_KEYFRAME_INTERVAL = 1.0
DEFAULT_MAX_KEYFRAMES = 12


def variant_paths(variant: str) -> tuple[Path, Path]:
    spec = VARIANTS[variant]
    return MODEL_DIR / spec.vision_file, MODEL_DIR / spec.text_file


def variant_model_id(variant: str) -> str:
    return VARIANTS[variant].model_id
