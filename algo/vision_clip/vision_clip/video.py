"""视频探测与关键帧抽取（ffmpeg）。

抽帧策略：按时间均匀取候选帧 → 用 CLIP 向量去掉连续重复帧 → 必要时均匀截断。
正式产品可替换为场景切分或平台原生解码，对外接口保持 extract_frames。
"""

from __future__ import annotations

import json
import math
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

from .media import content_id

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")


@dataclass(frozen=True)
class Frame:
    index: int
    timestamp_s: float
    path: Path


def require_ffmpeg() -> None:
    if not FFMPEG or not FFPROBE:
        raise RuntimeError("未找到 ffmpeg/ffprobe。请安装 ffmpeg，或把视频抽帧放到独立服务。")


def probe_video(path: str | Path) -> dict:
    require_ffmpeg()
    command = [
        FFPROBE,
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,avg_frame_rate,codec_name,nb_frames",
        "-show_entries",
        "format=duration,size",
        "-of",
        "json",
        str(path),
    ]
    output = subprocess.run(command, check=True, capture_output=True, text=True).stdout
    data = json.loads(output)
    stream = (data.get("streams") or [{}])[0]
    container = data.get("format") or {}
    fps = 0.0
    rate = stream.get("avg_frame_rate") or "0/1"
    if "/" in rate:
        numerator, denominator = rate.split("/", 1)
        if float(denominator) != 0:
            fps = float(numerator) / float(denominator)
    return {
        "duration_s": float(container.get("duration") or 0.0),
        "width": int(stream.get("width") or 0),
        "height": int(stream.get("height") or 0),
        "fps": round(fps, 3),
        "codec": stream.get("codec_name"),
        "bytes": int(container.get("size") or 0),
    }


def extract_frames(
    video_path: str | Path,
    frames_dir: str | Path,
    interval_s: float = 1.0,
    max_frames: int = 12,
) -> tuple[list[Frame], dict]:
    """按 interval_s 均匀抽帧；实际间隔会放大以保证不超过 max_frames。"""
    require_ffmpeg()
    info = probe_video(video_path)
    duration = info["duration_s"]
    if duration <= 0:
        raise RuntimeError(f"视频时长无效：{video_path}")
    interval = max(interval_s, duration / max_frames)
    output_dir = Path(frames_dir)
    if output_dir.exists():
        shutil.rmtree(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    command = [
        FFMPEG,
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        str(video_path),
        "-map",
        "0:v:0",
        "-vf",
        f"fps=1/{interval:.4f},scale=640:-2",
        "-pix_fmt",
        "yuvj420p",
        "-q:v",
        "2",
        str(output_dir / "frame-%04d.jpg"),
    ]
    subprocess.run(command, check=True, capture_output=True)
    files = sorted(output_dir.glob("frame-*.jpg"))
    if not files:
        # The fps filter can round a clip shorter than half the sample interval down to zero frames.
        # Use its first decoded frame at t=0 rather than treating a valid short clip as unreadable.
        fallback = command.copy()
        fallback[fallback.index("-vf") + 1] = "scale=640:-2"
        fallback[-1:-1] = ["-frames:v", "1"]
        subprocess.run(fallback, check=True, capture_output=True)
        files = sorted(output_dir.glob("frame-*.jpg"))
    if not files:
        raise RuntimeError(f"未能从视频抽取画面：{video_path}")
    files = files[:max_frames]
    frames = [
        Frame(index=index, timestamp_s=round(index * interval, 2), path=path)
        for index, path in enumerate(files)
    ]
    info["sample_interval_s"] = round(interval, 3)
    info["candidate_frames"] = len(frames)
    return frames, info


def video_content_id(path: str | Path) -> str:
    return content_id(path)


def deduplicate_frames(
    frames: list[Frame], embeddings, threshold: float = 0.95, max_frames: int = 12
) -> list[int]:
    """保留与上一个保留帧余弦距离足够大的帧；过多时均匀截断。"""
    import numpy as np

    if not frames:
        return []
    keep = [0]
    for index in range(1, len(frames)):
        similarity = float(embeddings[keep[-1]] @ embeddings[index])
        if similarity < threshold:
            keep.append(index)
    if len(keep) > max_frames:
        positions = np.linspace(0, len(keep) - 1, max_frames).round().astype(int)
        keep = [keep[int(position)] for position in sorted(set(positions.tolist()))]
    return keep


def timestamp_in_range(timestamp_s: float, start_s: float, end_s: float, tolerance: float = 1.0) -> bool:
    return start_s - tolerance <= timestamp_s <= end_s + tolerance
