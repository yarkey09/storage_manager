# Cubby（影格）

Cubby 是一个在本机运行的存储管理工具。它可以连接本地文件夹和百度网盘，扫描文件清单、用 MD5 查找重复文件，并用 Chinese-CLIP 分析和搜索图片与视频。

- `calculate/`：管理节点、连线、同步任务草稿和媒体分析进度，聚合各节点的文件数据。
- `node/`：提供文件夹与百度网盘访问能力。
- `algo/`：提供图片与视频标签、向量及文本向量能力。
- `client/`：节点图、同步任务、重复文件和全局文件 GUI。

依赖方向为 `client -> calculate -> node/algo`。

当前版本可以配置节点连线并生成同步任务草稿，尚未执行跨节点文件传输。

## 启动

需要 Node.js 22.13 或更高版本。克隆后，在仓库根目录安装前端依赖：

```bash
npm ci --prefix client
```

```bash
# 终端 1
npm run start:calculate

# 终端 2
npm run start:client
```

- GUI：`http://127.0.0.1:4192/`
- Calculate API：`http://127.0.0.1:4190/`

「[全局文件](http://127.0.0.1:4192/#files)」聚合各节点的文件清单，支持按节点和类型筛选。输入自然语言可搜索已完成分析的图片和视频。

- 本地图片和视频缩略图需要 `ffmpeg` 在 `PATH` 中。媒体分析和自然语言搜索还需按 [视觉模块文档](algo/vision_clip/README.md) 初始化 Python 环境及模型。
- 百度网盘需要配置目录级 OAuth，见 [Calculate 文档](calculate/README.md#百度目录授权配置)。

节点配置和授权凭据保存在 `calculate/.data/`，节点的文件清单、MD5 指纹、CLIP 向量与媒体标签保存在节点目录的 `.cubby/` 或本机缓存。这些本机数据与模型权重不会随仓库分发。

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
