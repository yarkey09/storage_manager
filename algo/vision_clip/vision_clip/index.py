"""SQLite 媒体索引：图片单帧、视频多关键帧的统一向量检索。"""

from __future__ import annotations

import sqlite3
import time
from pathlib import Path

import numpy as np

from .config import PROJECT_DIR

SCHEMA_PATH = PROJECT_DIR / "sql" / "schema.sql"


class MediaIndex:
    def __init__(self, database: str | Path):
        self.database = str(database)
        Path(self.database).parent.mkdir(parents=True, exist_ok=True)
        self.connection = sqlite3.connect(self.database)
        self.connection.execute("PRAGMA journal_mode=WAL")
        self.connection.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))

    def upsert_media(self, media: dict) -> None:
        self.connection.execute(
            """
            INSERT INTO media_items(id, type, path, duration_s, width, height, frame_count)
            VALUES (:id, :type, :path, :duration_s, :width, :height, :frame_count)
            ON CONFLICT(id) DO UPDATE SET
              type=excluded.type, path=excluded.path, duration_s=excluded.duration_s,
              width=excluded.width, height=excluded.height, frame_count=excluded.frame_count
            """,
            {
                "duration_s": None,
                "width": None,
                "height": None,
                "frame_count": 0,
                **media,
            },
        )

    def replace_frames(self, media_id: str, model_id: str, frames: list[dict]) -> None:
        with self.connection:
            self.connection.execute(
                "DELETE FROM media_frames WHERE media_id = ? AND model_id = ?",
                (media_id, model_id),
            )
            self.connection.executemany(
                """
                INSERT INTO media_frames(
                  media_id, model_id, frame_index, timestamp_s, frame_path, dim, vector
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    (
                        media_id,
                        model_id,
                        int(frame["frame_index"]),
                        float(frame.get("timestamp_s", 0.0)),
                        frame.get("frame_path"),
                        int(np.asarray(frame["embedding"]).shape[0]),
                        np.asarray(frame["embedding"], dtype=np.float32).tobytes(),
                    )
                    for frame in frames
                ],
            )

    def replace_tags(self, media_id: str, model_id: str, tags: list[dict]) -> None:
        with self.connection:
            self.connection.execute(
                "DELETE FROM media_tags WHERE media_id = ? AND model_id = ?",
                (media_id, model_id),
            )
            self.connection.executemany(
                """
                INSERT INTO media_tags(media_id, model_id, tag, score, category)
                VALUES (?, ?, ?, ?, ?)
                """,
                [
                    (
                        media_id,
                        model_id,
                        tag["name"],
                        float(tag["score"]),
                        tag.get("category"),
                    )
                    for tag in tags
                ],
            )

    def search(
        self, query: np.ndarray, model_id: str, topk: int = 10
    ) -> list[dict]:
        rows = self.connection.execute(
            """
            SELECT f.media_id, f.frame_index, f.timestamp_s, f.frame_path, f.vector,
                   m.type, m.path, m.duration_s, m.width, m.height
            FROM media_frames f
            JOIN media_items m ON m.id = f.media_id
            WHERE f.model_id = ?
            """,
            (model_id,),
        ).fetchall()
        if not rows:
            return []
        query = np.asarray(query, dtype=np.float32).reshape(-1)
        query /= max(float(np.linalg.norm(query)), 1e-12)
        best: dict[str, dict] = {}
        for row in rows:
            media_id, frame_index, timestamp_s, frame_path, blob, media_type, path, duration, width, height = row
            vector = np.frombuffer(blob, dtype=np.float32)
            if vector.shape[0] != query.shape[0]:
                continue
            score = float(vector @ query)
            current = best.get(media_id)
            if current is None or score > current["score"]:
                best[media_id] = {
                    "media_id": media_id,
                    "type": media_type,
                    "path": path,
                    "score": round(score, 4),
                    "best_frame_index": int(frame_index),
                    "best_timestamp_s": round(float(timestamp_s), 2),
                    "frame_path": frame_path,
                    "duration_s": duration,
                    "width": width,
                    "height": height,
                }
        results = sorted(best.values(), key=lambda item: item["score"], reverse=True)
        return results[:topk]

    def count_media(self, media_type: str | None = None) -> int:
        if media_type:
            row = self.connection.execute(
                "SELECT COUNT(*) FROM media_items WHERE type = ?", (media_type,)
            ).fetchone()
        else:
            row = self.connection.execute("SELECT COUNT(*) FROM media_items").fetchone()
        return int(row[0])

    def count_frames(self, model_id: str) -> int:
        row = self.connection.execute(
            "SELECT COUNT(*) FROM media_frames WHERE model_id = ?", (model_id,)
        ).fetchone()
        return int(row[0])

    def benchmark_search(
        self, model_id: str, queries: int = 50, topk: int = 10
    ) -> dict:
        count = self.count_frames(model_id)
        if count == 0:
            return {"frames": 0}
        dim = self.connection.execute(
            "SELECT dim FROM media_frames WHERE model_id = ? LIMIT 1", (model_id,)
        ).fetchone()[0]
        rng = np.random.default_rng(42)
        query = rng.normal(size=dim).astype(np.float32)
        query /= np.linalg.norm(query)
        timings = []
        for _ in range(queries):
            started = time.perf_counter()
            self.search(query, model_id, topk=topk)
            timings.append((time.perf_counter() - started) * 1000)
        timings.sort()
        return {
            "frames": count,
            "media": self.count_media(),
            "dim": dim,
            "query_ms_median": round(float(np.median(timings)), 2),
            "query_ms_p95": round(float(timings[int(len(timings) * 0.95) - 1]), 2),
        }

    def close(self) -> None:
        self.connection.close()
