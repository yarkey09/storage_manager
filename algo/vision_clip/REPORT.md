# Chinese-CLIP 视觉理解技术前置验证报告

- 日期：2026-11-29
- 范围：`vision_clip/` 独立模块；模型固定为 `OFA-Sys/chinese-clip-vit-base-patch16`；推理框架固定为 ONNX Runtime。
- 目标：验证图片中文标签、图片/视频中文检索、视频关键帧抽帧与后续接入方式。
- 结论使用本机实测数据，样本规模有限，数字用于选型与工程量级判断，不作为公开基准。

---

## 0. 结论摘要

1. **模型与运行时可行。** Chinese-CLIP ViT-B/16 的 ONNX 拆分模型可在 CPU EP 稳定运行；fp32
   版本与 OFA-Sys 原始 PyTorch 权重的图像/文本 embedding 余弦均为 **1.000000**，说明 ONNX
   转换与本地拆分没有引入数值偏差。
2. **推荐默认使用 int8。** 单图编码 **37.9 ms**（4 线程）vs fp32 **119.1 ms**；内存
   **0.55 GB** vs **1.0 GB**；中文标签 Recall@10 仅从 0.764 降到 0.738，图文检索
   Recall@1 从 94.4% 降到 91.7%。速度收益约 3 倍，质量损失可控。
3. **中文检索可用。** 36 条中文查询，int8 Recall@1 91.7%、Recall@3 97.2%；fp32
   Recall@1 94.4%、Recall@3 100%。错例集中在“山谷/河流/湖泊”这类相似场景。
4. **视频闭环可用。** 8 秒示例视频（4 个场景）在 int8 下索引约 **0.62–0.77 s**；
   8 条视频查询 Top-1 视频 **8/8** 正确，最佳关键帧时间点 **8/8** 落在目标场景 ±1 s。
5. **标签是候选建议，不是自动真值。** Top-1 标签在 19 张图中 16 张命中人工概念，
   Top-3 为 19/19；但正确标签与噪声标签的平均分差只有 **0.026**，不应按固定阈值
   自动写标签。产品侧应展示 Top-3，并让用户确认/纠正。
6. **接入方式固定为“Rust/桌面进程内 ONNX Runtime + CPU EP + SQLite”。** CoreML EP 虽然
   能运行，但加载约 8.2 s、单图 121 ms，慢于 CPU int8，且需要额外编译缓存，不作为首选。
   同一对 split ONNX 可被 Python 验证与 Rust `ort` 直接复用。
7. **SQLite 暴力检索在 5k 帧规模约 25.7 ms**；十万级需要 ANN。当前 schema 与检索接口
   已经把媒体、模型版本、帧号和关键帧时间点解耦，后续替换 ANN 不影响上层。

---

## 1. 验证环境

| 项 | 值 |
| --- | --- |
| 机器 | Apple M3 Pro，12 核，36 GB 内存 |
| 系统 | macOS 26.5.2 arm64 |
| Python | 3.12.7（模块自带 `.venv`） |
| ONNX Runtime | 1.32.0（CPUExecutionProvider / CoreMLExecutionProvider） |
| ffmpeg | 7.1.1（系统路径） |
| 模型 | `OFA-Sys/chinese-clip-vit-base-patch16` |
| ONNX 转换 | `Xenova/chinese-clip-vit-base-patch16`（同源权重；模型卡未声明许可，代码基于 Apache-2.0 open_clip，分发前需确认） |
| 评测图片 | 19 张 picsum/Unsplash 示例图（800×600） |
| 评测视频 | 2 段 8 秒示例视频（由示例图 + ffmpeg 生成，640×480，4 个 2 秒场景） |

所有模型、样例与输出均在 `vision_clip/` 内，已被 `.gitignore` 排除；未改动仓库根
`package.json`、README 或其他共享配置。

---

## 2. 模型交付形态与数值一致性

### 2.1 为什么拆成 vision / text 两个 ONNX

完整 Chinese-CLIP ONNX 同时包含图像编码器与文本编码器，输入需要同时提供
`pixel_values`、`input_ids`、`attention_mask`。单图编码如果走完整图，会白白执行文本分支。
`scripts/fetch_model.py` 使用 `onnx.utils.extract_model` 拆出：

