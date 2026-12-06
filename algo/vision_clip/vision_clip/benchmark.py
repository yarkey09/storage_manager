"""Chinese-CLIP 速度基准：模型加载、图片/文本编码、视频关键帧、索引检索。"""

from __future__ import annotations

import gc
import json
import platform
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
import psutil

from .clip import ChineseClip
from .config import (
    DEFAULT_VARIANT,
    OUTPUT_DIR,
    PROJECT_DIR,
    VARIANTS,
    variant_paths,
)
from .image import load_image, preprocess_images
from .index import MediaIndex
from .pipeline import VisionPipeline
from .tags_zh import TAG_PROMPTS

VIDEO_SUFFIXES = (".mp4", ".mov", ".m4v")


def _stats(values: list[float]) -> dict:
    values = sorted(values)
    count = len(values)
    return {
        "median": round(float(np.median(values)), 2),
        "p95": round(float(values[min(count - 1, int(round(0.95 * (count - 1))))]), 2),
        "min": round(float(values[0]), 2),
        "max": round(float(values[-1]), 2),
    }


def _measure(fn, repeats: int) -> dict:
    fn()
    timings = []
    for _ in range(repeats):
        started = time.perf_counter()
        fn()
        timings.append((time.perf_counter() - started) * 1000)
    return _stats(timings)


def _rss_mb() -> float:
    return round(psutil.Process().memory_info().rss / 1024 / 1024, 1)


def _load_images(images_dir: Path) -> tuple[list[Path], list]:
    paths = sorted(images_dir.glob("*.jpg")) + sorted(images_dir.glob("*.jpeg"))
    paths += sorted(images_dir.glob("*.png"))
    return paths, [load_image(path)[0] for path in paths]


def _model_size_mb(variant: str) -> float:
    vision, text = variant_paths(variant)
    return round((vision.stat().st_size + text.stat().st_size) / 1024 / 1024, 1)


