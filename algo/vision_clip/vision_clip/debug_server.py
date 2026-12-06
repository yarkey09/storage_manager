"""Chinese-CLIP 本地调试页面与 API 服务。"""

from __future__ import annotations

import argparse
import json
import mimetypes
import threading
import uuid
from email.parser import BytesParser
from email.policy import default
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse

import numpy as np

from .config import (
    DEFAULT_KEYFRAME_INTERVAL,
    DEFAULT_MAX_KEYFRAMES,
    DEFAULT_TOP_K,
    DEFAULT_VARIANT,
    OUTPUT_DIR,
    PROJECT_DIR,
    SAMPLES_DIR,
    VARIANTS,
)
from .media import detect_type
from .pipeline import VisionPipeline

UI_DIR = PROJECT_DIR / "debug_ui"
UPLOAD_DIR = OUTPUT_DIR / "debug_uploads"
MAX_UPLOAD_BYTES = 512 * 1024 * 1024


def _media_url(path: str | Path) -> str:
    return f"/api/media?path={quote(str(Path(path).resolve()))}"


def _safe_media_path(raw: str) -> Path:
    path = Path(unquote(raw)).resolve()
    roots = (SAMPLES_DIR.resolve(), OUTPUT_DIR.resolve())
    if not any(path == root or root in path.parents for root in roots):
        raise PermissionError("媒体路径不在允许的调试目录内")
    if not path.is_file():
        raise FileNotFoundError("媒体文件不存在")
    return path


class DebugState:
    def __init__(self) -> None:
        self._pipelines: dict[str, VisionPipeline] = {}
        self._library: dict[str, dict[str, dict]] = {key: {} for key in VARIANTS}
        self._lock = threading.RLock()

    def pipeline(self, variant: str) -> VisionPipeline:
        if variant not in VARIANTS:
            raise ValueError(f"未知模型变体：{variant}")
        pipeline = self._pipelines.get(variant)
        if pipeline is None:
            pipeline = VisionPipeline(variant=variant, providers=["cpu"], threads=4)
            self._pipelines[variant] = pipeline
        return pipeline

    def analyze(
        self,
        path: Path,
        variant: str,
        topk: int,
        interval_s: float,
        max_keyframes: int,
        display_name: str | None = None,
    ) -> dict:
        media_type = detect_type(path)
        if media_type not in {"image", "video"}:
            raise ValueError("只支持图片或视频文件")

        with self._lock:
            pipeline = self.pipeline(variant)
            if media_type == "image":
                payload, vector = pipeline._image_data(path, topk=topk)
                frames = [
                    {
                        "frame_index": 0,
                        "timestamp_s": 0.0,
                        "frame_path": str(path),
                        "embedding": vector,
                    }
                ]
            else:
                payload, frames = pipeline._video_data(
                    path,
                    topk=topk,
                    interval_s=interval_s,
                    max_keyframes=max_keyframes,
                )

            item = {
                "media_id": payload["media_id"],
                "type": payload["type"],
                "path": str(path),
                "name": display_name or path.name,
                "url": _media_url(path),
                "tags": payload["tags"]["items"],
                "frames": frames,
            }
            self._library[variant][payload["media_id"]] = item

        payload["media"]["url"] = item["url"]
        payload["media"]["display_name"] = item["name"]
        for frame in payload.get("keyframes", []):
            frame["url"] = _media_url(frame["path"])
        payload["debug"] = {
            "variant": variant,
            "library_count": len(self._library[variant]),
        }
        return payload

    def search(self, query: str, variant: str, topk: int) -> dict:
        query = query.strip()
        if not query:
            raise ValueError("请输入查询文字")

        with self._lock:
            pipeline = self.pipeline(variant)
            vector = pipeline.clip.encode_texts([query])[0]
            results = []
            for item in self._library[variant].values():
                best = None
                for frame in item["frames"]:
                    score = float(np.asarray(frame["embedding"], dtype=np.float32) @ vector)
                    if best is None or score > best["score"]:
                        best = {
                            "score": score,
                            "frame_index": int(frame["frame_index"]),
                            "timestamp_s": float(frame.get("timestamp_s", 0.0)),
                            "frame_path": frame.get("frame_path"),
                        }
                if best is None:
                    continue
                results.append(
                    {
                        "media_id": item["media_id"],
                        "type": item["type"],
                        "name": item["name"],
                        "url": item["url"],
                        "score": round(best["score"], 4),
                        "best_frame_index": best["frame_index"],
                        "best_timestamp_s": round(best["timestamp_s"], 2),
                        "frame_url": _media_url(best["frame_path"]),
                        "tags": item["tags"][:5],
                    }
                )
            results.sort(key=lambda row: row["score"], reverse=True)
            results = results[:topk]

        return {
            "query": query,
            "variant": variant,
            "count": len(results),
            "library_count": len(self._library[variant]),
            "results": results,
        }

    def reset(self, variant: str | None = None) -> dict:
        with self._lock:
            if variant:
                if variant not in VARIANTS:
                    raise ValueError(f"未知模型变体：{variant}")
                self._library[variant].clear()
            else:
                for items in self._library.values():
                    items.clear()
        return {"ok": True, "counts": self.counts()}

    def counts(self) -> dict[str, int]:
        return {key: len(items) for key, items in self._library.items()}


