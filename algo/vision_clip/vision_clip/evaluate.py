"""Chinese-CLIP 中文标签命中率、图文检索与视频关键帧检索评测。"""

from __future__ import annotations

import json
import platform
import time
from pathlib import Path

import numpy as np

from .clip import ChineseClip
from .config import DEFAULT_VARIANT, OUTPUT_DIR, PROJECT_DIR, SAMPLES_DIR, VARIANTS
from .image import load_image
from .index import MediaIndex
from .pipeline import VisionPipeline

EVAL_DIR = PROJECT_DIR / "eval"
GROUND_TRUTH = EVAL_DIR / "ground_truth_zh.json"


def load_ground_truth(path: Path = GROUND_TRUTH) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def concept_hit(tags: list[dict], synonyms: list[str]) -> bool:
    for tag in tags:
        name = tag["name"]
        for synonym in synonyms:
            if synonym and synonym in name:
                return True
    return False


def _load_eval_images(ground_truth: dict) -> tuple[list[str], list]:
    ids = list(ground_truth["images"].keys())
    images = [load_image(PROJECT_DIR / ground_truth["images"][image_id]["file"])[0] for image_id in ids]
    return ids, images


def evaluate_variant(
    variant: str,
    ids: list[str],
    images: list,
    ground_truth: dict,
    topk: int = 10,
) -> dict:
    started = time.perf_counter()
    clip = ChineseClip(variant=variant)
    load_ms = (time.perf_counter() - started) * 1000
    clip.encode_images(images[:1])
    tag_start = time.perf_counter()
    clip.tag_embeddings()
    tag_cache_ms = (time.perf_counter() - tag_start) * 1000

    image_start = time.perf_counter()
    embeddings = clip.encode_images(images)
    image_ms = (time.perf_counter() - image_start) * 1000
    tag_start = time.perf_counter()
    all_tags = clip.score_tags(embeddings, topk=topk)
    tag_ms = (time.perf_counter() - tag_start) * 1000

    per_image = {}
    recalls_5 = []
    recalls_10 = []
    hit_5 = 0
    hit_10 = 0
    total_concepts = 0
    for image_id, tags in zip(ids, all_tags):
        concepts = ground_truth["images"][image_id]["concepts"]
        matches_5 = [concept_hit(tags[:5], concept) for concept in concepts]
        matches_10 = [concept_hit(tags[:10], concept) for concept in concepts]
        recalls_5.append(sum(matches_5) / len(concepts))
        recalls_10.append(sum(matches_10) / len(concepts))
        hit_5 += sum(matches_5)
        hit_10 += sum(matches_10)
        total_concepts += len(concepts)
        per_image[image_id] = {
            "top_tags": tags,
            "concept_recall@5": round(sum(matches_5) / len(concepts), 3),
            "concept_recall@10": round(sum(matches_10) / len(concepts), 3),
        }

    queries = ground_truth["retrieval_queries"]
    query_start = time.perf_counter()
    query_embeddings = clip.encode_texts([query["text"] for query in queries])
    query_ms = (time.perf_counter() - query_start) * 1000
    scores = query_embeddings @ embeddings.T
    query_results = []
    hit_at_1 = 0
    hit_at_3 = 0
    reciprocal_ranks = []
    for query, row in zip(queries, scores):
        order = np.argsort(-row)
        positions = {ids[int(index)]: rank for rank, index in enumerate(order)}
        best_rank = min(positions[target] for target in query["targets"])
        hit_at_1 += int(best_rank == 0)
        hit_at_3 += int(best_rank < 3)
        reciprocal_ranks.append(1.0 / (best_rank + 1))
        query_results.append(
            {
                "query": query["text"],
                "targets": query["targets"],
                "best_rank": best_rank + 1,
                "top3": [
                    {"id": ids[int(index)], "score": round(float(row[index]), 4)}
                    for index in order[:3]
                ],
            }
        )
    easy = query_results[:18]
    hard = query_results[18:]

    def top1(rows: list[dict]) -> float:
        return round(sum(1 for row in rows if row["best_rank"] == 1) / len(rows), 3)

    return {
        "variant": variant,
        "model_id": clip.model_id,
        "precision": VARIANTS[variant].precision,
        "providers": clip.providers,
        "dim": clip.dim,
        "load_ms": round(load_ms, 1),
        "tag_cache_ms": round(tag_cache_ms, 1),
        "image_ms_per_image": round(image_ms / len(images), 1),
        "tag_ms_per_image": round(tag_ms / len(images), 2),
        "text_ms_per_query": round(query_ms / len(queries), 1),
        "concept_recall@5_macro": round(float(np.mean(recalls_5)), 3),
        "concept_recall@10_macro": round(float(np.mean(recalls_10)), 3),
        "concept_recall@10_micro": round(hit_10 / total_concepts, 3),
        "retrieval": {
            "queries": len(queries),
            "recall@1": round(hit_at_1 / len(queries), 3),
            "recall@3": round(hit_at_3 / len(queries), 3),
            "mrr": round(float(np.mean(reciprocal_ranks)), 3),
            "easy_top1": top1(easy),
            "hard_top1": top1(hard),
        },
        "queries": query_results,
        "per_image": per_image,
    }


