"""媒体类型识别与内容标识。"""

from __future__ import annotations

import hashlib
from pathlib import Path

IMAGE_SUFFIXES = (".jpg", ".jpeg", ".png", ".webp", ".bmp", ".heic", ".heif", ".gif")
VIDEO_SUFFIXES = (".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm")
MEDIA_SUFFIXES = IMAGE_SUFFIXES + VIDEO_SUFFIXES


def detect_type(path: str | Path) -> str | None:
    suffix = Path(path).suffix.lower()
    if suffix in IMAGE_SUFFIXES:
        return "image"
    if suffix in VIDEO_SUFFIXES:
        return "video"
    return None


def content_id(path: str | Path, chunk_size: int = 1024 * 1024) -> str:
    """按文件内容生成稳定 ID，便于后续与资产账本中的哈希对齐。"""
    digest = hashlib.blake2b(digest_size=16)
    with Path(path).open("rb") as handle:
        while chunk := handle.read(chunk_size):
            digest.update(chunk)
    return digest.hexdigest()


def collect_media(paths: list[str] | None, default_dir: Path | None = None) -> list[Path]:
    if not paths:
        paths = [str(default_dir)] if default_dir else []
    collected: list[Path] = []
    for raw in paths:
        path = Path(raw)
        if path.is_dir():
            for suffix in MEDIA_SUFFIXES:
                collected.extend(sorted(path.glob(f"*{suffix}")))
                collected.extend(sorted(path.glob(f"*{suffix.upper()}")))
        elif path.exists() and detect_type(path):
            collected.append(path)
    seen = set()
    unique = []
    for path in collected:
        resolved = str(path.resolve())
        if resolved not in seen:
            seen.add(resolved)
            unique.append(path)
    return unique
