# vision_clip

**Cubby / 影格的无状态视觉理解能力模块。** 固定模型为
`OFA-Sys/chinese-clip-vit-base-patch16`，推理框架固定为 ONNX Runtime。
虚拟环境、模型权重、示例媒体和运行产物由初始化脚本下载或生成，不随 Git 分发。
初始化不修改仓库根 `package.json` 或其他共享配置。

能力：

- **图片理解**：中文 zero-shot 标签 + 512 维图文向量。
- **中文搜图**：文字直接检索图片，返回相似度。
- **视频理解**：ffmpeg 抽候选帧 → Chinese-CLIP 编码 → 去重得到关键帧 → 视频级向量。
- **中文搜视频**：返回命中的视频、最佳关键帧时间点与相似度。
- **向量输出**：返回图片单帧、视频关键帧的标签和向量，由 Calculate 统一存储。
- **可复用 Python API + CLI**：无 Web 依赖，可被 Tauri/Rust 或独立服务调用。

> 详细验证数据、选型依据与接入方案见 [REPORT.md](REPORT.md)。
>
> `output/*.sqlite`、`index.py` 及 `index/search/demo` CLI 只用于模型评测和演示，
> 不属于生产状态。生产媒体索引、搜索结果和任务状态全部由 `calculate/` 持有。

---

## 快速开始

```bash
cd algo/vision_clip
./scripts/setup.sh
```

脚本会：创建 `.venv` → 安装依赖 → 下载 Chinese-CLIP ONNX → 拆成 vision/text 子图 →
下载示例图 → 用 ffmpeg 生成示例视频 → 运行 `doctor`。

已初始化时直接运行：

```bash
cd algo/vision_clip
.venv/bin/python -m vision_clip demo
```

`demo` 会把 20 张示例图和 2 段示例视频写入 `output/demo.sqlite`，再跑 8 条中文查询。

### 调试页面

```bash
cd algo/vision_clip
.venv/bin/python -m vision_clip debug
open http://127.0.0.1:4188
```

页面支持上传图片/视频、使用内置样例、切换 int8/fp32、查看标签与推理耗时、浏览视频
关键帧，以及在当前会话媒体中运行中文语义检索。上传文件只保存在
`output/debug_uploads/`，服务只监听本机 `127.0.0.1`。

---

## 常用命令

```bash
# 环境与模型检查
.venv/bin/python -m vision_clip doctor

# 分析单张图片（中文标签 + 向量）
.venv/bin/python -m vision_clip analyze samples/raw/picsum-1025.jpg --topk 10

# 分析视频：抽帧、关键帧、标签、时间点
.venv/bin/python -m vision_clip analyze samples/videos/nature.mp4 --max-keyframes 12

# 建立索引（图片和视频可混在一起）
.venv/bin/python -m vision_clip index samples/raw samples/videos \
  --db output/library.sqlite --variant int8

# 中文检索
.venv/bin/python -m vision_clip search "绿色森林中的瀑布" --db output/library.sqlite --topk 5

# 输出 JSON（含 per-media / per-keyframe 结果）
.venv/bin/python -m vision_clip analyze samples/videos/nature.mp4 --out output/nature.json

# 速度基准与质量评测
.venv/bin/python -m vision_clip bench --variants fp32 int8 --threads 4 8 --out output/benchmark.json
.venv/bin/python -m vision_clip evaluate --out output/evaluation.json
```

默认变体是 `int8`（速度快约 3 倍，质量略低）；需要最高质量时使用 `--variant fp32`。
不同变体的向量空间不同，**索引和查询必须使用同一个 variant**。

---

## Python API

