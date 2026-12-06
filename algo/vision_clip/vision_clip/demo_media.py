"""用示例照片生成短视频，验证视频抽帧/检索；仅写入 samples/videos。"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

from .config import SAMPLES_DIR

GROUPS = {
    "nature.mp4": [1003, 1039, 1069, 1084],
    "city_life.mp4": [1060, 1018, 1080, 1027],
}


def make_demo_videos() -> list[Path]:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("未找到 ffmpeg")
    raw = SAMPLES_DIR / "raw"
    out = SAMPLES_DIR / "videos"
    out.mkdir(parents=True, exist_ok=True)
    results = []
    for name, ids in GROUPS.items():
        missing = [image_id for image_id in ids if not (raw / f"picsum-{image_id}.jpg").exists()]
        if missing:
            raise FileNotFoundError(f"缺少示例图：{missing}，请先运行 scripts/fetch_samples.py")
        target = out / name
        command = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y"]
        for image_id in ids:
            command += ["-loop", "1", "-t", "2", "-i", str(raw / f"picsum-{image_id}.jpg")]
        filters = [
            f"[{index}:v]scale=640:480:force_original_aspect_ratio=increase,"
            f"crop=640:480,setsar=1,fps=12[v{index}]"
            for index in range(len(ids))
        ]
        filters.append(
            "".join(f"[v{index}]" for index in range(len(ids)))
            + f"concat=n={len(ids)}:v=1:a=0[out]"
        )
        command += [
            "-filter_complex",
            ";".join(filters),
            "-map",
            "[out]",
            "-r",
            "12",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            str(target),
        ]
        subprocess.run(command, check=True)
        results.append(target)
    return results