- `vision_model_*.onnx`：`pixel_values [B,3,224,224] → image_embeds [B,512]`
- `text_model_*.onnx`：`input_ids [B,T] + attention_mask [B,T] → text_embeds [B,512]`

| 变体 | vision 大小 | text 大小 | 合计 |
| --- | ---: | ---: | ---: |
| fp32 | 329.2 MB | 389.8 MB | 719.0 MB |
| int8 | 83.5 MB | 98.6 MB | 182.1 MB |

### 2.2 数值一致性

| 对比 | 图像余弦 | 文本余弦 | 说明 |
| --- | ---: | ---: | --- |
| fp32 拆分 vs 完整 ONNX | 1.000000 | 1.000000 | 拆分无损 |
| int8 拆分 vs 完整 ONNX | 0.980964 | 0.970254 | 量化误差 |
| fp32 ONNX vs OFA-Sys PyTorch | 1.000000 | 1.000000 | 与原始权重一致 |
| int8 ONNX vs OFA-Sys PyTorch | 0.980964 | 0.964583 | 量化误差 |

同一图文样本的余弦相似度：PyTorch/fp32 ONNX 均为 **0.5141**；int8 为 **0.5039**。
复现命令：

```bash
.venv/bin/python scripts/fetch_model.py
.venv/bin/python scripts/verify_torch_parity.py   # 需要 requirements-parity.txt
```

### 2.3 预处理与 tokenizer

- 图像：按 `ChineseCLIPFeatureExtractor` 配置直接 resize 到 224×224（`do_center_crop=false`），
  BICUBIC，RGB，除以 255，再按 CLIP mean/std 归一化。
- 文本：BERT 中文 tokenizer，`[CLS]`/`[SEP]`，`[PAD]=0`；截断 52 token，按 batch 最长补齐。
- 归一化：图像、文本 embedding 均做 L2 归一化后存库/检索。

---

## 3. 推理速度

### 3.1 单图编码（包含预处理，不含磁盘解码）

| 变体 | 线程 | Batch | 预处理中位数 | 视觉推理中位数 | P95 | 吞吐（图/秒） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| fp32 | 4 | 1 | 2.7 ms | **119.1 ms** | 119.5 ms | 8.4 |
| fp32 | 4 | 4 | 11.4 ms | 439.5 ms | 441.5 ms | 9.1 |
| fp32 | 4 | 8 | 21.8 ms | 857.5 ms | 1011.5 ms | 9.3 |
| fp32 | 8 | 1 | 2.7 ms | **87.8 ms** | 89.7 ms | 11.4 |
| int8 | 4 | 1 | 2.7 ms | **37.9 ms** | 39.4 ms | 26.4 |
| int8 | 4 | 4 | 10.8 ms | 146.7 ms | 150.1 ms | 27.3 |
| int8 | 4 | 8 | 22.0 ms | 301.1 ms | 310.0 ms | 26.6 |
| int8 | 8 | 1 | 2.9 ms | **32.6 ms** | 38.4 ms | 30.7 |

结论：

- int8 约为 fp32 的 **3.1–3.6 倍**速度。
- 增大 batch 在本机 CPU 上没有吞吐收益，反而增加尾延迟；**单图/小批并发优于大 batch**。
- 8 线程比 4 线程提升约 14–35%，但会挤占其他后台任务；桌面端建议 4 线程起步。
- int8 模型加载约 **195 ms**，fp32 约 **521 ms**（4 线程）。

### 3.2 文本侧

| 变体 | 线程 | 单条中文查询 | 94 个标签 prompt（冷） |
| --- | ---: | ---: | ---: |
| fp32 | 4 | 7.5 ms | 281.8 ms |
| int8 | 4 | **3.1 ms** | 99.8 ms |
| int8 | 8 | 3.9 ms | 103.8 ms |

标签 prompt embedding 只在首次/词表变化时计算，之后可缓存到本地 npz（本模块已实现），
在线查询只付单条文本编码成本。

### 3.3 端到端图片分析（int8，4 线程）

| 阶段 | 中位数 | P95 |
| --- | ---: | ---: |
| 解码 | 2.96 ms | 4.78 ms |
| 图像编码 | 37.64 ms | 39.97 ms |
| 标签打分 | 0.05 ms | 0.07 ms |
| **合计** | **41.73 ms** | **43.86 ms** |

