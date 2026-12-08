import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

function failedCommand(error, missing, failed) {
  if (error.code === 'ENOENT') return { state: 'missing', detail: missing };
  const reason = error.killed ? '执行超时' : String(error.stderr || error.message).trim().split('\n').pop();
  return { state: 'error', detail: `${failed}：${reason?.slice(0, 500) || '未知错误'}` };
}

async function checkTool(command) {
  try {
    const { stdout } = await exec(command, ['-version'], { timeout: 5_000 });
    return { state: 'ready', detail: stdout.trim().split('\n')[0] };
  } catch (error) {
    return failedCommand(error, `后端找不到 ${command}；macOS 可运行 brew install ffmpeg`, `无法运行 ${command}`);
  }
}

export async function checkRuntimeEnvironment({ python, cwd, variant }) {
  const algorithm = async () => {
    try {
      const { stdout } = await exec(python, ['-B', 'scripts/check_runtime.py', variant], {
        cwd, timeout: 45_000,
      });
      return JSON.parse(stdout);
    } catch (error) {
      const unavailable = { state: 'skipped', detail: 'Python 检查未完成' };
      return {
        python: failedCommand(error, `找不到 Python：${python}`, '无法完成 Python 检查'),
        dependencies: unavailable, vision: unavailable, text: unavailable,
        tokenizer: unavailable, inference: unavailable,
      };
    }
  };
  const [clip, ffmpeg, ffprobe] = await Promise.all([algorithm(), checkTool('ffmpeg'), checkTool('ffprobe')]);
  return { checkedAt: new Date().toISOString(), checks: { ...clip, ffmpeg, ffprobe } };
}
