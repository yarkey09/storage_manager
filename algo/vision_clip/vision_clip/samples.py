"""固定示例图的下载（picsum.photos / Unsplash），仅用于验证。"""

from __future__ import annotations

import json
import time
import urllib.request
from pathlib import Path

from .config import SAMPLES_DIR

SAMPLE_IDS = (
    237, 1025, 1011, 1015, 1016, 1018, 1039, 1043, 1062, 1080,
    1069, 1074, 1002, 1003, 1005, 1027, 1060, 292, 1084, 1044,
)


def fetch_samples(
    ids: tuple[int, ...] = SAMPLE_IDS,
    width: int = 800,
    height: int = 600,
    force: bool = False,
) -> list[dict]:
    raw_dir = SAMPLES_DIR / "raw"
    raw_dir.mkdir(parents=True, exist_ok=True)
    manifest = []
    for image_id in ids:
        url = f"https://picsum.photos/id/{image_id}/{width}/{height}"
        target = raw_dir / f"picsum-{image_id}.jpg"
        if force or not target.exists() or target.stat().st_size < 10_000:
            _download(url, target)
        if target.exists():
            manifest.append(
                {
                    "id": f"picsum-{image_id}",
                    "file": str(target.relative_to(SAMPLES_DIR.parent)),
                    "source": url,
                    "license": "Picsum Photos / Unsplash，仅作本地算法验证",
                }
            )
    (SAMPLES_DIR / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return manifest


def _download(url: str, target: Path) -> None:
    for attempt in range(3):
        try:
            request = urllib.request.Request(
                url, headers={"User-Agent": "cubby-vision-validation/0.1"}
            )
            with urllib.request.urlopen(request, timeout=30) as response:
                target.write_bytes(response.read())
            return
        except Exception as exc:  # noqa: BLE001 - 下载失败只跳过样例
            print(f"retry {target.name} ({attempt + 1}/3): {exc}")
            time.sleep(1.5)