粗略容量估算（仅编码，不含 I/O 与排队）：

| 规模 | int8 / 4 线程 | int8 / 8 线程 | fp32 / 4 线程 |
| --- | ---: | ---: | ---: |
| 10,000 张 | ~6.3 min | ~5.4 min | ~19.9 min |
| 50,000 张 | ~31.6 min | ~27.2 min | ~99.3 min |
| 100,000 张 | ~63 min | ~54 min | ~198 min |

实际索引应作为低优先级后台任务，按电源/散热/用户活动限速；不要阻塞 UI 线程。

### 3.4 视频索引（8 秒、8 个候选帧、4 个关键帧）

| 变体 | 视频 | probe | 抽帧 | 编码 | 去重 | 合计 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| int8 | nature.mp4 | 76 ms | 217 ms | 478 ms | 0.04 ms | **771 ms** |
| int8 | city_life.mp4 | 86 ms | 207 ms | 325 ms | 0.05 ms | **619 ms** |
| fp32 | nature.mp4 | 74 ms | 184 ms | 975 ms | 0.04 ms | 1236 ms |
| fp32 | city_life.mp4 | 81 ms | 185 ms | 1041 ms | 0.03 ms | 1311 ms |

抽帧（ffmpeg）与编码成本接近，长视频应把抽帧放到独立 worker，并限制并发；图片索引
不应被视频任务阻塞。

---

## 4. 标签效果

### 4.1 方法

- 词表：94 个中文标签（人物/动物/自然/食物/城市/物品/屏幕内容/风格/活动），保存在
  `vision_clip/tags_zh.py`，可整体迁入数据库。
- 图片：19 张；每张人工标注 3–5 个概念，每个概念给同义词组；命中 Top-K 标签即算命中。
- 指标：概念 Recall@5 / Recall@10（按图片宏平均）以及 Top-1/Top-3 是否命中任一概念。

### 4.2 结果

| 变体 | Recall@5 | Recall@10 | Top-1 命中 | Top-3 命中 |
| --- | ---: | ---: | ---: | ---: |
| fp32 | 0.589 | **0.764** | 16/19 | 19/19 |
| int8 | 0.511 | **0.738** | 16/19 | 19/19 |

### 4.3 典型输出（int8，Top-6）

| 图片 | 标签 |
| --- | --- |
| 八哥犬裹毛毯 | 狗 0.42、露营 0.39、野生动物 0.39、玩具 0.39、人物 0.39、微距 0.38 |
| 森林小鹿 | 鹿 0.46、野生动物 0.42、微距 0.42、弱光 0.42、风景照 0.41、模糊 0.40 |
| 森林瀑布 | 瀑布 0.45、风景照 0.41、森林 0.40、雾 0.40、山 0.40、悬崖 0.39 |
| 手冲咖啡 | 咖啡 0.42、茶 0.39、弱光 0.39、特写 0.39、模糊 0.39、厨房 0.38 |
| 水母 | 水母 0.46、微距 0.40、艺术品 0.40、鲸鱼 0.39、鱼 0.39、野生动物 0.39 |
| 女性特写 | 人像 0.41、微距 0.39、特写 0.39、弱光 0.39、模糊 0.38、女人 0.38 |

### 4.4 解释与产品建议

- **Top-1 多数正确，Top-3 几乎覆盖主要概念**；但第 2–6 位常混入“微距/弱光/模糊/旅行/
  露营/风景照”等场景或拍摄风格标签。
- 正确标签与次优标签的平均分差只有 **0.026**，最小 **0.004**。固定绝对阈值（例如 0.35）
  在真实照片上会同时保留大量噪声；按分数排序、展示 Top-3 更稳。
- 建议产品策略：
  1. 自动标签只作为**建议**，默认展示 Top-3，带置信度条/来源。
  2. 用户确认后写入手动标签；规则标签与 CLIP 建议分开存储（沿用技术方案中的
     `manual` / `rule` 来源标记，并新增 `clip`）。
  3. 用用户接受/拒绝数据做每标签阈值校准；不要用单一全局阈值。
  4. 对“屏幕截图/文档/代码”等类别，CLIP 能力弱，后续应补 OCR/UI 分类器。
