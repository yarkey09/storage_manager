#!/usr/bin/env node
import { resolve } from 'node:path';
import {
  BaiduError,
  BaiduProvider,
  ConfigStore,
  DEFAULT_CONFIG_FILE,
} from '../index.js';

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const [key, inline] = token.slice(2).split('=');
    if (inline !== undefined) {
      flags[key] = inline;
    } else if (argv[index + 1] && !argv[index + 1].startsWith('--')) {
      flags[key] = argv[++index];
    } else {
      flags[key] = true;
    }
  }
  return { command: positional.shift() || 'help', args: positional, flags };
}

function print(value, flags) {
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    return;
  }
  if (typeof value === 'string') {
    console.log(value);
    return;
  }
  console.log(JSON.stringify(value, null, 2));
}

function makeProvider(flags, overrides = {}) {
  const external = flags.config ? resolve(String(flags.config)) : null;
  const readOnly = Boolean(flags['read-only'] || (external && !flags['allow-write']));
  const store = new ConfigStore({ file: external || DEFAULT_CONFIG_FILE, readOnly });
  return new BaiduProvider({
    store,
    autoCreateRoot: !readOnly,
    ...overrides,
  });
}

async function commandStatus(flags) {
  const provider = makeProvider(flags);
  print(await provider.status(), flags);
}

async function commandConfigure(flags) {
  const provider = makeProvider(flags);
  const status = await provider.configure({
    appKey: flags['app-key'] || process.env.BAIDU_APP_KEY,
    secretKey: flags['secret-key'] || process.env.BAIDU_APP_SECRET,
    redirectUri: flags['redirect-uri'] || process.env.BAIDU_REDIRECT_URI,
    rootPath: flags.root || process.env.BAIDU_ROOT_PATH,
  });
  print(status, flags);
}

async function commandAuthUrl(flags) {
  const provider = makeProvider(flags);
  print(await provider.beginAuth(), flags);
}

async function commandCompleteAuth(flags) {
  const provider = makeProvider(flags);
  print(await provider.completeAuth(
    flags.code || process.env.BAIDU_AUTH_CODE,
    flags.state || process.env.BAIDU_AUTH_STATE,
  ), flags);
}

async function commandDisconnect(flags) {
  const provider = makeProvider(flags);
  print(await provider.disconnect(), flags);
}

async function commandQuota(flags) {
  const provider = makeProvider(flags);
  print(await provider.quota(), flags);
}

async function commandList(flags) {
  const provider = makeProvider(flags);
  print(
    await provider.list(flags.dir || null, {
      start: Number(flags.start || 0),
      limit: Number(flags.limit || 200),
    }),
    flags,
  );
}

async function commandMkdir(flags) {
  if (!flags.name) throw new BaiduError('BAIDU_INVALID_NAME', '用法：lab.js mkdir --name <名称> [--dir <父目录>]');
  const provider = makeProvider(flags);
  print(await provider.mkdir(flags.dir || null, flags.name), flags);
}

async function commandUpload(flags, args) {
  const file = args[0];
  if (!file) throw new BaiduError('BAIDU_INVALID_LOCAL_FILE', '用法：lab.js upload <本地文件> [--dir <远端目录>]');
  const provider = makeProvider(flags);
  const result = await provider.upload(file, {
    remoteDir: flags.dir || null,
    fileName: flags.name || null,
    verify: !flags['no-verify'],
    onProgress: (event) => {
      if (!process.stderr.isTTY) return;
      const percent = event.totalBytes
        ? Math.round((event.uploadedBytes || 0) / event.totalBytes * 100)
        : 0;
      process.stderr.write(`\r${event.phase} ${percent}%`);
      if (event.phase === 'verifying') process.stderr.write('\n');
    },
  });
  print(result, flags);
}

async function commandVerify(flags) {
  const provider = makeProvider(flags);
  const input = flags.path
    ? flags.path
    : {
        fsId: flags['fs-id'],
        size: flags.size !== undefined ? Number(flags.size) : undefined,
        md5: flags.md5,
      };
  if (!flags.path && !flags['fs-id']) {
    throw new BaiduError('BAIDU_INVALID_PATH', '用法：lab.js verify --fs-id <id> 或 --path <远端路径>');
  }
  print(await provider.verify(input), flags);
}