STATE = DebugState()


class DebugHandler(BaseHTTPRequestHandler):
    server_version = "VisionClipDebug/0.1"

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if parsed.path == "/api/status":
            self._json(
                {
                    "ok": True,
                    "default_variant": DEFAULT_VARIANT,
                    "variants": {
                        key: {
                            "label": spec.label,
                            "precision": spec.precision,
                            "size_mb": spec.approx_size_mb,
                        }
                        for key, spec in VARIANTS.items()
                    },
                    "defaults": {
                        "topk": DEFAULT_TOP_K,
                        "interval_s": DEFAULT_KEYFRAME_INTERVAL,
                        "max_keyframes": DEFAULT_MAX_KEYFRAMES,
                    },
                    "counts": STATE.counts(),
                    "samples": self._samples(),
                }
            )
            return
        if parsed.path == "/api/media":
            try:
                raw = parse_qs(parsed.query).get("path", [""])[0]
                self._file(_safe_media_path(raw))
            except Exception as exc:  # noqa: BLE001
                self._error(exc, HTTPStatus.NOT_FOUND)
            return
        self._static(parsed.path)

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        try:
            if parsed.path == "/api/analyze":
                fields, uploaded, original_name = self._multipart()
                if uploaded is None:
                    raise ValueError("请选择图片或视频")
                payload = self._analyze(uploaded, fields, display_name=original_name)
                self._json(payload)
                return
            if parsed.path == "/api/analyze-sample":
                data = self._body_json()
                relative = str(data.get("path", ""))
                path = (PROJECT_DIR / relative).resolve()
                if SAMPLES_DIR.resolve() not in path.parents or not path.is_file():
                    raise ValueError("样例路径无效")
                self._json(self._analyze(path, data))
                return
            if parsed.path == "/api/search":
                data = self._body_json()
                self._json(
                    STATE.search(
                        str(data.get("query", "")),
                        str(data.get("variant", DEFAULT_VARIANT)),
                        self._bounded_int(data.get("topk"), 1, 50, 10),
                    )
                )
                return
            if parsed.path == "/api/reset":
                data = self._body_json()
                variant = data.get("variant")
                self._json(STATE.reset(str(variant) if variant else None))
                return
            self._error(ValueError("接口不存在"), HTTPStatus.NOT_FOUND)
        except ValueError as exc:
            self._error(exc, HTTPStatus.BAD_REQUEST)
        except Exception as exc:  # noqa: BLE001
            self.log_error("request failed: %s", exc)
            self._error(exc, HTTPStatus.INTERNAL_SERVER_ERROR)

    def _analyze(
        self, path: Path, data: dict, display_name: str | None = None
    ) -> dict:
        return STATE.analyze(
            path=path,
            variant=str(data.get("variant", DEFAULT_VARIANT)),
            topk=self._bounded_int(data.get("topk"), 1, 30, DEFAULT_TOP_K),
            interval_s=self._bounded_float(data.get("interval_s"), 0.2, 60.0, 1.0),
            max_keyframes=self._bounded_int(
                data.get("max_keyframes"), 1, 64, DEFAULT_MAX_KEYFRAMES
            ),
            display_name=display_name,
        )

    def _samples(self) -> list[dict]:
        rows = []
        for directory in (SAMPLES_DIR / "raw", SAMPLES_DIR / "videos"):
            if not directory.exists():
                continue
            for path in sorted(directory.iterdir()):
                media_type = detect_type(path)
                if not media_type:
                    continue
                rows.append(
                    {
                        "name": path.name,
                        "path": str(path.relative_to(PROJECT_DIR)),
                        "type": media_type,
                        "url": _media_url(path),
                    }
                )
        return rows

    def _multipart(self) -> tuple[dict[str, str], Path | None, str | None]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > MAX_UPLOAD_BYTES:
            raise ValueError("上传为空或超过 512 MB")
        content_type = self.headers.get("Content-Type", "")
        if "multipart/form-data" not in content_type:
            raise ValueError("请求必须使用 multipart/form-data")
        body = self.rfile.read(length)
        message = BytesParser(policy=default).parsebytes(
            (
                f"Content-Type: {content_type}\r\n"
                "MIME-Version: 1.0\r\n\r\n"
            ).encode()
            + body
        )
        fields: dict[str, str] = {}
        uploaded = None
        original_name = None
        for part in message.iter_parts():
            name = part.get_param("name", header="content-disposition")
            filename = part.get_filename()
            if not name:
                continue
            payload = part.get_payload(decode=True) or b""
            if filename and name == "file":
                original_name = Path(filename).name
                suffix = Path(filename).suffix.lower()
                UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
                uploaded = UPLOAD_DIR / f"{uuid.uuid4().hex}{suffix}"
                uploaded.write_bytes(payload)
                if not detect_type(uploaded):
                    uploaded.unlink(missing_ok=True)
                    raise ValueError("不支持该文件类型")
            else:
                fields[name] = payload.decode("utf-8", errors="replace")
        return fields, uploaded, original_name

    def _body_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 1024 * 1024:
            return {}
        return json.loads(self.rfile.read(length).decode("utf-8"))

    @staticmethod
    def _bounded_int(value, minimum: int, maximum: int, fallback: int) -> int:
        try:
            return max(minimum, min(maximum, int(value)))
        except (TypeError, ValueError):
            return fallback

    @staticmethod
    def _bounded_float(value, minimum: float, maximum: float, fallback: float) -> float:
        try:
            return max(minimum, min(maximum, float(value)))
        except (TypeError, ValueError):
            return fallback

    def _static(self, raw_path: str) -> None:
        mapping = {
            "/": "index.html",
            "/index.html": "index.html",
            "/styles.css": "styles.css",
            "/app.js": "app.js",
        }
        name = mapping.get(raw_path)
        if not name:
            self._error(ValueError("页面不存在"), HTTPStatus.NOT_FOUND)
            return
        self._file(UI_DIR / name, cache=False)

    def _file(self, path: Path, cache: bool = True) -> None:
        content = path.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header(
            "Content-Type",
            mimetypes.guess_type(path.name)[0] or "application/octet-stream",
        )
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "public, max-age=3600" if cache else "no-store")
        self.end_headers()
        self.wfile.write(content)

    def _json(self, payload: dict, status: HTTPStatus = HTTPStatus.OK) -> None:
        content = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(content)

    def _error(self, exc: Exception, status: HTTPStatus) -> None:
        self._json(
            {"ok": False, "error": type(exc).__name__, "message": str(exc)},
            status,
        )

    def log_message(self, format: str, *args) -> None:
        print(f"[vision-debug] {self.address_string()} {format % args}", flush=True)


def serve(host: str = "127.0.0.1", port: int = 4188) -> None:
    if not UI_DIR.is_dir():
        raise FileNotFoundError(f"调试页面不存在：{UI_DIR}")
    server = ThreadingHTTPServer((host, port), DebugHandler)
    print(f"Vision CLIP debug UI: http://{host}:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


def main() -> int:
    parser = argparse.ArgumentParser(description="Vision CLIP 本地调试页面")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=4188)
    args = parser.parse_args()
    serve(args.host, args.port)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
