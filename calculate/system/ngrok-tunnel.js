import { execFile, spawn } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const CALCULATE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const POLICY_FILE = join(CALCULATE_ROOT, 'ngrok-baidu-callback.yml');
const DEFAULT_TARGET = 'http://127.0.0.1:4190';

export async function ngrokAvailable(command = 'ngrok') {
  try {
    await execFileAsync(command, ['version'], { timeout: 10_000 });
    return true;
  } catch {
    return false;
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
    let settled = false;
    const timer = setTimeout(
      () => settle(reject, new Error('建立 HTTPS 隧道超时，请确认 ngrok 已登录（ngrok config add-authtoken <token>）')),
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
    child.on('error', (error) => settle(reject, error));
    child.on('exit', (code) => {
      if (!settled) settle(reject, new Error(`ngrok 已退出（code ${code}），可能未登录或端口被占用`));
    });
  });
}
