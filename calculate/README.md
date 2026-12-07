# Calculate

目录库、拓扑和迁移规则见[每目录一库设计](../docs/directory-database-design.md)。

`calculate/` 是 Cubby 的有状态编排服务。`node/` 和 `algo/` 只提供能力，
Calculate 持有控制面状态，并调用这些能力更新各节点自己的数据库。

## 职责

- 持久化节点图、节点私有配置和修订号。
- 调用 Node 能力盘点文件并更新节点自身的文件数据库。
- 跟踪文件扫描、查重、媒体分析、网盘数据库读写及节点间传输草稿。
- 按内容指纹发现跨节点重复文件。
- 将 Algo 返回的图片/视频标签和向量写入对应节点数据库，并提供聚合搜索。

节点图、私有配置、百度授权和后台任务默认保存在
`calculate/.data/calculate.sqlite`。可通过 `CALCULATE_DATABASE` 指定其他路径。

文件清单、MD5/SHA-256、CLIP embedding 和标签由每个节点自行持有：

- 文件夹或移动硬盘节点：默认使用 `<节点根目录>/.cubby/node.sqlite`；若目录可读但不能写入索引，则使用 Cubby 本机索引缓存，仍可扫描并分析源文件。
- 百度节点：`<授权根目录>/.cubby/node.sqlite`

本地节点通常直接打开原目录中的数据库。使用本机缓存的本地节点和百度网盘节点都先更新缓存 SQLite，
数据全部就绪后再把数据库写回节点目录。原目录无法写入时，保留缓存并可重试。扫描会忽略 `.cubby`；重新挂载节点时会读取数据库内保存的
节点 ID，并复用未变化文件的计算结果。旧中央库中的索引会在节点数据库首次可写时
完整迁移，远端上传成功前不会删除中央旧数据。

## 模块边界

```text
calculate -> node (list/stat/fingerprint/import/export/auth)
calculate -> algo (media analysis/query embeddings)
```

Node 不保存节点定义或授权；Algo 不保存媒体索引。Calculate 管理索引格式和更新
流程，但索引数据存放在节点自身，中央数据库只保留控制面状态。

百度授权保存在独立的 `baidu_connections` 表中，一个连接持有一组轮换令牌与
`authorized_paths`。百度节点配置只保存 `connectionId + rootPath`，同一连接可
创建多个目录节点。旧节点内嵌令牌会在启动时迁移为独立连接。

## API

