"""vision_clip：Chinese-CLIP 图片/视频视觉理解模块。"""

__version__ = "0.1.0"

from .clip import ChineseClip
from .config import DEFAULT_VARIANT, DIM, MODEL_KEY, SOURCE_REPO, VARIANTS
from .index import MediaIndex
from .pipeline import VisionPipeline

__all__ = [
    "__version__",
    "ChineseClip",
    "DEFAULT_VARIANT",
    "DIM",
    "MODEL_KEY",
    "SOURCE_REPO",
    "VARIANTS",
    "MediaIndex",
    "VisionPipeline",
]
