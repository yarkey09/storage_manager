import { execFile, spawn } from 'node:child_process';
import { join } from 'node:path';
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
  INSTALL_FAILED: 'NGROK_INSTALL_FAILED',
  TUNNEL_FAILED: 'NGROK_TUNNEL_FAILED',
});

export function ngrokError(code, message) {
  return Object.assign(new Error(message), { code });
}

export async function ngrokAvailable(command = 'ngrok') {
  try {
    await execFileAsync(command, ['version'], { timeout: 10_000 });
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
      const url = entry?.obj?.url;
      if (typeof url === 'string' && url.startsWith('https://')) return url;
    } catch {
      const match = trimmed.match(/"url"\s*:\s*"(https:\/\/[^"]+)"/);
      if (match) return match[1];
    }
  }
  return null;
}

export function startNgrokTunnel({
  command = 'ngrok',
  target = DEFAULT_TARGET,
  timeout = 30_000,
} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [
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
    const timer = setTimeout(
      () => settle(reject, ngrokError(
        NGROK_ERROR_CODES.TUNNEL_FAILED,
        `建立 HTTPS 隧道超时，请确认 ngrok 已登录（ngrok config add-authtoken <token>）`,
      )),
      timeout,
    );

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
      buffer += chunk;
      const url = publicUrlFromLog(buffer);
      if (url) settle(resolve, { url, stop });
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => settle(reject, ngrokError(NGROK_ERROR_CODES.TUNNEL_FAILED, error.message)));
    child.on('exit', (code) => {
      if (settled) return;
      if (/authtoken|authentication|ERR_NGROK_105/i.test(stderr)) {
        settle(reject, ngrokError(
          NGROK_ERROR_CODES.NOT_AUTHENTICATED,
          'ngrok 尚未登录，请先配置 authtoken 后再试',
        ));
      } else {
        settle(reject, ngrokError(
          NGROK_ERROR_CODES.TUNNEL_FAILED,
          `ngrok 已退出（code ${code}），可能端口被占用`,
        ));
      }
    });
  });
}
