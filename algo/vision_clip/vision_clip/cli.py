"""vision_clip 命令行入口：python -m vision_clip <command>。"""

from __future__ import annotations

import argparse
import json
import platform
import shutil
import sys
import threading
from contextlib import redirect_stdout
from pathlib import Path

import onnxruntime as ort

from .benchmark import run as run_benchmark
from .clip import ChineseClip
from .config import (
    DEFAULT_MAX_KEYFRAMES,
    DEFAULT_TOP_K,
    DEFAULT_VARIANT,
    MODEL_DIR,
    MODEL_KEY,
    MODEL_LICENSE,
    ONNX_REPO,
    OUTPUT_DIR,
    PROJECT_DIR,
    SAMPLES_DIR,
    SOURCE_REPO,
    VARIANTS,
)
from .demo_media import make_demo_videos
from .download import ensure_model, model_status
from .evaluate import run as run_evaluation
from .index import MediaIndex
from .media import collect_media, detect_type
from .pipeline import VisionPipeline
from .samples import fetch_samples


def _relative(path: str | Path) -> str:
    try:
        return str(Path(path).resolve().relative_to(PROJECT_DIR))
    except ValueError:
        return str(path)


def _print_tags(tags: list[dict], limit: int = 6) -> str:
    return ", ".join(f"{tag['name']}({tag['score']:.2f})" for tag in tags[:limit])


def cmd_doctor(_args: argparse.Namespace) -> int:
    print(f"project      {PROJECT_DIR}")
    print(f"python       {platform.python_version()} ({platform.machine()})")
    print(f"onnxruntime  {ort.__version__}")
    print(f"providers    {', '.join(ort.get_available_providers())}")
    print(f"ffmpeg       {shutil.which('ffmpeg') or '未找到'}")
    print(f"model        {MODEL_KEY}  源模型 {SOURCE_REPO}")
    print(f"onnx 来源     {ONNX_REPO}  许可 {MODEL_LICENSE}")
    print(f"模型目录      {MODEL_DIR}")
    rows = model_status()
    for row in rows:
        print(
            f"{row['variant']:5} {row['model_id']:26} ready={str(row['ready']):5} "
            f"size={row['size_mb']:7.1f} MB"
        )
    images = list((SAMPLES_DIR / "raw").glob("*.jpg"))
    videos = list((SAMPLES_DIR / "videos").glob("*.mp4"))
    print(f"samples      {len(images)} images, {len(videos)} videos")
    ready = next(row["ready"] for row in rows if row["variant"] == DEFAULT_VARIANT)
    return 0 if ready else 1


def cmd_fetch(args: argparse.Namespace) -> int:
    meta = ensure_model(tuple(args.variants), force=args.force, keep_full=args.keep_full)
    for row in meta["variants"]:
        print(
            f"{row['variant']:5} {row['model_id']:26} vision={row['vision_mb']:.1f}MB "
            f"text={row['text_mb']:.1f}MB"
        )
    if args.samples:
        manifest = fetch_samples(force=args.force)
        print(f"samples {len(manifest)}")
    if args.videos:
        for path in make_demo_videos():
            print(f"video {path}")
    return 0


def _analyze_path(pipeline: VisionPipeline, path: Path, args: argparse.Namespace) -> dict:
    media_type = detect_type(path)
    if media_type == "image":
        return pipeline.analyze_image(path, topk=args.topk, with_vector=args.with_vector)
    if media_type == "video":
        return pipeline.analyze_video(
            path, topk=args.topk, interval_s=args.interval,
            max_keyframes=args.max_keyframes, with_vector=args.with_vector,
        )
    raise ValueError(f"不支持的媒体格式：{path}")


def cmd_worker(args: argparse.Namespace) -> int:
    # Keep stdout reserved for the line protocol, including during model startup.
    output = sys.stdout
    print(json.dumps({"threadId": threading.get_native_id()}), file=output, flush=True)
    with redirect_stdout(sys.stderr):
        pipeline = VisionPipeline(variant=args.variant, providers=["cpu"])
        pipeline.warmup()
        for line in sys.stdin:
            request = json.loads(line)
            results = []
            for raw in request["paths"]:
                try:
                    payload = _analyze_path(pipeline, Path(raw), args)
                    results.append(json.dumps(payload, ensure_ascii=False, allow_nan=False))
                except Exception as exc:
                    print(f"CLIP 分析失败：{exc}", file=sys.stderr)
                    results.append("null")
            print(f'{{"id":{json.dumps(request["id"])},"results":[{",".join(results)}]}}',
                  file=output, flush=True)
    return 0