- fp32 比 int8 的 Recall@10 高约 2.6 个百分点；如果标签质量优先且可接受 3 倍耗时，
  用 fp32 重建；否则 int8 足够做候选。

---

## 5. 中文图文检索

### 5.1 方法

- 19 张图片作为图库；36 条中文查询：18 条偏直接描述，18 条偏语义改写。
- 指标：Recall@1、Recall@3、MRR；多目标查询取目标中最好的排名。
- 图库很小（19 张），存在天花板效应，结果用于验证中文语义方向，不代表大规模绝对水平。

### 5.2 结果

| 变体 | Recall@1 | Recall@3 | MRR | 直接查询 Top-1 | 改写查询 Top-1 |
| --- | ---: | ---: | ---: | ---: | ---: |
| fp32 | **94.4%** | **100%** | **0.968** | 94.4% | 94.4% |
| int8 | 91.7% | 97.2% | 0.947 | 94.4% | 88.9% |

### 5.3 错例

- fp32：`有河流和松树的山谷` → 第 3 名（前两名是河边森林、瀑布）；`被森林环绕的平静湖面`
  → 第 2 名。
- int8：在上述两条之外，`有峭壁和松树的山谷` → 第 4 名。
- 错例集中在“山谷/河流/湖泊/瀑布”这类共享元素多的自然场景，属于预期内的细粒度困难。

### 5.4 结论

- 中文查询与图片的语义对齐成立；Top-3 在 int8 下 97.2%，产品可以先用 Top-3 候选，
  再结合文件名/标签/日期过滤。
- 不同精度变体的向量空间不可混用；DB 中按 `model_id` 分开存储，切换变体时必须重建索引。
- 检索查询很短（3–15 个汉字），文本编码 3–8 ms，不是瓶颈；主要成本在图片编码与索引扫描。

---

## 6. 视频关键帧与检索

### 6.1 实现

1. `ffprobe` 读取时长/分辨率/fps。
2. `ffmpeg` 均匀抽候选帧，间隔自动放大以保证 `≤ max_keyframes`。
3. Chinese-CLIP 编码候选帧；相邻帧余弦 ≥ 0.95 视为重复，保留场景首帧。
4. 视频级向量 = 关键帧向量均值归一化；视频标签 = 各关键帧标签去重合并。
5. 检索逐帧打分，按媒体取最高分，并返回最佳时间点。

### 6.2 示例视频与结果

| 视频 | 场景（每段 2 秒） |
| --- | --- |
| nature.mp4 | 小鹿 → 瀑布 → 水母 → 海象 |
| city_life.mp4 | 咖啡器具 → 绿色公路 → 草莓 → 女性特写 |

| 变体 | 视频 Top-1 | 时间点命中（±1 s） | 索引 2 段视频 |
| --- | ---: | ---: | ---: |
| fp32 | 8/8 | 8/8 | 2002 ms |
| int8 | 8/8 | 8/8 | 1175 ms |

示例：`水下的橙色水母` → nature.mp4 @4.0 s；`手冲咖啡器具` → city_life.mp4 @0.0 s；
`新鲜的草莓` → city_life.mp4 @4.0 s。8 个候选帧去重后每段视频保留 4 个关键帧。

### 6.3 限制

- uniform 抽帧 + 嵌入去重适合验证与短视频；长视频需要场景切分或更高
  `max_keyframes`，否则固定 12 帧会漏掉中间内容。
- 极短场景（<1 秒）可能被抽帧间隔跳过；渐变转场可能被误判为同一场景。
- 没有音频/语音/字幕理解；视频检索只基于画面。
- ffmpeg 是外部依赖，正式产品应使用 LGPL 构建并明确许可，或改用平台原生解码。

---

## 7. SQLite 索引与规模

### 7.1 Schema

`sql/schema.sql`：

- `media_items(id, type, path, duration_s, width, height, frame_count)`；
- `media_frames(media_id, model_id, frame_index, timestamp_s, frame_path, dim, vector)`；
- `media_tags(media_id, model_id, tag, score, category)`。