def _bench_variant(
    variant: str,
    provider: str,
    threads: int | None,
    images: list,
    batch_sizes: list[int],
    repeats: int,
) -> list[dict]:
    load_start = time.perf_counter()
    clip = ChineseClip(variant=variant, providers=[provider], threads=threads)
    load_ms = (time.perf_counter() - load_start) * 1000
    clip.encode_images(images[:1])
    clip.tag_embeddings()
    rss = _rss_mb()
    rows = []
    for batch_size in batch_sizes:
        size = min(batch_size, len(images))
        pixels = preprocess_images(images[:size])
        preprocess = _measure(lambda: preprocess_images(images[:size]), repeats)
        vision = _measure(lambda: clip.encode_pixel_values(pixels), repeats)
        embedding = clip.encode_pixel_values(pixels)
        tags = _measure(lambda: clip.score_tags(embedding, topk=10), max(repeats, 3))
        rows.append(
            {
                "kind": "image",
                "variant": variant,
                "model_id": clip.model_id,
                "provider": provider,
                "threads": threads,
                "batch_size": size,
                "load_ms": round(load_ms, 1),
                "preprocess_ms": preprocess,
                "vision_ms": vision,
                "tag_score_ms": tags,
                "throughput_images_per_s": round(size * 1000 / vision["median"], 2),
                "rss_mb": rss,
                "model_size_mb": _model_size_mb(variant),
            }
        )
    single_query = _measure(lambda: clip.encode_texts(["湖边散步的女人"]), repeats)
    vocab = _measure(
        lambda: clip.encode_texts(list(TAG_PROMPTS)), max(1, repeats // 2)
    )
    rows.append(
        {
            "kind": "text",
            "variant": variant,
            "model_id": clip.model_id,
            "provider": provider,
            "threads": threads,
            "load_ms": round(load_ms, 1),
            "single_query_ms": single_query,
            "tag_vocab_prompts": len(TAG_PROMPTS),
            "tag_vocab_ms": vocab,
            "rss_mb": rss,
        }
    )
    del clip
    gc.collect()
    return rows


def _pipeline_benchmark(paths: list[Path], variant: str, repeats: int = 1) -> dict:
    pipeline = VisionPipeline(variant=variant)
    pipeline.warmup(paths[0])
    totals = []
    phases = {"decode": [], "encode": [], "tags": []}
    for _ in range(repeats):
        for path in paths:
            started = time.perf_counter()
            result = pipeline.analyze_image(path)
            totals.append((time.perf_counter() - started) * 1000)
            for key in phases:
                phases[key].append(result["timings_ms"][key])
    return {
        "variant": variant,
        "images": len(paths) * repeats,
        "total_ms": _stats(totals),
        "phases_ms": {key: _stats(values) for key, values in phases.items()},
    }


def _video_benchmark(variant: str, repeats: int = 1) -> dict:
    videos = sorted((PROJECT_DIR / "samples" / "videos").glob("*.mp4"))
    if not videos:
        return {"variant": variant, "skipped": "samples/videos 下没有视频"}
    pipeline = VisionPipeline(variant=variant)
    database = OUTPUT_DIR / f"bench-video-{variant}.sqlite"
    if database.exists():
        database.unlink()
    rows = []
    for _ in range(repeats):
        started = time.perf_counter()
        summary = pipeline.index_paths(videos, database, topk=10)
        rows.append(
            {
                "videos": len(videos),
                "elapsed_ms": round((time.perf_counter() - started) * 1000, 1),
                "frames": summary["frames"],
                "entries": [
                    {"path": entry["path"], "timings_ms": entry["timings_ms"]}
                    for entry in summary["entries"]
                ],
            }
        )
    return {
        "variant": variant,
        "videos": [str(path) for path in videos],
        "runs": rows,
    }


def _index_scale_benchmark(dim: int, media: int = 1000, frames_per_media: int = 5) -> dict:
    database = OUTPUT_DIR / "bench-index.sqlite"
    if database.exists():
        database.unlink()
    index = MediaIndex(database)
    rng = np.random.default_rng(42)
    vectors = rng.normal(size=(media * frames_per_media, dim)).astype(np.float32)
    vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
    model_id = f"bench-{dim}"
    for media_index in range(media):
        media_id = f"asset-{media_index:05d}"
        index.upsert_media(
            {
                "id": media_id,
                "type": "video" if media_index % 2 else "image",
                "path": f"/library/{media_id}.jpg",
                "frame_count": frames_per_media,
            }
        )
        start = media_index * frames_per_media
        index.replace_frames(
            media_id,
            model_id,
            [
                {
                    "frame_index": offset,
                    "timestamp_s": float(offset),
                    "frame_path": f"/frames/{media_id}-{offset}.jpg",
                    "embedding": vectors[start + offset],
                }
                for offset in range(frames_per_media)
            ],
        )
    result = index.benchmark_search(model_id, queries=50, topk=10)
    result["database_mb"] = round(database.stat().st_size / 1024 / 1024, 1)
    index.close()
    return result


def environment() -> dict:
    return {
        "python": platform.python_version(),
        "platform": platform.platform(),
        "machine": platform.machine(),
        "cpu_count": __import__("os").cpu_count(),
        "onnxruntime": ort.__version__,
        "providers": ort.get_available_providers(),
        "memory_gb": round(psutil.virtual_memory().total / 1024**3, 1),
    }


def run(
    images_dir: Path | None = None,
    variants: tuple[str, ...] = tuple(VARIANTS),
    providers: tuple[str, ...] = ("cpu",),
    threads_list: tuple[int | None, ...] = (4,),
    batch_sizes: tuple[int, ...] = (1, 4, 8),
    repeats: int = 3,
    output: Path | None = None,
    with_video: bool = True,
) -> dict:
    images_dir = images_dir or (PROJECT_DIR / "samples" / "raw")
    paths, images = _load_images(images_dir)
    if not images:
        raise FileNotFoundError(f"{images_dir} 下没有图片")
    report = {
        "schema_version": "1.0",
        "environment": environment(),
        "dataset": {
            "images": len(images),
            "total_mb": round(sum(path.stat().st_size for path in paths) / 1024 / 1024, 2),
        },
        "repeats": repeats,
        "results": [],
    }
    for provider in providers:
        for threads in threads_list:
            for variant in variants:
                print(f"[bench] {variant} {provider} threads={threads}", flush=True)
                try:
                    report["results"].extend(
                        _bench_variant(
                            variant,
                            provider,
                            threads,
                            images,
                            list(batch_sizes),
                            repeats,
                        )
                    )
                except Exception as exc:  # noqa: BLE001 - 记录不可用组合
                    report["results"].append(
                        {
                            "kind": "error",
                            "variant": variant,
                            "provider": provider,
                            "threads": threads,
                            "error": f"{type(exc).__name__}: {exc}",
                        }
                    )

    print("[bench] end-to-end image pipeline", flush=True)
    report["pipeline"] = _pipeline_benchmark(paths, DEFAULT_VARIANT, repeats=1)
    if with_video:
        print("[bench] video keyframes", flush=True)
        report["video"] = [
            _video_benchmark(variant, repeats=1) for variant in variants
        ]
    print("[bench] sqlite vector search (5000 frames)", flush=True)
    report["vector_store"] = _index_scale_benchmark(dim=512)

    output = output or (OUTPUT_DIR / "benchmark.json")
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"saved {output}")
    return report


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="vision_clip 速度基准")
    parser.add_argument("--images", type=Path, default=None)
    parser.add_argument("--variants", nargs="*", default=list(VARIANTS))
    parser.add_argument("--providers", nargs="*", default=["cpu"])
    parser.add_argument("--threads", nargs="*", type=int, default=[4])
    parser.add_argument("--batch-sizes", nargs="*", type=int, default=[1, 4, 8])
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--skip-video", action="store_true")
    parser.add_argument("--output", type=Path, default=None)
    args = parser.parse_args()
    run(
        images_dir=args.images,
        variants=tuple(args.variants),
        providers=tuple(args.providers),
        threads_list=tuple(args.threads),
        batch_sizes=tuple(args.batch_sizes),
        repeats=args.repeats,
        output=args.output,
        with_video=not args.skip_video,
    )
