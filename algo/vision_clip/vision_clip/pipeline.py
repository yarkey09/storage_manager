"""统一视觉理解门面：图片标签/向量、视频关键帧标签/向量、索引与检索。"""

from __future__ import annotations

import time
from pathlib import Path

import numpy as np
from PIL import Image

from .clip import ChineseClip
from .config import (
    DEFAULT_KEYFRAME_INTERVAL,
    DEFAULT_MAX_KEYFRAMES,
    DEFAULT_TOP_K,
    DEFAULT_VARIANT,
    OUTPUT_DIR,
)
from .image import load_image
from .index import MediaIndex
from .media import content_id, detect_type
from .video import deduplicate_frames, extract_frames, probe_video

SCHEMA_VERSION = "1.0"


class VisionPipeline:
    def __init__(
        self,
        variant: str = DEFAULT_VARIANT,
        providers: list[str] | tuple[str, ...] | None = None,
        threads: int | None = None,
    ):
        self.clip = ChineseClip(variant=variant, providers=providers, threads=threads)
        self.model_id = self.clip.model_id
        self.variant = variant

    def analyze_image(
        self, path: str | Path, topk: int = DEFAULT_TOP_K, with_vector: bool = False
    ) -> dict:
        payload, _vector = self._image_data(path, topk=topk, with_vector=with_vector)
        return payload

    def _image_data(
        self, path: str | Path, topk: int = DEFAULT_TOP_K, with_vector: bool = False
    ) -> tuple[dict, np.ndarray]:
        started = time.perf_counter()
        image, meta = load_image(path)
        decode_ms = (time.perf_counter() - started) * 1000

        step = time.perf_counter()
        vector = self.clip.encode_images([image])[0]
        encode_ms = (time.perf_counter() - step) * 1000

        step = time.perf_counter()
        tags = self.clip.score_tags(vector[None, :], topk=topk)[0]
        tag_ms = (time.perf_counter() - step) * 1000

        media_id = content_id(path)
        embedding = {
            "model": self.model_id,
            "dim": int(vector.shape[0]),
            "normalized": True,
            "encoding": "float32",
        }
        if with_vector:
            embedding["vector"] = [round(float(value), 7) for value in vector]
        payload = {
            "schema_version": SCHEMA_VERSION,
            "media_id": media_id,
            "type": "image",
            "media": meta,
            "tags": {"model": self.model_id, "items": tags},
            "embedding": embedding,
            "timings_ms": {
                "decode": round(decode_ms, 2),
                "encode": round(encode_ms, 2),
                "tags": round(tag_ms, 2),
                "total": round((time.perf_counter() - started) * 1000, 2),
            },
        }
        return payload, vector

    def analyze_video(
        self,
        path: str | Path,
        topk: int = DEFAULT_TOP_K,
        interval_s: float = DEFAULT_KEYFRAME_INTERVAL,
        max_keyframes: int = DEFAULT_MAX_KEYFRAMES,
        with_vector: bool = False,
    ) -> dict:
        payload, _frames = self._video_data(
            path,
            topk=topk,
            interval_s=interval_s,
            max_keyframes=max_keyframes,
            with_vector=with_vector,
        )
        return payload

    def _video_data(
        self,
        path: str | Path,
        topk: int = DEFAULT_TOP_K,
        interval_s: float = DEFAULT_KEYFRAME_INTERVAL,
        max_keyframes: int = DEFAULT_MAX_KEYFRAMES,
        with_vector: bool = False,
    ) -> tuple[dict, list[dict]]:
        started = time.perf_counter()
        info = probe_video(path)
        probe_ms = (time.perf_counter() - started) * 1000
        media_id = content_id(path)
        frames_dir = OUTPUT_DIR / "keyframes" / media_id

        step = time.perf_counter()
        candidates, info = extract_frames(
            path, frames_dir, interval_s=interval_s, max_frames=max_keyframes
        )
        extract_ms = (time.perf_counter() - step) * 1000

        step = time.perf_counter()
        images = [load_image(frame.path)[0] for frame in candidates]
        embeddings = self.clip.encode_images(images)
        encode_ms = (time.perf_counter() - step) * 1000

        step = time.perf_counter()
        keep = deduplicate_frames(
            candidates, embeddings, threshold=0.95, max_frames=max_keyframes
        )
        dedup_ms = (time.perf_counter() - step) * 1000

        step = time.perf_counter()
        frame_tags = self.clip.score_tags(embeddings[keep], topk=min(topk, 5))
        merged: dict[str, dict] = {}
        for tags in frame_tags:
            for tag in tags:
                if tag["name"] not in merged or tag["score"] > merged[tag["name"]]["score"]:
                    merged[tag["name"]] = tag
        video_tags = sorted(merged.values(), key=lambda item: item["score"], reverse=True)[:topk]
        tag_ms = (time.perf_counter() - step) * 1000

        aggregate = embeddings[keep].mean(axis=0)
        aggregate /= max(float(np.linalg.norm(aggregate)), 1e-12)
        keyframes = [
            {
                "frame_index": candidates[index].index,
                "timestamp_s": candidates[index].timestamp_s,
                "path": str(candidates[index].path),
                "tags": tags,
                "score_to_video": round(float(embeddings[index] @ aggregate), 4),
                **(
                    {
                        "embedding": {
                            "model": self.model_id,
                            "dim": int(embeddings[index].shape[0]),
                            "normalized": True,
                            "encoding": "float32",
                            "vector": [
                                round(float(value), 7)
                                for value in embeddings[index]
                            ],
                        }
                    }
                    if with_vector
                    else {}
                ),
            }
            for index, tags in zip(keep, frame_tags)
        ]
        indexed_frames = [
            {
                "frame_index": candidates[index].index,
                "timestamp_s": candidates[index].timestamp_s,
                "frame_path": str(candidates[index].path),
                "embedding": embeddings[index],
            }
            for index in keep
        ]
        embedding = {
            "model": self.model_id,
            "dim": int(aggregate.shape[0]),
            "normalized": True,
            "encoding": "float32",
        }
        if with_vector:
            embedding["vector"] = [round(float(value), 7) for value in aggregate]
        payload = {
            "schema_version": SCHEMA_VERSION,
            "media_id": media_id,
            "type": "video",
            "media": {"path": str(path), **info},
            "tags": {"model": self.model_id, "items": video_tags},
            "keyframes": keyframes,
            "embedding": embedding,
            "timings_ms": {
                "probe": round(probe_ms, 2),
                "extract": round(extract_ms, 2),
                "encode": round(encode_ms, 2),
                "dedup": round(dedup_ms, 2),
                "tags": round(tag_ms, 2),
                "total": round((time.perf_counter() - started) * 1000, 2),
            },
        }
        return payload, indexed_frames

    def index_paths(
        self,
        paths: list[str | Path],
        database: str | Path,
        topk: int = DEFAULT_TOP_K,
        interval_s: float = DEFAULT_KEYFRAME_INTERVAL,
        max_keyframes: int = DEFAULT_MAX_KEYFRAMES,
    ) -> dict:
        index = MediaIndex(database)
        entries = []
        started = time.perf_counter()
        try:
            for path in paths:
                media_type = detect_type(path)
                if media_type == "image":
                    payload, vector = self._image_data(path, topk=topk)
                    index.upsert_media(
                        {
                            "id": payload["media_id"],
                            "type": "image",
                            "path": str(path),
                            "width": payload["media"]["width"],
                            "height": payload["media"]["height"],
                            "frame_count": 1,
                        }
                    )
                    index.replace_frames(
                        payload["media_id"],
                        self.model_id,
                        [
                            {
                                "frame_index": 0,
                                "timestamp_s": 0.0,
                                "frame_path": str(path),
                                "embedding": vector,
                            }
                        ],
                    )
                    index.replace_tags(
                        payload["media_id"], self.model_id, payload["tags"]["items"]
                    )
                elif media_type == "video":
                    payload, frames = self._video_data(
                        path,
                        topk=topk,
                        interval_s=interval_s,
                        max_keyframes=max_keyframes,
                    )
                    index.upsert_media(
                        {
                            "id": payload["media_id"],
                            "type": "video",
                            "path": str(path),
                            "duration_s": payload["media"]["duration_s"],
                            "width": payload["media"]["width"],
                            "height": payload["media"]["height"],
                            "frame_count": len(frames),
                        }
                    )
                    index.replace_frames(payload["media_id"], self.model_id, frames)
                    index.replace_tags(
                        payload["media_id"], self.model_id, payload["tags"]["items"]
                    )
                else:
                    continue
                entries.append(
                    {
                        "media_id": payload["media_id"],
                        "type": payload["type"],
                        "path": str(path),
                        "tags": payload["tags"]["items"],
                        "keyframes": len(payload.get("keyframes", [])),
                        "timings_ms": payload["timings_ms"],
                    }
                )
        finally:
            summary = {
                "database": str(database),
                "model": self.model_id,
                "media": index.count_media(),
                "frames": index.count_frames(self.model_id),
                "elapsed_ms": round((time.perf_counter() - started) * 1000, 1),
                "entries": entries,
            }
            index.close()
        return summary

    @staticmethod
    def search(
        database: str | Path, query: str, clip: ChineseClip, topk: int = 10
    ) -> list[dict]:
        index = MediaIndex(database)
        try:
            vector = clip.encode_texts([query])[0]
            return index.search(vector, clip.model_id, topk=topk)
        finally:
            index.close()

    def warmup(self, image_path: str | Path | None = None) -> None:
        from .config import SAMPLES_DIR

        path = Path(image_path) if image_path else next(iter(sorted((SAMPLES_DIR / "raw").glob("*.jpg"))), None)
        image = load_image(path)[0] if path else Image.new("RGB", (224, 224))
        vector = self.clip.encode_images([image])
        self.clip.score_tags(vector, topk=1)
