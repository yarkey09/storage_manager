import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkRuntimeEnvironment } from '../system/runtime-environment.js';

test('missing default venv is presented as awaiting installation when bootstrap Python is available', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'cubby-runtime-'));
  try {
    await mkdir(join(cwd, 'scripts'));
    await writeFile(join(cwd, 'scripts', 'setup.sh'), '#!/bin/sh\nprintf "system:python3.12\\n"\n');

    const report = await checkRuntimeEnvironment({
      python: join(cwd, '.venv', 'bin', 'python'),
      cwd,
      variant: 'int8',
    });

    assert.deepEqual(report.checks.python, {
      state: 'missing',
      detail: '影格算法环境尚未安装；可用 python3.12 创建影格的 Python 环境',
    });
    assert.deepEqual(report.checks.dependencies, {
      state: 'skipped',
      detail: '安装算法环境时会自动配置',
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