`id` 为文件内容 BLAKE2b 哈希；`model_id` 区分 fp32/int8 与未来模型版本；视频的每一关键帧
单独一行，保留时间点。图片的 `frame_index=0, timestamp_s=0`。

### 7.2 实测

| 数据量 | 维度 | 查询中位数 | P95 | 数据库 |
| --- | ---: | ---: | ---: | ---: |
| 5,000 帧 / 1,000 媒体 | 512 | **25.7 ms** | 36.3 ms | 19.5 MB |

当前实现是 SQLite 读全量 + numpy 矩阵乘，复杂度 O(N)。按线性外推：

- 50,000 帧 ≈ 260 ms；
- 100,000 帧 ≈ 520 ms；
- 单次查询还要加上文本编码（int8 约 3 ms）。

对个人媒体库（几万张图、几百段视频），可以在 MVP 接受；到十万级建议使用 sqlite-vec、
usearch 或 HNSW，接口仍保持 `model_id + media + frame + timestamp`。

---

## 8. 接入方式建议

### 8.1 目标形态

```text
Tauri 主进程（Rust）
  ├── 文件扫描 / 哈希 / 任务队列（已有技术方案）
  ├── vision worker（后台低优先级）
  │     ├── image decode（image crate / 平台 HEIC 解码）
  │     ├── ort::Session（vision_model_*.onnx / text_model_*.onnx，CPU EP）
  │     ├── tokenizer（HuggingFace tokenizers Rust 或自实现 BERT 分词）
  │     ├── ffmpeg sidecar（视频抽帧，LGPL）
  │     └── 写入 SQLite：media_items / media_frames / media_tags
  └── 前端（React）：搜索框 → 文本编码 → 向量检索 → 结果 + 关键帧时间点
```

Python 验证模块与 Rust 生产模块共享：

- 同一对 split ONNX 模型；
- 同一套预处理参数（resize 224、mean/std、tokenizer 最大 52）；
- 同一套标签词表与 `model_id` 版本规则；
- 同一个 JSON 契约与 DB schema。

### 8.2 为什么不保留 Python 服务

- 桌面端单进程目标下，额外 HTTP 服务会增加端口、权限、生命周期与打包复杂度。
- ONNX Runtime 的 C/C++ 与 Python 运行时行为一致；Rust `ort` 直接加载同一模型即可。
- Python 目录保留为**算法验证与回归测试**工具，不进入安装包。

### 8.3 模型分发与版本

- 建议应用内下载或随安装包分发 int8 拆分模型（182 MB）；fp32 作为可选“高质量索引”
  下载（719 MB）。
- 模型文件按 `models/{model_id}/vision.onnx`、`text.onnx`、`tokenizer.json` 组织；
  下载校验 SHA-256，写入 `model-meta.json`。
- `model_id` 必须进入向量表和标签表（本模块已实现）；升级模型时：
  1. 新模型写入新 `model_id`；
  2. 后台重建向量/标签；
  3. 重建完成后切换查询；
  4. 旧向量延后清理。这样不会因重建导致搜索不可用。
- 标签词表也带版本（本模块 `vocab_hash()`）；词表变更时重算标签 embedding。

### 8.4 任务与性能

- 图片：单张编码约 38 ms（int8/4 线程）；建议 worker 并发 1–2，避免与视频/归档争抢 CPU。
- 视频：先探测，再抽帧、编码；抽帧与编码分别可中断/恢复；失败不影响图片索引。
- 不要盲目加大 batch：本机 batch 4/8 没有吞吐收益，反而增加 P95。
- 索引写入使用事务 + WAL（本模块示例已启用 WAL）；大量写入后定期 `ANALYZE`。
- 建议用“索引进度事件”（已处理/总数/跳过/失败）驱动 UI，而不是阻塞等待。

### 8.5 后端选择

| Provider | 结果 | 建议 |
| --- | --- | --- |
| CPUExecutionProvider | 稳定；int8 单图 37.9 ms | **默认** |
| CoreMLExecutionProvider | 可运行，但加载 8.2 s、单图 121 ms、文本 31.7 ms | 不用于该模型/该 ORT 版本 |
| AzureExecutionProvider | 未使用 | 不涉及云端 |

CoreML 在该模型上变慢，主要成本来自模型编译/分区与量化节点的回退；如果后续换模型或
ORT 版本，可重新评估，但不应作为当前默认。

