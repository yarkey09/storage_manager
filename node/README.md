# IO Node

`node/` 是无状态的存储访问能力模块。它用统一 `IoNode` 契约封装文件夹和
百度网盘；节点定义、配置、授权和文件清单由 `calculate/` 持有并注入。

节点类型只表示访问方式。内置类型只有：

- `folder`：通过本地文件系统访问目录；内置磁盘、移动硬盘和网络挂载目录均使用此类型。
- `baidu`：通过百度网盘目录级授权访问用户明确选择的目录及其子目录。

Inbox、归档库等是节点用途，通过名称和 `source/sink/both` 角色表达，不是节点类型。

## 目录

```text
node/
├── core/                    # 节点契约、错误模型、类型注册表
├── folder/                  # 本地文件系统目录
├── baidu/
│   ├── index.js             # IoNode 适配器
│   └── provider/            # OAuth、路径沙箱、上传与下载实现
├── debug/
│   ├── server.mjs           # 独立本地调试服务
│   ├── index.html
│   ├── io-node-debug.css
│   └── io-node-debug.js
├── tests/
├── index.js
└── package.json
```

## 运行 Demo

在仓库根目录：

```bash
npm run demo:node
```

或直接进入模块：

```bash
cd node
npm start
```

访问：

```text
http://127.0.0.1:4173/io-node-debug/
```

页面支持：

- 点击节点查看 ID、类型、角色、状态、根目录与能力矩阵。
- 浏览本地文件夹沙箱和百度已授权目录。
- Provider 支持 AppKey、SecretKey、回调地址、state 校验与目录级授权。
- 正式授权连接由 Calculate 管理；独立 Demo 只用于节点能力调试。

Demo 的配置只保存在进程内，样例文件位于系统临时目录，进程重启后丢弃。
生产授权由 Calculate SQLite 持有，不会由 Node API 回显。

## 测试

```bash
cd node
npm test
npm run check
```

## 策略

- 默认仅追加。
- 相同文件跳过。
- 不覆盖现有目标。
- 不提供远端删除能力。
- 指纹计算只返回结果，不保存文件索引。
- 本地路径使用词法与 canonical 双重边界检查，拒绝 `..` 和符号链接逃逸。