def evaluate_videos(variant: str, ground_truth: dict, topk: int = 5) -> dict:
    videos = sorted((SAMPLES_DIR / "videos").glob("*.mp4"))
    if not videos:
        return {"variant": variant, "skipped": "samples/videos 下没有视频"}
    database = OUTPUT_DIR / f"eval-video-{variant}.sqlite"
    if database.exists():
        database.unlink()
    pipeline = VisionPipeline(variant=variant)
    pipeline.warmup()
    summary = pipeline.index_paths(videos, database, topk=10)
    index = MediaIndex(database)
    try:
        query_rows = []
        hit_video = 0
        hit_time = 0
        for query in ground_truth["video_queries"]:
            vector = pipeline.clip.encode_texts([query["text"]])[0]
            hits = index.search(vector, pipeline.model_id, topk=topk)
            top = hits[0] if hits else None
            correct_video = top is not None and Path(top["path"]).name == query["target"]
            in_range = False
            if correct_video:
                start, end = query["time_range"]
                in_range = start - 1.0 <= top["best_timestamp_s"] <= end + 1.0
            hit_video += int(correct_video)
            hit_time += int(correct_video and in_range)
            query_rows.append(
                {
                    "query": query["text"],
                    "target": query["target"],
                    "time_range": query["time_range"],
                    "top": top,
                    "correct_video": correct_video,
                    "timestamp_in_range": in_range,
                }
            )
        total = len(query_rows)
        return {
            "variant": variant,
            "videos": len(videos),
            "frames": summary["frames"],
            "index_ms": summary["elapsed_ms"],
            "queries": total,
            "video_recall@1": round(hit_video / total, 3),
            "timestamp_in_range_rate": round(hit_time / total, 3),
            "results": query_rows,
        }
    finally:
        index.close()


def environment() -> dict:
    import onnxruntime as ort

    return {
        "python": platform.python_version(),
        "platform": platform.platform(),
        "machine": platform.machine(),
        "cpu_count": __import__("os").cpu_count(),
        "onnxruntime": ort.__version__,
        "providers": ort.get_available_providers(),
    }


def run(
    variants: tuple[str, ...] = ("fp32", "int8"),
    output: Path | None = None,
    topk: int = 10,
    with_video: bool = True,
) -> dict:
    ground_truth = load_ground_truth()
    ids, images = _load_eval_images(ground_truth)
    report = {
        "schema_version": "1.0",
        "environment": environment(),
        "dataset": {
            "images": len(ids),
            "image_ids": ids,
            "queries": len(ground_truth["retrieval_queries"]),
            "source": "picsum.photos (Unsplash)",
        },
        "variants": {},
        "video": {},
    }
    for variant in variants:
        print(f"[eval] {variant} ...", flush=True)
        report["variants"][variant] = evaluate_variant(
            variant, ids, images, ground_truth, topk=topk
        )
        if with_video:
            report["video"][variant] = evaluate_videos(variant, ground_truth)
    output = output or (OUTPUT_DIR / "evaluation.json")
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"saved {output}")
    return report


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="vision_clip 中文质量评测")
    parser.add_argument("--variants", nargs="*", default=list(VARIANTS))
    parser.add_argument("--output", type=Path, default=None)
    parser.add_argument("--topk", type=int, default=10)
    parser.add_argument("--skip-video", action="store_true")
    args = parser.parse_args()
    run(tuple(args.variants), args.output, args.topk, not args.skip_video)