```python
from vision_clip import VisionPipeline

pipeline = VisionPipeline(variant="int8")

# 图片
image_result = pipeline.analyze_image("samples/raw/picsum-1025.jpg", topk=10)

# 视频
video_result = pipeline.analyze_video("samples/videos/nature.mp4", max_keyframes=12)
print(video_result["keyframes"][0]["timestamp_s"])
print(video_result["tags"]["items"])

# 下面仅为离线评测辅助；生产环境将分析结果交给 Calculate 入库与检索
pipeline.index_paths(["samples/raw", "samples/videos"], "output/library.sqlite")
hits = pipeline.search("output/library.sqlite", "水下的橙色水母", pipeline.clip, topk=5)
```

返回结构（简化）：

```json
{
  "schema_version": "1.0",
  "media_id": "8da7e84f...",
  "type": "video",
  "media": {"path": "...", "duration_s": 8.0, "width": 640, "height": 480},
  "tags": {"model": "chinese-clip-vit-b16-int8", "items": [{"name": "水母", "score": 0.45, "category": "动物"}]},
  "keyframes": [
    {"timestamp_s": 4.0, "path": "output/keyframes/.../frame-0005.jpg", "tags": [...], "score_to_video": 0.87}
  ],
  "embedding": {"model": "chinese-clip-vit-b16-int8", "dim": 512, "normalized": true, "encoding": "float32"},
  "timings_ms": {"probe": 76, "extract": 216, "encode": 478, "dedup": 0.05, "tags": 0.2, "total": 771}
}
```

图片没有 `keyframes`，`timings_ms` 为 `decode / encode / tags / total`。

---

## 目录结构

```text
algo/vision_clip/
├── README.md
├── REPORT.md                     # 验证报告：速度、标签、检索、视频、接入
├── requirements.txt              # 运行时依赖（不含 PyTorch）
├── requirements-parity.txt       # 可选：与 OFA-Sys PyTorch 权重做一致性校验
├── vision_clip/                  # Python 包
│   ├── clip.py                   # Chinese-CLIP ONNX 封装
│   ├── image.py                  # 解码 + 官方预处理
│   ├── video.py                  # ffprobe/ffmpeg 抽帧与关键帧去重
│   ├── tags_zh.py                # 中文 zero-shot 词表
│   ├── pipeline.py               # 图片/视频统一门面
│   ├── index.py                  # SQLite 媒体 + 帧向量索引
│   ├── media.py                  # 类型识别 / 内容 ID
│   ├── download.py               # 模型下载与 ONNX 拆分
│   ├── benchmark.py              # 速度基准
│   ├── evaluate.py               # 中文标签与检索评测
│   ├── debug_server.py           # 本地调试 API 与静态服务
│   └── cli.py                    # 命令行
├── debug_ui/                     # 无构建依赖的调试页面
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── scripts/
│   ├── setup.sh
│   ├── fetch_model.py
│   ├── fetch_samples.py
│   ├── make_demo_videos.py
│   └── verify_torch_parity.py
├── eval/ground_truth_zh.json     # 19 张图 / 36 条检索 / 8 条视频查询
├── sql/schema.sql                # 接入示意表
├── models/                       # gitignore
├── samples/                      # gitignore
└── output/                       # gitignore
```

---

## 模型与许可证

| 项 | 值 |
| --- | --- |
| 源模型 | `OFA-Sys/chinese-clip-vit-base-patch16` |
| 结构 | ViT-B/16 图像编码 + RoBERTa-wwm-base 文本编码，投影 512 维 |
| ONNX 来源 | `Xenova/chinese-clip-vit-base-patch16`（同源转换） |
| 许可 | 模型卡未声明；代码基于 Apache-2.0 的 open_clip，分发权重前需确认 |
| fp32 拆分模型 | vision 329 MB + text 390 MB ≈ 719 MB |
| int8 拆分模型 | vision 84 MB + text 99 MB ≈ 182 MB |
| 预处理 | 直接 resize 224×224（`do_center_crop=false`）+ CLIP mean/std |
| 文本 | `[CLS]...[SEP]`，截断 52 token，按 batch 最长补齐 |