def cmd_analyze(args: argparse.Namespace) -> int:
    paths = collect_media(args.paths, default_dir=SAMPLES_DIR / "raw")
    if not paths:
        print("没有可处理的图片或视频")
        return 1
    pipeline = VisionPipeline(
        variant=args.variant, providers=args.providers, threads=args.threads
    )
    pipeline.warmup()
    results = []
    for path in paths:
        payload = _analyze_path(pipeline, path, args)
        results.append(payload)
        if args.out or args.json:
            continue
        print(f"\n[{payload['type']}] {_relative(path)}  id={payload['media_id'][:12]}")
        print(f"  tags: {_print_tags(payload['tags']['items'])}")
        if payload["type"] == "video":
            print(
                f"  duration={payload['media']['duration_s']}s "
                f"frames={len(payload['keyframes'])} "
                f"extract={payload['timings_ms']['extract']}ms "
                f"encode={payload['timings_ms']['encode']}ms"
            )
            for frame in payload["keyframes"]:
                print(
                    f"    {frame['timestamp_s']:5.1f}s {Path(frame['path']).name} "
                    f"{_print_tags(frame['tags'], 3)}"
                )
        else:
            print(f"  timings: {payload['timings_ms']}")
    if args.out:
        output = Path(args.out)
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"saved {output} media={len(results)}")
    elif args.json:
        print(json.dumps(results, ensure_ascii=False, indent=2))
    return 0


def cmd_index(args: argparse.Namespace) -> int:
    paths = collect_media(args.paths, default_dir=SAMPLES_DIR / "raw")
    if not paths:
        print("没有可索引的图片或视频")
        return 1
    pipeline = VisionPipeline(
        variant=args.variant, providers=args.providers, threads=args.threads
    )
    summary = pipeline.index_paths(
        paths,
        args.db,
        topk=args.topk,
        interval_s=args.interval,
        max_keyframes=args.max_keyframes,
    )
    print(
        f"indexed media={summary['media']} frames={summary['frames']} "
        f"elapsed={summary['elapsed_ms']}ms db={summary['database']}"
    )
    for entry in summary["entries"]:
        print(
            f"  [{entry['type']:5}] {_relative(entry['path'])} "
            f"keyframes={entry['keyframes']} tags={_print_tags(entry['tags'], 4)}"
        )
    return 0


def cmd_search(args: argparse.Namespace) -> int:
    database = Path(args.db)
    if not database.exists():
        print(f"索引不存在：{database}，请先运行 index 或 demo")
        return 1
    pipeline = VisionPipeline(
        variant=args.variant, providers=args.providers, threads=args.threads
    )
    hits = pipeline.search(database, args.query, pipeline.clip, topk=args.topk)
    if not hits:
        print("没有命中；请确认索引使用的模型与 --variant 一致")
        return 1
    print(f"query: {args.query}  model={pipeline.model_id}")
    for rank, hit in enumerate(hits, start=1):
        timestamp = (
            f" @{hit['best_timestamp_s']:.1f}s" if hit["type"] == "video" else ""
        )
        print(
            f"{rank:2}. [{hit['type']:5}] {_relative(hit['path']):40} "
            f"score={hit['score']:.4f}{timestamp}"
        )
    if args.json:
        print(json.dumps(hits, ensure_ascii=False, indent=2))
    return 0


