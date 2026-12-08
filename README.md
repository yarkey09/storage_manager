# Cubby（影格）

Cubby 是一个在本机运行的存储管理工具。它可以连接本地文件夹和百度网盘，扫描文件清单、用 MD5 查找重复文件，并用 Chinese-CLIP 分析和搜索图片与视频。

- `calculate/`：管理节点、连线和后台任务，聚合各节点的文件数据。
- `node/`：提供文件夹与百度网盘访问能力。
- `algo/`：提供图片与视频标签、向量及文本向量能力。
- `client/`：节点图、后台任务、存储清理和全局搜索 GUI。

依赖方向为 `client -> calculate -> node/algo`。

当前版本可以配置节点连线并生成传输任务草稿，尚未执行跨节点文件传输。

## 本机启动

启动界面前需要 **Node.js 22.16 或更高版本和 npm**。如果终端找不到 `node` 或 `npm`，请先到 [Node.js 官网](https://nodejs.org/zh-cn/download) 安装 LTS 版本，重新打开终端，用 `node -v` 和 `npm -v` 确认。以下命令都在仓库根目录（包含本 README 的目录）执行。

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

- 首次打开「设置 → 运行时环境」，点击「检查环境」。页面会根据后端实际能找到的工具给出安装步骤；检查不会读取用户媒体或下载模型。只浏览本地目录可以跳过这些选装依赖。
- 智能分类和自然语言搜索需要 Python、Python 依赖和 Chinese-CLIP 模型。按页面提示点击「安装算法环境」在线初始化，完成后会自动验证图像和中文文本编码。命令行方式见[视觉模块文档](algo/vision_clip/README.md)。
- 本地图片和视频缩略图需要 FFmpeg，视频分析还需要 FFprobe。在 macOS 的终端运行 `brew install ffmpeg` 可同时安装两者。若在终端能运行工具，但页面仍查不到，从该终端重启后端后再检查。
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