async function commandDownload(flags) {
  if (!flags['fs-id'] || !flags.out) {
    throw new BaiduError('BAIDU_DOWNLOAD_FAILED', '用法：lab.js download --fs-id <id> --out <本地路径>');
  }
  const provider = makeProvider(flags);
  print(await provider.download(flags['fs-id'], flags.out), flags);
}

/**
 * 只读联调：status + quota + 列出应用根目录前 5 项。
 * 不会自动创建远端目录，也不会刷新/回写外部配置。
 */
async function commandLive(flags) {
  const provider = makeProvider({ ...flags, 'read-only': true }, { autoCreateRoot: false });
  const status = await provider.status();
  const result = { status };
  if (!status.configured) {
    print(result, flags);
    return;
  }
  const [meta, listing] = await Promise.all([
    provider.quota(),
    provider.list(null, { limit: 5 }),
  ]);
  const quota = meta.quota || {};
  result.quota = {
    total: quota.quota ?? quota.total ?? null,
    used: quota.used ?? null,
    free: quota.free ?? null,
  };
  result.user = {
    name: meta.user?.baidu_name || meta.user?.netdisk_name || null,
    vip: meta.user?.vip_type ?? null,
  };
  result.root = listing.root;
  result.sample = listing.list.slice(0, 5).map((entry) => ({
    name: entry.server_filename || null,
    isdir: Number(entry.isdir) === 1,
    size: entry.size ?? null,
  }));
  print(result, flags);
}

function usage() {
  console.log(`Cubby 百度网盘验证模块

用法：
  node bin/lab.js status [--json]
  node bin/lab.js configure --app-key <key> --secret-key <secret> --redirect-uri <url> --root <授权目录>
  node bin/lab.js auth-url
  node bin/lab.js complete-auth --code <授权码> --state <state>
  node bin/lab.js disconnect
  node bin/lab.js quota | ls [--dir <路径>] | mkdir --name <名称> [--dir <父目录>]
  node bin/lab.js upload <本地文件> [--dir <远端目录>] [--name <远端文件名>] [--no-verify]
  node bin/lab.js verify --fs-id <id> [--size <bytes>] [--md5 <md5>]
  node bin/lab.js verify --path <远端路径>
  node bin/lab.js download --fs-id <id> --out <本地路径>
  node bin/lab.js live [--config <已有配置路径>] [--json]

说明：
  - 默认配置：node/baidu/provider/.data/baidu.json（目录 0700，文件 0600）。
  - --config 默认按只读打开，不会修改 Node demo 的配置。
  - live 只做 status/quota/list，不创建远端目录，适合真实账号只读联调。
  - 模块不提供远端删除。
`);
}

async function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  switch (command) {
    case 'status':
      return commandStatus(flags);
    case 'configure':
      return commandConfigure(flags);
    case 'auth-url':
      return commandAuthUrl(flags);
    case 'complete-auth':
      return commandCompleteAuth(flags);
    case 'disconnect':
      return commandDisconnect(flags);
    case 'quota':
      return commandQuota(flags);
    case 'ls':
      return commandList(flags);
    case 'mkdir':
      return commandMkdir(flags);
    case 'upload':
      return commandUpload(flags, args);
    case 'verify':
      return commandVerify(flags);
    case 'download':
      return commandDownload(flags);
    case 'live':
      return commandLive(flags);
    default:
      usage();
      if (command !== 'help') process.exitCode = 1;
  }
}

main().catch((error) => {
  if (error instanceof BaiduError) {
    console.error(`[${error.code}] ${error.message}`);
    if (error.details && process.argv.includes('--json')) {
      console.error(JSON.stringify(error.details, null, 2));
    }
  } else {
    console.error(`[ERROR] ${error.message}`);
  }
  process.exitCode = 1;
});
