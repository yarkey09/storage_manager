import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const CALCULATE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const POLICY_FILE = join(CALCULATE_ROOT, 'ngrok-baidu-callback.yml');
const DEFAULT_TARGET = 'http://127.0.0.1:4190';
const NGROK_DOWNLOAD_URL = 'https://ngrok.com/download';

export const NGROK_ERROR_CODES = Object.freeze({
  NOT_INSTALLED: 'NGROK_NOT_INSTALLED',
  NOT_AUTHENTICATED: 'NGROK_NOT_AUTHENTICATED',
  UPDATE_REQUIRED: 'NGROK_UPDATE_REQUIRED',
  INSTALL_FAILED: 'NGROK_INSTALL_FAILED',
  TUNNEL_FAILED: 'NGROK_TUNNEL_FAILED',
});

export function ngrokError(code, message) {
  return Object.assign(new Error(message), { code });
}

async function resolveNgrokCommand(command) {
  if (command !== 'ngrok' || process.platform === 'win32') return command;

  for (const directory of (process.env.PATH ?? '/usr/bin:/bin').split(delimiter)) {
    const candidate = resolve(CALCULATE_ROOT, directory, command);
    try {
      // Homebrew repoints this link on upgrade. Resolve it again for every launch.
      const executable = await realpath(candidate);
      if (!(await stat(executable)).isFile()) continue;
      await access(executable, constants.X_OK);
      return executable;
    } catch {
      // Continue searching PATH.
    }
  }
  return command;
}

export async function ngrokAvailable(command = 'ngrok') {
  try {
    await execFileAsync(await resolveNgrokCommand(command), ['version'], {
      cwd: CALCULATE_ROOT,
      timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

export async function installNgrok() {
  if (process.platform !== 'darwin') {
    throw ngrokError(
      NGROK_ERROR_CODES.INSTALL_FAILED,
      `自动安装仅支持 macOS，请到 ${NGROK_DOWNLOAD_URL} 手动下载 ngrok`,
    );
  }
  try {
    await execFileAsync('brew', ['install', 'ngrok'], { timeout: 300_000 });
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw ngrokError(
        NGROK_ERROR_CODES.INSTALL_FAILED,
        `未检测到 Homebrew，请先安装 Homebrew，或到 ${NGROK_DOWNLOAD_URL} 手动下载 ngrok`,
      );
    }
    throw ngrokError(NGROK_ERROR_CODES.INSTALL_FAILED, `安装 ngrok 失败：${error.message}`);
  }
}

function publicUrlFromLog(buffer) {
  for (const line of buffer.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed);
      const url = entry?.url ?? entry?.obj?.url;
      if (typeof url === 'string' && url.startsWith('https://')) return url;
    } catch {
      const match = trimmed.match(/"url"\s*:\s*"(https:\/\/[^"]+)"/);
      if (match) return match[1];
    }
  }
  return null;
}

export async function startNgrokTunnel({
  command = 'ngrok',
  target = DEFAULT_TARGET,
  timeout = 30_000,
} = {}) {
  const executable = await resolveNgrokCommand(command);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [
      'http', target,
      '--traffic-policy-file', POLICY_FILE,
      '--inspect=false',
      '--log', 'stdout',
      '--log-format', 'json',
    ], {
      cwd: CALCULATE_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let buffer = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      stop();
      settle(reject, ngrokError(
        NGROK_ERROR_CODES.TUNNEL_FAILED,
        '建立 HTTPS 隧道超时，请检查网络连接后重试',
      ));
    }, timeout);

    const stop = () => {
      if (child.pid) {
        try {
          child.kill('SIGKILL');
        } catch {
          // 进程已退出
        }
      }
    };

    function settle(done, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(value);
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      buffer += chunk;
      const url = publicUrlFromLog(buffer);
      if (url) settle(resolve, { url, stop });
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { if (!settled) stderr += chunk; });
    child.on('error', (error) => settle(reject, ngrokError(NGROK_ERROR_CODES.TUNNEL_FAILED, error.message)));
    child.on('close', (code) => {
      if (settled) return;
      const diagnostics = `${stderr}\n${buffer}`;
      if (/\bERR_NGROK_121\b/.test(diagnostics)) {
        const current = stderr.match(/ngrok-agent version "([\d.]+)"/i)?.[1];
        const minimum = stderr.match(/minimum supported agent version[^"\r\n]*"([\d.]+)"/i)?.[1];
        const versions = current && minimum ? `（当前 ${current}，至少需要 ${minimum}）` : '';
        const command = process.platform === 'darwin' ? 'brew upgrade --cask ngrok' : 'ngrok update';
        settle(reject, ngrokError(
          NGROK_ERROR_CODES.UPDATE_REQUIRED,
          `ngrok 版本过旧${versions}，请运行 ${command}，再建立安全通道`,
        ));
      } else if (/\bERR_NGROK_(?:105|106|107|4018)\b/.test(diagnostics)) {
        settle(reject, ngrokError(
          NGROK_ERROR_CODES.NOT_AUTHENTICATED,
          'ngrok 未通过身份验证，请检查登录令牌',
        ));
      } else {
        const reason = diagnostics.match(/\bERR_NGROK_\d+\b/)?.[0] ?? `退出码 ${code}`;
        settle(reject, ngrokError(
          NGROK_ERROR_CODES.TUNNEL_FAILED,
          `ngrok 未能建立安全通道（${reason}）`,
        ));
      }
    });
  });
}