def cmd_demo(args: argparse.Namespace) -> int:
    images = sorted((SAMPLES_DIR / "raw").glob("*.jpg"))[: args.limit]
    videos = sorted((SAMPLES_DIR / "videos").glob("*.mp4"))
    if not videos:
        try:
            videos = make_demo_videos()
            print(f"generated {len(videos)} demo videos")
        except Exception as exc:  # noqa: BLE001
            print(f"视频示例不可用：{exc}")
            videos = []
    if not images and not videos:
        print("samples 为空，请先运行 scripts/fetch_samples.py")
        return 1
    database = OUTPUT_DIR / "demo.sqlite"
    if database.exists():
        database.unlink()
    pipeline = VisionPipeline(
        variant=args.variant, providers=args.providers, threads=args.threads
    )
    pipeline.warmup()
    summary = pipeline.index_paths(
        [*images, *videos], database, topk=args.topk, max_keyframes=12
    )
    print(
        f"indexed media={summary['media']} frames={summary['frames']} "
        f"elapsed={summary['elapsed_ms']}ms model={summary['model']}"
    )
    queries = args.queries or [
        "木地板上的一只黑色小狗",
        "在湖上划独木舟的女人",
        "绿色森林中的瀑布",
        "手冲咖啡器具",
        "水下的橙色水母",
        "新鲜的草莓",
        "沙滩上休息的海象",
        "红唇女性的特写",
    ]
    searches = []
    for query in queries:
        hits = pipeline.search(database, query, pipeline.clip, topk=3)
        searches.append({"query": query, "hits": hits})
        print(f"\nquery: {query}")
        for rank, hit in enumerate(hits, start=1):
            timestamp = (
                f" @{hit['best_timestamp_s']:.1f}s" if hit["type"] == "video" else ""
            )
            print(
                f"  {rank}. [{hit['type']:5}] {_relative(hit['path']):38} "
                f"{hit['score']:.4f}{timestamp}"
            )
    output = OUTPUT_DIR / "demo.json"
    output.write_text(
        json.dumps(
            {
                "schema_version": "1.0",
                "model": pipeline.model_id,
                "database": str(database),
                "index": summary,
                "searches": searches,
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    print(f"\nsaved {output}")
    return 0


def cmd_bench(args: argparse.Namespace) -> int:
    run_benchmark(
        images_dir=Path(args.images) if args.images else None,
        variants=tuple(args.variants),
        providers=tuple(args.providers),
        threads_list=tuple(args.threads),
        batch_sizes=tuple(args.batch_sizes),
        repeats=args.repeats,
        output=Path(args.out) if args.out else None,
        with_video=not args.skip_video,
    )
    return 0


def cmd_evaluate(args: argparse.Namespace) -> int:
    run_evaluation(
        variants=tuple(args.variants),
        output=Path(args.out) if args.out else None,
        topk=args.topk,
        with_video=not args.skip_video,
    )
    return 0


def cmd_embed_text(args: argparse.Namespace) -> int:
    clip = ChineseClip(variant=args.variant, text_only=True)
    vector = clip.encode_texts([args.query])[0]
    print(json.dumps({"modelId": clip.model_id, "vector": vector.tolist()}, allow_nan=False))
    return 0


def cmd_debug(args: argparse.Namespace) -> int:
    from .debug_server import serve

    serve(host=args.host, port=args.port)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="vision-clip",
        description="Chinese-CLIP 图片/视频视觉理解：标签、向量检索与关键帧搜索",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    doctor = sub.add_parser("doctor", help="检查模型、ONNX Runtime、ffmpeg 与样例")
    doctor.set_defaults(func=cmd_doctor)

    fetch = sub.add_parser("fetch", help="下载 Chinese-CLIP ONNX 并拆分 vision/text")
    fetch.add_argument("--variants", nargs="*", default=list(VARIANTS))
    fetch.add_argument("--samples", action="store_true")
    fetch.add_argument("--videos", action="store_true")
    fetch.add_argument("--force", action="store_true")
    fetch.add_argument("--keep-full", action="store_true")
    fetch.set_defaults(func=cmd_fetch)

    analyze = sub.add_parser("analyze", help="分析图片或视频（标签 + 向量 + 关键帧）")
    analyze.add_argument("paths", nargs="*")
    analyze.add_argument("--variant", default=DEFAULT_VARIANT, choices=list(VARIANTS))
    analyze.add_argument("--topk", type=int, default=DEFAULT_TOP_K)
    analyze.add_argument("--interval", type=float, default=1.0)
    analyze.add_argument("--max-keyframes", type=int, default=DEFAULT_MAX_KEYFRAMES)
    analyze.add_argument("--with-vector", action="store_true")
    analyze.add_argument("--out", default=None)
    analyze.add_argument("--json", action="store_true")
    analyze.add_argument("--providers", nargs="*", default=["cpu"])
    analyze.add_argument("--threads", type=int, default=None)
    analyze.set_defaults(func=cmd_analyze)

    worker = sub.add_parser("worker", help="通过标准输入持续接收媒体分析请求")
    worker.add_argument("--variant", default=DEFAULT_VARIANT, choices=list(VARIANTS))
    worker.set_defaults(func=cmd_worker, topk=10, interval=1.0,
                        max_keyframes=DEFAULT_MAX_KEYFRAMES, with_vector=True)

    index = sub.add_parser("index", help="把图片/视频写入 SQLite 向量索引")
    index.add_argument("paths", nargs="*")
    index.add_argument("--db", default="output/library.sqlite")
    index.add_argument("--variant", default=DEFAULT_VARIANT, choices=list(VARIANTS))
    index.add_argument("--topk", type=int, default=DEFAULT_TOP_K)
    index.add_argument("--interval", type=float, default=1.0)
    index.add_argument("--max-keyframes", type=int, default=DEFAULT_MAX_KEYFRAMES)
    index.add_argument("--providers", nargs="*", default=["cpu"])
    index.add_argument("--threads", type=int, default=None)
    index.set_defaults(func=cmd_index)

    search = sub.add_parser("search", help="中文文字搜索图片与视频")
    search.add_argument("query")
    search.add_argument("--db", default="output/library.sqlite")
    search.add_argument("--variant", default=DEFAULT_VARIANT, choices=list(VARIANTS))
    search.add_argument("--topk", type=int, default=10)
    search.add_argument("--providers", nargs="*", default=["cpu"])
    search.add_argument("--threads", type=int, default=None)
    search.add_argument("--json", action="store_true")
    search.set_defaults(func=cmd_search)

    embed_text = sub.add_parser("embed-text", help="输出用于语义搜索的文本向量")
    embed_text.add_argument("--variant", default=DEFAULT_VARIANT, choices=list(VARIANTS))
    embed_text.add_argument("query")
    embed_text.set_defaults(func=cmd_embed_text)

    demo = sub.add_parser("demo", help="端到端演示：图片 + 视频入库、中文检索")
    demo.add_argument("--limit", type=int, default=20)
    demo.add_argument("--variant", default=DEFAULT_VARIANT, choices=list(VARIANTS))
    demo.add_argument("--topk", type=int, default=10)
    demo.add_argument("--queries", nargs="*", default=None)
    demo.add_argument("--providers", nargs="*", default=["cpu"])
    demo.add_argument("--threads", type=int, default=None)
    demo.set_defaults(func=cmd_demo)

    debug = sub.add_parser("debug", help="启动图片/视频算法调试页面")
    debug.add_argument("--host", default="127.0.0.1")
    debug.add_argument("--port", type=int, default=4188)
    debug.set_defaults(func=cmd_debug)

    bench = sub.add_parser("bench", help="速度基准")
    bench.add_argument("--images", default=None)
    bench.add_argument("--variants", nargs="*", default=list(VARIANTS))
    bench.add_argument("--providers", nargs="*", default=["cpu"])
    bench.add_argument("--threads", nargs="*", type=int, default=[4])
    bench.add_argument("--batch-sizes", nargs="*", type=int, default=[1, 4, 8])
    bench.add_argument("--repeats", type=int, default=3)
    bench.add_argument("--skip-video", action="store_true")
    bench.add_argument("--out", default=None)
    bench.set_defaults(func=cmd_bench)

    evaluate = sub.add_parser("evaluate", help="中文标签、图文检索与视频检索评测")
    evaluate.add_argument("--variants", nargs="*", default=list(VARIANTS))
    evaluate.add_argument("--topk", type=int, default=10)
    evaluate.add_argument("--skip-video", action="store_true")
    evaluate.add_argument("--out", default=None)
    evaluate.set_defaults(func=cmd_evaluate)

    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
