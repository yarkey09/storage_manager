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
    return failedCommand(error, `后端的 PATH 中找不到 ${command}`, `无法运行 ${command}`);
  }
}

async function checkBrew() {
  try {
    const { stdout } = await exec('brew', ['--version'], { timeout: 5_000 });
    return { state: 'ready', detail: stdout.trim().split('\n')[0] };
  } catch (error) {
    return failedCommand(error, '后端的 PATH 中找不到 Homebrew', '无法运行 Homebrew');
  }
}

async function checkPhotosTools() {
  try {
    // Avoid invoking xcrun when no developer directory is active.
    await exec('/usr/bin/xcode-select', ['-p'], { timeout: 5_000 });
  } catch {
    return { state: 'missing', detail: '未找到已启用的开发工具' };
  }
  try {
    const { stdout } = await exec('/usr/bin/xcrun', ['--find', 'swiftc'], { timeout: 5_000 });
    return { state: 'ready', detail: stdout.trim() };
  } catch (error) {
    return failedCommand(error, '找不到 xcrun', '无法找到 Swift 编译器');
  }
}

async function checkPythonBootstrap(cwd) {
  try {
    const { stdout } = await exec('bash', ['scripts/setup.sh', '--probe-python'], { cwd, timeout: 10_000 });
    const result = stdout.trim();
    if (result === 'venv') return { state: 'ready', detail: '可使用影格已有的 Python 环境' };
    if (result.startsWith('system:')) return { state: 'ready', detail: `可用 ${result.slice(7)} 创建影格的 Python 环境` };
    if (result === 'uv') return { state: 'ready', detail: '安装时可通过 uv 下载 Python 3.12' };
    return { state: 'missing', detail: '未找到 Python 3.10–3.13（推荐 3.12），也未找到 uv' };
  } catch (error) {
    return failedCommand(error, '找不到 bash', '无法检查 Python 安装条件');
  }
}

export async function checkRuntimeEnvironment({ python, cwd, variant, customPython = false }) {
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
  const mac = process.platform === 'darwin';
  const [clip, ffmpeg, ffprobe, pythonBootstrap, brew, photosTools] = await Promise.all([
    algorithm(), checkTool('ffmpeg'), checkTool('ffprobe'),
    !customPython && checkPythonBootstrap(cwd), mac && checkBrew(), mac && checkPhotosTools(),
  ]);
  if (!customPython && clip.python.state === 'missing' && pythonBootstrap?.state === 'ready') {
    clip.python = { state: 'missing', detail: `影格算法环境尚未安装；${pythonBootstrap.detail}` };
    clip.dependencies = { state: 'skipped', detail: '安装算法环境时会自动配置' };
  }
  return {
    checkedAt: new Date().toISOString(),
    checks: { ...clip, ffmpeg, ffprobe, ...(pythonBootstrap && { pythonBootstrap }), ...(mac && { brew, photosTools }) },
  };
}