- `GET|PUT|DELETE /api/graph`
- `GET /api/graph/topology`
- `GET /api/graph/directories`：读取各存储节点已发现的目录层级与读取状态，不触发扫描。
- `GET|PATCH|DELETE /api/graph/nodes/:id`
- `POST /api/graph/edges`：在同一个事务中创建连线和一条传输任务草稿，返回 `edge`、`task` 和 `revision`。草稿不会自动执行。已有连线升级后补齐任务；若有多个历史任务，连线保留最新的一条，其余仍可在任务列表查看。
- `GET /api/background-tasks`：返回进行中的后台操作、最近 300 条已结束的操作和节点间传输任务。后台操作记录服务进程 ID 与 Node.js 线程 ID（`0` 为主线程）；CLIP 分析额外记录最近使用的 Python 进程与系统线程 ID。服务重启时把上次未完成的后台操作标记为中断。
- `GET|PATCH|DELETE /api/graph/edges/:id`：删线时把任务从连线解绑，未完成的任务标记为已取消；删除节点时移除引用该节点的任务记录。
- `GET|PUT /api/nodes/:id/config`
- `GET /api/nodes/:id/content?start=0&limit=80`：只读一页，返回 `nextStart`，为 `null` 时表示末页。对 `start=0` 使用 `POST` 会先返回首屏，并在后台复用首批数据完成清单与拓扑更新；随后由全局调度补齐缺失项。首屏返回 `cached: true` 时，后续页带 `cached=1` 继续读取同一份本机清单。
- `POST /api/nodes/:id/content-index`：传入本页文件 `paths`，返回本页的指纹和分析结果以及所属清单的汇总。
- `POST /api/nodes`（验证访问后原子创建节点）
- `POST /api/nodes/:id/directories`：后台发现或重新读取子目录；不计算指纹、不分析媒体、不回传数据库。
- `GET|POST /api/baidu/connections`
- `GET|DELETE /api/baidu/connections/:id`
- `POST /api/baidu/connections/:id/begin-auth`
- `GET /api/baidu/oauth/callback`
- `POST /api/system/select-folder`（打开 macOS 访达选择器）
- `GET /api/system/volumes`（列出 macOS 已挂载的存储卷及其关联节点）
- `GET /api/nodes/:id/status`
- `GET /api/nodes/:id/content`
- `GET|PUT /api/nodes/:id/database`
- `GET|POST /api/nodes/:id/media-analysis`（分别查询进度；启动时传 `mediaType: "image" | "video"`，`retry: true` 仅重试该类型失败项）
- `POST /api/nodes/:id/publish-index`（回传或重试写回节点数据库）
- `POST /api/nodes/:id/scan`
- `GET /api/files`
- `GET /api/catalog`（现有节点索引的合并清单、分页、筛选和节点覆盖情况）
- `POST /api/catalog/search`（中文查询转为 CLIP 文本向量，按同模型的图片/视频向量排序）
- `GET /api/catalog/files/:fileId/thumbnail`（列表用缩略图）
- `GET /api/duplicates/nodes`：读取可用于查重的存储节点，不启动检查。
- `POST /api/duplicates/pages/refresh`：手动检查并返回第一页；指定 `?nodeId=…` 时只比对该节点的文件。
- `GET /api/duplicates/pages?nodeId=…`：读取该范围缓存的结果第一页。使用 `snapshot=…&offset=…` 翻阅结果页，`mediaType=image|video|other` 筛选重复组，`group=…` 翻阅组内副本。读取缓存不会启动检查。
- `POST /api/duplicates/keep-base`：确认后清理一组本地重复文件。提交 `confirmed: true`、`snapshotId`、`groupId`、`baseId`、`copyCount` 和当前结果页的 `offset`。后端按整组校验并删除副本，返回保留下来的结果页与已删除、未删除数量。
- `GET /api/cleanup?category=quality|screenshots|large`：分页读取缓存，按分类、节点和超大文件的大小门槛区分。无缓存时 `checkedAt` 为 `null`。
- `POST /api/cleanup/check?category=duplicates|quality|screenshots|large`：手动启动后台检查，立即返回任务（HTTP 202）；同范围已有检查时返回该任务。`GET` 查询同一分类、节点和大小门槛的最近任务。离开页面不影响任务和结果保存。
- `POST /api/cleanup?category=quality|screenshots|large`：从现有清单生成并保存一份检查结果。空结果也会保存；切换分类或筛选、翻页及重启后均可直接读取。
- `POST /api/cleanup/reveal-file`：凭 `nodeId` 和 `fileId` 在本机 Finder 中定位本地文件，只接受存储节点清单中的文件。

本地文件中，只有文件名以 `._` 开头且文件头确认为 AppleDouble 的条目才会从查重和清理候选中排除。读取旧查重缓存时，只校验其中可能属于 AppleDouble 的条目，不重新扫描目录或计算指纹，不修改原文件。
- `GET|POST /api/sync-tasks`
- `PATCH /api/sync-tasks/:id`
- `POST /api/media/index`
- `POST /api/media/search`
- `GET|HEAD /api/media/files/:fileId/content`（只读媒体预览，支持 Range；`?quality=original` 读取原图，实际画质由 `X-Cubby-Media-Quality` 标明）
- `POST /api/media/files/:fileId/content`（系统图库：明确传入 `downloadPhotosOriginal: true` 后允许从 iCloud 读取；另传 `original: true` 准备原图）

`GET /api/nodes/:id/config` 只返回连接 ID 与节点目录，不返回凭据和令牌。
`POST /api/graph/nodes` 不允许绕过访问验证直接创建节点。
新节点的名称和 ID 由服务端生成。文件夹节点使用目录名和规范绝对路径的哈希，
已有节点数据库时沿用其中的身份；百度节点使用目录名及授权连接与目录路径派生的 ID。
新建节点后会在后台逐层读取子目录。拓扑用目录层级线显示这些子节点，
它们共享原存储节点的访问范围。目录发现会在后台建立各目录的清单，并报告已完成和已发现的目录数。
创建后可通过 `PATCH /api/graph/nodes/:id` 修改名称和 ID；连线、任务和索引会沿用。
节点数据库包含文件清单、MD5/SHA-256 指纹、CLIP embedding 模型与向量统计、
分类标签；`POST /api/media/index` 只接受 CLIP 模型结果，也可直接传入
`vision_clip analyze --with-vector` 的 `analysis` 输出。

「智能分类」使用与 CLIP 相同的内置词表，未关联文件的类别也会以 0 显示。选中类别可跨节点浏览关联文件。新建、改名和删除只作用于分类的管理结果，不改变 CLIP 的候选词。

