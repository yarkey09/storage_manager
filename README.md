# Cubby（影格）

Cubby 是一个在本机运行的存储管理工具。它可以连接本地文件夹和百度网盘，扫描文件清单、用 MD5 查找重复文件，并用 Chinese-CLIP 分析和搜索图片与视频。

- `calculate/`：管理节点、连线和后台任务，聚合各节点的文件数据。
- `node/`：提供文件夹与百度网盘访问能力。
- `algo/`：提供图片与视频标签、向量及文本向量能力。
- `client/`：节点图、后台任务、存储清理和全局搜索 GUI。

依赖方向为 `client -> calculate -> node/algo`。

当前版本可以配置节点连线并生成传输任务草稿，尚未执行跨节点文件传输。

## 本机启动

需要 Node.js 22.16 或更高版本。以下命令都在仓库根目录（包含本 README 的目录）执行。

### 1. 安装前端依赖

首次启动前执行：

```bash
npm ci --prefix client
```

### 2. 启动后端（终端 1）

```bash
npm run start:calculate
```

Calculate 后端默认监听 `127.0.0.1:4190`，负责节点、文件清单和后台任务等 API。打开[后端健康检查](http://127.0.0.1:4190/health)，看到 JSON 中的 `"ok": true` 即表示后端已启动。保留此终端运行。

### 3. 启动前端（终端 2）

另开一个终端，进入同一仓库根目录，执行：

```bash
npm run start:client
```

保留两个终端运行，然后在浏览器打开 **[http://127.0.0.1:4192/](http://127.0.0.1:4192/)** 使用 Cubby。前端会把 `/api` 请求转发给 `4190` 上的后端；`4190` 是 API 端口，界面从前端端口进入。如果 `4192` 被占用，使用前端终端里 Vite 输出的 `Local` 地址。

## 功能与依赖

在 macOS 上，可在「新建存储节点」中选择「系统图库」，授权「影格系统图库」读取系统照片图库。首次使用需要 Xcode 命令行工具（`xcode-select --install`）。图库节点支持清单、预览及 CLIP 分析，清单存放在影格本地数据库，不修改图库，也不统计原件大小或 MD5。扫描和缩略图不会下载 iCloud 原件；预览或分析时可主动允许下载。

「[全局搜索](http://127.0.0.1:4192/#files)」支持按节点和文件类型筛选，在同一个搜索框里查文件名、路径、媒体标签和相似画面。未做媒体分析的文件仍可通过名称和路径找到。

「[设置](http://127.0.0.1:4192/#authorization)」集中管理百度网盘的目录授权，也可查看 macOS 已挂载的存储卷、关联节点，或从挂载卷新建节点。新建百度网盘节点时，直接选择已授权的连接和目录。

- 本地图片和视频缩略图需要 `ffmpeg` 在 `PATH` 中。媒体分析和自然语言搜索还需按 [视觉模块文档](algo/vision_clip/README.md) 初始化 Python 环境及模型。
- 在「设置 → 运行时环境」点击「检查环境」，可验证后端实际使用的 Python、依赖、Chinese-CLIP 权重与分词器，并试跑图像和文字编码。FFmpeg 和 FFprobe 单独显示结果。检查不会读取用户媒体或下载模型。
- 百度网盘需要配置目录级 OAuth，见 [Calculate 文档](calculate/README.md#百度目录授权配置)。

节点配置和授权凭据保存在 `calculate/.data/`，节点的文件清单、MD5 指纹、CLIP 向量与媒体标签保存在节点目录的 `.cubby/` 或本机缓存。这些本机数据与模型权重不会随仓库分发。

根目录和子目录的建档、拓扑与迁移规则见[每目录一库设计](docs/directory-database-design.md)。

## 验证

```bash
npm run check
npm test
npm run build:client
```

## 目录

```text
storage_manager/
├── algo/                  # 无状态视觉算法能力
├── calculate/             # SQLite 状态与业务编排
├── client/                # React + Vite GUI
├── node/                  # 无状态存储访问能力
├── .gitignore
├── package.json
└── README.md
```

各模块细节见对应目录中的 `README.md`。
