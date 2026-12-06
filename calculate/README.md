# Calculate

`calculate/` 是 Cubby 的有状态编排服务。`node/` 和 `algo/` 只提供能力，
Calculate 持有控制面状态，并调用这些能力更新各节点自己的数据库。

## 职责

- 持久化节点图、节点私有配置和修订号。
- 调用 Node 能力盘点文件并更新节点自身的文件数据库。
- 保存、调度和跟踪节点间同步任务。
- 按内容指纹发现跨节点重复文件。
- 将 Algo 返回的图片/视频标签和向量写入对应节点数据库，并提供聚合搜索。

节点图、私有配置、百度授权和同步任务默认保存在
`calculate/.data/calculate.sqlite`。可通过 `CALCULATE_DATABASE` 指定其他路径。

文件清单、MD5/SHA-256、CLIP embedding 和标签由每个节点自行持有：

- 文件夹或移动硬盘节点：默认使用 `<节点根目录>/.cubby/node.sqlite`；若目录可读但不能写入索引，则使用 Cubby 本机索引缓存，仍可扫描并分析源文件。
- 百度节点：`<授权根目录>/.cubby/node.sqlite`

本地节点直接打开数据库。远端节点先下载到控制面的缓存目录，更新完成并关闭
SQLite 后再覆盖回传。扫描会忽略 `.cubby`；重新挂载节点时会读取数据库内保存的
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
- `GET|PATCH|DELETE /api/graph/nodes/:id`
- `POST /api/graph/edges`：在同一个事务中创建连线和一条同步任务草稿，返回 `edge`、`task` 和 `revision`。草稿不会自动执行。已有连线升级后补齐任务；若有多个历史任务，连线保留最新的一条，其余仍可在任务列表查看。
- `GET|PATCH|DELETE /api/graph/edges/:id`：删线时把任务从连线解绑，未完成的任务标记为已取消；删除节点时移除引用该节点的任务记录。
- `GET|PUT /api/nodes/:id/config`
- `POST /api/nodes`（验证访问后原子创建节点）
- `GET|POST /api/baidu/connections`
- `GET|DELETE /api/baidu/connections/:id`
- `POST /api/baidu/connections/:id/begin-auth`
- `GET /api/baidu/oauth/callback`
- `POST /api/system/select-folder`（打开 macOS 访达选择器）
- `GET /api/nodes/:id/status`
- `GET /api/nodes/:id/content`
- `GET|PUT /api/nodes/:id/database`
- `GET|POST /api/nodes/:id/media-analysis`（分别查询进度；启动时传 `mediaType: "image" | "video"`，`retry: true` 仅重试该类型失败项）
- `POST /api/nodes/:id/publish-index`（重试回传百度网盘索引）
- `POST /api/nodes/:id/scan`
- `GET /api/files`
- `GET /api/catalog`（现有节点索引的合并清单、分页、筛选和节点覆盖情况）
- `POST /api/catalog/search`（中文查询转为 CLIP 文本向量，按同模型的图片/视频向量排序）
- `GET /api/catalog/files/:fileId/thumbnail`（列表用缩略图）
- `GET /api/duplicates`
- `POST /api/duplicates/refresh`
- `GET|POST /api/sync-tasks`
- `PATCH /api/sync-tasks/:id`
- `POST /api/media/index`
- `POST /api/media/search`
- `GET|HEAD /api/media/files/:fileId/content`（只读媒体预览，支持 Range）

`GET /api/nodes/:id/config` 只返回连接 ID 与节点目录，不返回凭据和令牌。
`POST /api/graph/nodes` 不允许绕过访问验证直接创建节点。
新节点的名称和 ID 由服务端生成。文件夹节点使用目录名和规范绝对路径的哈希，
已有节点数据库时沿用其中的身份；百度节点使用目录名及授权连接与目录路径派生的 ID。
创建后可通过 `PATCH /api/graph/nodes/:id` 修改名称和 ID；连线、任务和索引会沿用。
节点数据库包含文件清单、MD5/SHA-256 指纹、CLIP embedding 模型与向量统计、
分类标签；`POST /api/media/index` 只接受 CLIP 模型结果，也可直接传入
`vision_clip analyze --with-vector` 的 `analysis` 输出。

「创建文件索引」只扫描目录并写入 SQLite。百度网盘目录逐页读取，直接使用列表返回的 MD5，不拉取媒体原件。
全局文件读取已有节点索引；百度节点有本机缓存时直接使用，没有缓存时尝试加载远端 SQLite 快照。浏览和搜索不会自动启动扫描或媒体分析。
「分析图片」和「分析视频」分别手动启动。百度网盘图片优先取服务端返回的 850×580 档预览，必要时尝试更小的档位；预览失效会刷新目录链接，取不到时记录失败，不下载图片原件。视频仍逐个下载并抽帧。
成功的结果随处理写入本机 SQLite；单文件失败可以重试，服务中断后可继续补齐。
文件索引完成或媒体分析结束后，Cubby 将 SQLite 快照回传授权目录下的 `.cubby/node.sqlite`；
回传失败时保留本机结果，界面提供单独的回传操作。

## 百度目录授权配置

目录授权通过公共 HTTPS 地址回调 State API。State API 进程需要配置：

```bash
BAIDU_OAUTH_REDIRECT_URI=https://state.example.com/api/baidu/oauth/callback
```

AppKey 和 SecretKey 由用户在新建授权连接时成对填写，服务端将它们保存在该连接
的私有配置中，重新授权时继续使用该连接的凭据。也可通过 `BAIDU_APP_KEY` 和
`BAIDU_SECRET_KEY` 配置可选的默认凭据，两项均未填写时才会使用它们。

`BAIDU_OAUTH_REDIRECT_URI` 必须是公共 HTTPS 地址，路径固定为
`/api/baidu/oauth/callback`，并与百度开放平台后台完全一致。本地 `127.0.0.1`
开发服务不会被当作默认回调；未配置有效回调时，服务会拒绝发起百度授权。

本机试用可在仓库根目录启动 ngrok。仓库内的策略只允许百度回调请求：

```bash
ngrok http http://127.0.0.1:4190 \
  --traffic-policy-file calculate/ngrok-baidu-callback.yml --inspect=false
```

将 ngrok 输出的 HTTPS 地址拼上 `/api/baidu/oauth/callback`，原样填写到百度开放
平台和 `BAIDU_OAUTH_REDIRECT_URI`，再重启 Calculate。授权期间保持隧道运行。

## 启动与验证

```bash
cd calculate
npm run check
npm test
npm start
```

服务地址为 `http://127.0.0.1:4190/`，健康检查为 `/health`。