`download.py` 会把完整 ONNX 拆成 `vision_model_*.onnx` 与 `text_model_*.onnx`：
单图推理只执行视觉分支，单条文本查询只执行文本分支。拆分后与完整模型输出一致
（fp32：图像/文本余弦 1.000000；int8：0.981 / 0.970）。

模型文件不随仓库分发；`scripts/fetch_model.py` 会下载并生成拆分文件。

---

## 视频关键帧策略

1. `ffprobe` 读取时长、分辨率、fps。
2. `ffmpeg` 按时间均匀抽候选帧；间隔会自动放大，保证不超过 `--max-keyframes`。
3. 用 Chinese-CLIP 编码候选帧，相邻帧余弦 ≥ 0.95 视为重复，保留场景首帧。
4. 视频级向量 = 保留关键帧向量的均值并归一化；视频标签 = 各关键帧标签去重合并。
5. 检索时逐帧打分，按媒体聚合取最高分，因此能返回视频内的最佳时间点。

当前实现面向本地验证；正式产品可把均匀抽帧换成场景切分（ffmpeg scene score 或
平台原生解码），`extract_frames` / `deduplicate_frames` 接口保持不变。

---

## 验证结果摘要

19 张示例图、36 条中文检索查询、2 段 8 秒示例视频（详见 [REPORT.md](REPORT.md)）：

| 指标 | fp32 | int8 |
| --- | --- | --- |
| 标签概念 Recall@5 | 0.589 | 0.511 |
| 标签概念 Recall@10 | 0.764 | 0.738 |
| 图文检索 Recall@1 | 94.4% | 91.7% |
| 图文检索 Recall@3 | 100% | 97.2% |
| 视频检索 Top-1 正确 | 8/8 | 8/8 |
| 关键帧时间点命中（±1s） | 8/8 | 8/8 |
| 单图编码延迟（4 线程） | 119 ms | 38 ms |
| 单条中文查询（4 线程） | 7.5 ms | 3.1 ms |
| 模型内存占用 | ~1.0 GB | ~0.55 GB |

CPU：Apple M3 Pro / 12 核，ONNX Runtime 1.32，Python 3.12。

---

## 接入建议（摘要）

- 生产端可直接用 Rust `ort` crate 加载同两个 ONNX 文件；预处理、tokenizer、向量
  归一化按本模块实现即可，不需要 Python 服务。
- 索引在后台任务中生成；建议 `int8` 做交互索引、`fp32` 做可选高质量重建，二者
  独立 `model_id`，换模型不改变媒体身份。
- 图片单条编码即可；批量在当前 CPU 上不提升吞吐，不建议为了吞吐盲目加大 batch。
- 视频抽帧建议独立 worker（ffmpeg CPU 成本与编码成本相当）；抽帧失败不阻塞图片索引。
- SQLite 直接存 float32 BLOB 在 5k 帧规模查询约 26 ms；到十万级应换 sqlite-vec /
  usearch 等 ANN，接口保持 `media_id + model_id + frame + timestamp`。
- CoreML EP 可以运行，但本机 ORT 1.32 上加载约 8 秒、单图约 121 ms，慢于 CPU int8
  的 38 ms；验证阶段固定使用 CPU EP，详见报告。

---

## 已知限制

- zero-shot 标签是**候选建议**，不是校准概率。相关标签与无关标签的分数差可能只有
  0.02–0.05，直接按固定阈值过滤会误删/误留；产品侧应结合相对分差、用户反馈与
  自动补全。
- 中文词表是人工维护的 94 个标签，不覆盖 OCR、文档、商品、屏幕内容等长尾。
- 视频使用均匀抽帧 + 嵌入去重，超短视频、渐变转场、纯静态画面会少抽帧。
- 不做语音/字幕理解，视频只取画面。
- HEIC/HEIF 依赖 Pillow 解码能力；正式产品应走 macOS ImageIO / Windows WIC。
- SQLite 检索是全量扫描，规模上限约几万帧；更大规模需要 ANN。