### 8.6 数据契约

图片：

```json
{
  "schema_version": "1.0",
  "media_id": "07134c212c671b4ecd87e4374e9ac661",
  "type": "image",
  "media": {"path": "...", "width": 800, "height": 600},
  "tags": {"model": "chinese-clip-vit-b16-int8", "items": [{"name": "狗", "score": 0.42, "category": "动物"}]},
  "embedding": {"model": "chinese-clip-vit-b16-int8", "dim": 512, "normalized": true},
  "timings_ms": {"decode": 4.5, "encode": 36.8, "tags": 0.07, "total": 41.9}
}
```

视频额外有 `keyframes[{frame_index, timestamp_s, path, tags, score_to_video}]`，
`media` 含 `duration_s/width/height/fps/sample_interval_s/candidate_frames`。

检索结果：

```json
{"media_id":"...","type":"video","path":"...","score":0.4686,"best_frame_index":2,
 "best_timestamp_s":4.0,"frame_path":"output/keyframes/.../frame-0005.jpg"}
```

---

## 9. 风险与下一步

| 风险/事项 | 影响 | 下一步 |
| --- | --- | --- |
| zero-shot 标签噪声、分数压缩 | 自动打标签误标 | Top-3 建议 + 用户确认 + 每标签校准 |
| 19 张评测图、2 段合成视频 | 指标有天花板效应 | 用真实照片库/手机视频扩充评测集 |
| 长视频固定 12 帧 | 漏检中间场景 | 场景切分 + 动态关键帧上限；或按年份/时长调参 |
| HEIC/HEIF | 手机照片无法解码 | macOS ImageIO / Windows WIC；失败降级为缩略图 |
| 文档/截图/代码 | CLIP 标签弱 | 增加 OCR/UI 分类器，不依赖 CLIP 单独承担 |
| SQLite 全量扫描 | 十万级查询变慢 | sqlite-vec / usearch ANN，保留当前 schema |
| 视频抽帧依赖 ffmpeg | 打包与许可 | 固定 LGPL 构建；或平台原生解码 |
| int8 量化误差 | 标签/检索小幅下降 | 默认 int8；提供“高质量重建”入口 |
| 模型许可 | 分发合规 | 模型卡未声明权重许可；代码基于 Apache-2.0 的 open_clip；分发前书面确认并保留 NOTICE |
| 中文分词/文本长度 | 超长描述被截断 | 查询截断 52 token；长文本先摘要/切分 |

---

## 10. 复现命令

```bash
cd algo/vision_clip
./scripts/setup.sh

.venv/bin/python -m vision_clip doctor
.venv/bin/python -m vision_clip demo
.venv/bin/python -m vision_clip analyze samples/raw/picsum-1025.jpg
.venv/bin/python -m vision_clip analyze samples/videos/nature.mp4
.venv/bin/python -m vision_clip index samples/raw samples/videos --db output/library.sqlite
.venv/bin/python -m vision_clip search "水下橙色水母" --db output/library.sqlite
.venv/bin/python -m vision_clip bench --variants fp32 int8 --threads 4 8 --out output/benchmark.json
.venv/bin/python -m vision_clip evaluate --out output/evaluation.json
```

可选 PyTorch 一致性：

```bash
uv pip install --python .venv/bin/python -r requirements-parity.txt
.venv/bin/python scripts/verify_torch_parity.py
```

---

## 11. 产物清单

| 文件 | 说明 |
| --- | --- |
| `output/evaluation.json` | 标签 Recall、36 条图文检索、8 条视频检索 |
| `output/benchmark.json` | fp32/int8 × 4/8 线程 × batch 1/4/8、视频、索引基准 |
| `output/demo.json` | 20 张图 + 2 段视频的入库与 8 条查询结果 |
| `output/demo.sqlite` | 端到端演示索引 |
| `output/parity.json` | ONNX vs OFA-Sys PyTorch 一致性 |
| `output/tag-embeddings-*.npz` | 中文标签词表 embedding 缓存 |
| `output/keyframes/<media_id>/` | 视频关键帧图片 |

以上产物均为本地生成，不随仓库提交；模型/样例目录同样被忽略。