服务运行时，每个目录独立按顺序执行：获取文件清单 → 获取或计算 MD5 → 图片 CLIP 与标签 → 视频 CLIP 与标签。文件清单、MD5、CLIP 与标签各最多同时 3 个，三类独立补位。本地与百度网盘共享清单名额，百度网盘一次只处理一个目录；图片与视频共享分析名额。父目录清单保存后，已发现的子目录也可单独调度。失败任务至少间隔 60 秒再重试，其间其他目录可继续处理，已保存的结果会复用。手动启动的同类任务也使用对应名额，满额时等待。

手动和自动媒体分析仅处理原文件大小不超过 300 MB（314,572,800 字节）的图片和视频。超过上限的文件仍纳入清单和 MD5，且不计入媒体分析进度。
百度网盘使用列表或文件元数据中的 MD5，不为计算 MD5 下载原件；本地磁盘计算缺失的指纹。系统图库只使用本机已有原件计算 MD5，自动任务不会从 iCloud 下载原件。
全局搜索合并文件名与路径、媒体标签、CLIP 向量的排名；精确文件名优先，CLIP 不可用时仍可按名称、路径和标签检索。百度节点有本机缓存时直接使用，没有缓存时尝试加载远端 SQLite 快照。
每条媒体分析任务只处理对应节点或子目录的直属图片或视频。百度网盘图片优先取服务端返回的 850×580 档预览，取不到时记录失败，不下载图片原件。视频仍逐个下载并抽帧。
成功的结果随处理写入本机 SQLite；单文件失败可以重试，服务中断后可继续补齐。
只有包含 CLIP 与标签分析结果的节点数据库才回传。回传前，目录的直属文件清单和 MD5 必须齐全，符合大小限制的直属图片与视频必须完成分析。分析成功但没有匹配标签的文件也算完成。只有清单和 MD5 的数据库、以及尚未分析完的数据库保存在本机。自动盘点先扫完目录，再回传符合条件且有变化的数据库；手动回传遵守相同条件。
首次读取该目录时，如果网盘已有这份快照，Cubby 会还原文件清单、MD5、CLIP 向量和媒体标签，即使是在新设备或使用新的授权连接。
读取快照不需要下载媒体原件或安装 CLIP。以后手动启动分析时，会跳过已有结果的文件；重新扫描发现文件变更后，只清除对应文件的旧结果。
如果大小一致，但百度返回的 MD5 与本机副本不一致，Cubby 会下载这份数据库并比对实际内容。
回传失败时保留本机结果，界面会显示失败步骤和可用的错误码，并可单独重试回传。

## 百度目录授权配置

目录授权需要通过公共 HTTPS 地址回调 State API。推荐在授权页直接点击
「自动建立安全通道」：Cubby 会在本机启动 ngrok 隧道，把得到的 HTTPS 地址自动作为
回调地址，无需手动设置环境变量或重启服务。

随后到 [百度网盘开放平台](https://pan.baidu.com/union/console/applist) 创建应用，
在「应用详情 → 安全设置」里把回调地址（`https://…/api/baidu/oauth/callback`）填入
「授权回调地址」，复制 AppKey 与 SecretKey 回到授权页填写即可。授权期间请保持隧道运行。

AppKey 和 SecretKey 由用户在新建授权连接时成对填写，服务端将它们保存在该连接
的私有配置中，重新授权时继续使用该连接的凭据。也可通过 `BAIDU_APP_KEY` 和
`BAIDU_SECRET_KEY` 配置可选的默认凭据，两项均未填写时才会使用它们。
可用 `BAIDU_APP_NAME` 设置默认应用在百度开放平台的名称。自有应用在新建授权时填写名称，
已有连接可在授权页补填应用名称，无需重新授权。

服务端部署（不通过授权页自动隧道）时，可显式配置环境变量作为回调地址：

```bash
BAIDU_OAUTH_REDIRECT_URI=https://state.example.com/api/baidu/oauth/callback
```

`BAIDU_OAUTH_REDIRECT_URI` 必须是公共 HTTPS 地址，路径固定为
`/api/baidu/oauth/callback`，并与百度开放平台后台完全一致。本地 `127.0.0.1`
开发服务不会被当作默认回调；未配置有效回调时，服务会拒绝发起百度授权。

也可手动在仓库根目录启动 ngrok（等价于授权页的「自动建立安全通道」）。
仓库内的策略只允许百度回调请求：

```bash
ngrok http http://127.0.0.1:4190 \
  --traffic-policy-file calculate/ngrok-baidu-callback.yml --inspect=false
```

手动方式需要把 ngrok 输出的 HTTPS 地址拼上 `/api/baidu/oauth/callback`，原样填写到
百度开放平台和 `BAIDU_OAUTH_REDIRECT_URI`，再重启 Calculate。

## 启动与验证

```bash
cd calculate
npm run check
npm test
npm start
```

服务地址为 `http://127.0.0.1:4190/`，健康检查为 `/health`。
