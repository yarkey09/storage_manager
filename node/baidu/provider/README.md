# 百度网盘目录级授权 Provider

独立、零第三方依赖的 Node ESM 模块，覆盖百度网盘目录级 OAuth、令牌轮换、
授权路径沙箱、配额、目录、分片上传、远端校验与下载恢复。

> 这是验证模块，不是生产架构。正式版按技术方案用 Rust `cubby-baidu` 重写，令牌进系统钥匙串。
> Provider 默认使用内存配置，也由 `node/debug/server.mjs` 以无状态方式使用。独立 CLI 的默认配置
> 保存在 `node/baidu/provider/.data/`（目录 0700、文件 0600）。
>
> **刻意不提供远端删除。** 遵循“远端只增不删”，删除操作永远不会进入本模块。

## 运行

```bash
cd node/baidu/provider

# 测试全部使用本地 mock，不访问百度网络
npm test

# 配置与授权（配置写入模块自己的 .data）
node bin/lab.js configure --app-key <AppKey> --secret-key <SecretKey> \
  --redirect-uri <回调地址> --root <authorized_paths 中的目录>
node bin/lab.js auth-url
node bin/lab.js complete-auth --code <授权码> --state <state>
node bin/lab.js status

# 读取能力
node bin/lab.js quota
node bin/lab.js ls [--dir <已授权目录>] [--limit 100]
node bin/lab.js mkdir --name <文件夹> [--dir <父目录>]

# 写入能力（会真实修改已授权目录）
node bin/lab.js upload ./photo.jpg [--dir <远端目录>] [--name <远端文件名>]
node bin/lab.js verify --fs-id <id> [--size <bytes>] [--md5 <md5>]
node bin/lab.js download --fs-id <id> --out ./restore.jpg

# 只读联调 Node demo 配置（不创建远端目录、不刷新令牌）
node bin/lab.js live --config ../../.data/baidu.json --read-only --json
```

`--config` 默认按只读打开；只有模块默认配置目录可写。`live` 固定只读，适合真实账号验收。

## 目录

```text
node/baidu/provider/
├── package.json
├── index.js                    # 模块出口
├── bin/lab.js                  # 配置/授权/读取/上传/校验/下载/live CLI
├── src/
│   ├── provider.js             # BaiduProvider：cold-backup 主流程
│   ├── http.js                 # 限速、退避重试、错误映射
│   ├── errors.js               # 稳定错误码（对照技术方案 8.1.2）
│   ├── config-store.js         # 独立配置存储（0700/0600、只读模式）
│   └── paths.js                # authorized_paths 路径沙盒
└── test/
    ├── provider.test.js        # 配置/授权/目录/上传/秒传/校验/下载
    ├── errors.test.js          # 重试、错误映射、refresh、网络失败
    ├── mock-baidu.js           # 本地假百度服务（127.0.0.1）
    └── helpers.js
```

## API

```js
import { BaiduProvider, ConfigStore } from './index.js';

const provider = new BaiduProvider({
  store: new ConfigStore(),           // CLI/实验显式选择文件存储
  minIntervalMs: 120,                 // 全局请求间隔
  chunkSize: 4 * 1024 * 1024,         // superfile2 分片
});

await provider.configure({
  appKey,
  secretKey,
  redirectUri: 'https://state.example.com/api/baidu/oauth/callback',
  rootPath: '/照片库',
});
const { url, state } = await provider.beginAuth();
await provider.completeAuth(code, state);
await provider.quota();
await provider.list('/照片库', { start: 0, limit: 200 });
await provider.mkdir(null, '冷备');
await provider.upload('./photo.jpg', { remoteDir: null, verify: true });
await provider.verify({ fsId, size, md5 });
await provider.download(fsId, './restore.jpg');
```

| 成员 | 对应技术方案 |
| --- | --- |
| `id()` / `state()` / `status()` | provider 状态；不返回密钥或令牌 |
| `configure` / `beginAuth` / `completeAuth` / `disconnect` | 授权 |
| `quota()` | `provider_quota`（uinfo + quota） |
| `list()` / `mkdir()` / `stat()` | `provider_list_remote` |
| `upload()` | `precreate → locateupload → superfile2 → create → verify` |
| `verify()` | `filemetas` 比对 size + MD5，或按路径存在性检查 |
| `download()` | 恢复流程；先写临时文件校验，通过后原子改名 |

## Mock 全链路测试

- 配置 → 回调授权 URL → state 校验 → code 换令牌 → 令牌持久化（0600/0700）；
- 持久化 `authorized_paths`，配额、用户信息、mkdir、路径越界拒绝；
- 2 MB + 12 KB 文件按 1 MiB 分 3 片：`precreate` → 3×`superfile2` → `create` → `filemetas` 校验；
- 秒传：`block_list` 为空时跳过 locateupload / superfile2；
- 远端 MD5 / size 不一致 → `BAIDU_VERIFY_FAILED`；
- 上传后 `stat`、按 fs_id 校验、按路径校验、下载并比对 MD5；
- 下载副本不一致时删除临时文件，不留下坏目标；
- 503 / 429 指数退避重试；110 / `invalid_grant` 不重试；
- 过期令牌自动 refresh；只读配置拒绝刷新与写入；
- 网络异常重试后返回 `BAIDU_NETWORK`；
- `status` 序列化后不包含 SecretKey、access_token、refresh_token。

旧 OAuth 的真实只读验证结果不能证明目录级授权可用。新协议必须在开放平台配置
相同的 `redirect_uri`，完成一次真实授权后再验证；未经用户确认不执行远端写入。

## 安全边界

- 路径边界来自 Token 返回的 `authorized_paths`；单个节点必须显式选择其中一个
  目录。`..`、绝对越界路径、空字符、反斜杠均被拒绝。
- SecretKey / access_token / refresh_token 不进入 `status()`、CLI 输出或错误消息；
  错误详情只保留 HTTP 状态、errno 与百度错误文本。
- `--config` 外部配置默认只读，不会回写共享 `.runtime`；令牌刷新仅在模块可写配置时发生。
- 默认内存存储；独立 CLI 显式使用的配置文件为 0600、目录为 0700；不写日志。
- 只使用官方开放平台 API；不做网页模拟、不绕过限流；模块没有删除能力。

## 当前限制

- 使用回调地址与 state 校验；code 仅消费一次，且必须在 10 分钟内完成。
- refresh token 单次有效；共享连接通过刷新锁串行轮换并立即覆盖旧值。
- Provider 接受调用方提供的回调地址；正式服务在 Calculate 层强制公共 HTTPS，
  不接受 localhost 或回环地址。
- 生产配置由 Calculate SQLite 注入；独立 CLI 的文件配置不是系统钥匙串。
- 上传为单进程单任务；没有跨进程断点续传、并发池与持久化任务队列（由正式 pipeline 负责）。
- 限流仅做最小请求间隔 + 指数退避；没有全局 QPS 配额与上传并发 2 的调度器。
- 下载用于恢复流程；不做批量恢复与断点续传。
- 真实上传/下载尚未对生产账号执行，仅 mock 全链路 + 真实只读 API 验证。
