import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CalculateRepository, CalculateService } from '../index.js';
import { ClipWorkerPool } from '../system/clip-worker.js';

const workerCode = `
  import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
  import { basename } from 'node:path';
  import { createInterface } from 'node:readline';
  import { setTimeout as delay } from 'node:timers/promises';
  const [log] = process.argv.slice(1);
  console.log(JSON.stringify({ threadId: 12345 }));
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, paths } = JSON.parse(line);
    const names = paths.map((path) => basename(path));
    appendFileSync(log, JSON.stringify({ pid: process.pid, names }) + '\\n');
    if (names.includes('held.jpg')) while (!existsSync(log + '.go')) await delay(10);
    if (names.includes('crash.jpg') && !existsSync(log + '.crashed')) {
      writeFileSync(log + '.crashed', '');
      process.exit(1);
    }
    const results = names.map((name) => name.endsWith('.jpg')
      ? { type: 'image', embedding: { model: 'clip-test', vector: [1, 0] } }
      : { type: 'video', embedding: { model: 'clip-test' }, keyframes: [{ embedding: { vector: [0, 1] } }] });
    console.log(JSON.stringify({ id, results }));
  }
`;

async function until(predicate) {
  for (let i = 0; i < 250; i++) {
    if (await predicate()) return;
    await delay(20);
  }
  assert.fail('media analysis did not reach the expected state');
}

async function withWorkerService(automaticScheduling, run) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cubby-clip-worker-')));
  const log = join(root, 'requests.log');
  const repository = await CalculateRepository.open(join(root, 'state.sqlite'));
  const clipWorkers = new ClipWorkerPool({
    command: process.execPath, args: ['--input-type=module', '-e', workerCode, log], limit: 1, timeout: 10_000,
  });
  const service = new CalculateService(repository, { automaticScheduling, clipWorkers });
  const addFolder = async (id, names) => {
    const folder = join(root, id);
    await mkdir(folder);
    await Promise.all(names.map((name) => writeFile(join(folder, name), name)));
    service.mutateGraph((graph) => graph.addNode({ id, type: 'folder', name: id }));
    service.setNodeConfig(id, { root: folder });
  };
  const requests = async () => {
    const text = await readFile(log, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  };
  try {
    await run({ service, clipWorkers, addFolder, requests, log });
  } finally {
    const directoryRuns = [...service.directoryRuns.values()].map(({ done }) => done);
    const analyses = [...service.mediaAnalysisRuns.values()].map(({ done }) => done);
    service.stopDirectoryDiscoveries();
    await Promise.allSettled([...directoryRuns, ...analyses]);
    await until(() => !clipWorkers.workers.size);
    service.closeNodeIndexes();
    repository.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('a directory keeps its CLIP worker across batches and retries only the batch lost to a crash', async () => {
  await withWorkerService(false, async ({ service, clipWorkers, addFolder, requests }) => {
    const names = ['01.jpg', '02.jpg', '03.jpg', '04.jpg', '05.jpg', '06.jpg', '07.jpg', '08.jpg', 'crash.jpg', 'video.mp4'];
    await addFolder('media', names);
    await service.updateNodeDatabase('media');
    assert.deepEqual(await service.startPendingMediaAnalysis('media'), { started: ['image', 'video'] });
    await until(() => service.getMediaAnalysisStatus('media', 'video')?.state === 'completed' && !clipWorkers.workers.size);
    const calls = await requests();
    assert.deepEqual(calls.map(({ names }) => names), [
      names.slice(0, 4), names.slice(4, 8), ['crash.jpg'], ['crash.jpg'], ['video.mp4'],
    ]);
    assert.equal(calls[0].pid, calls[1].pid);
    assert.equal(calls[1].pid, calls[2].pid);
    assert.notEqual(calls[2].pid, calls[3].pid);
    assert.equal(calls[3].pid, calls[4].pid);
    assert.equal(service.getNodeDatabase('media').indexStats.analyzedFiles, names.length);
  });
});

test('automatic media reuses a worker only when the next dispatch starts video for that directory', async () => {
  await withWorkerService(true, async ({ service, clipWorkers, addFolder, requests, log }) => {
    await addFolder('first', ['held.jpg', 'first.mp4']);
    service.startAutomaticInventory();
    await until(async () => (await requests()).length === 1);
    await addFolder('second', ['second.jpg', 'second.mp4']);
    service.refreshDirectoryDiscovery('second');
    await until(() => service.getNodeDatabase('second').indexStats?.fingerprintedFiles === 2);
    assert.equal(service.getMediaAnalysisStatus('second', 'image'), null);
    await writeFile(log + '.go', '');
    await until(() => ['first', 'second'].every((id) =>
      service.getMediaAnalysisStatus(id, 'video')?.state === 'completed') && !clipWorkers.workers.size);
    const calls = await requests();
    assert.deepEqual(calls.slice(0, 2).map(({ names }) => names), [['held.jpg'], ['second.jpg']]);
    const pids = new Map(calls.map(({ pid, names: [name] }) => [name, pid]));
    assert.notEqual(pids.get('held.jpg'), pids.get('first.mp4'), 'video had to wait behind the second image task');
  });
});

test('automatic media passes the same worker from images to immediately scheduled video', async () => {
  await withWorkerService(true, async ({ service, clipWorkers, addFolder, requests }) => {
    await addFolder('media', ['image.jpg', 'video.mp4']);
    service.startAutomaticInventory();
    await until(() => service.getMediaAnalysisStatus('media', 'video')?.state === 'completed' && !clipWorkers.workers.size);
    const calls = await requests();
    assert.deepEqual(calls.map(({ names }) => names), [['image.jpg'], ['video.mp4']]);
    assert.equal(calls[0].pid, calls[1].pid);
  });
});

test('manual analyses wait for the worker limit without sharing a process across directories', async () => {
  await withWorkerService(false, async ({ service, clipWorkers, addFolder, requests, log }) => {
    await addFolder('first', ['held.jpg']);
    await addFolder('second', ['second.jpg']);
    await service.updateNodeDatabase('first');
    await service.updateNodeDatabase('second');
    await service.startMediaAnalysis('first', { mediaType: 'image' });
    await until(async () => (await requests()).length === 1);
    await service.startMediaAnalysis('second', { mediaType: 'image' });
    await until(() => service.getMediaAnalysisStatus('second', 'image')?.phase === 'waiting');
    assert.equal(clipWorkers.workers.size, 1);
    assert.equal((await requests()).length, 1);
    const [held] = await requests();
    const mediaTask = (nodeId) => service.listBackgroundTasks().tasks.find((task) =>
      task.type === 'media_analysis' && task.nodeId === nodeId);
    assert.deepEqual(mediaTask('first').execution, { processId: process.pid, threadId: 0 });
    assert.deepEqual(mediaTask('first').clipExecution, { processId: held.pid, threadId: 12345 });
    assert.equal(mediaTask('second').clipExecution, undefined, 'waiting does not claim another task’s worker');
    await writeFile(log + '.go', '');
    assert.equal((await service.waitForMediaAnalysis('second', 'image')).succeeded, 1);
    const [first, second] = await requests();
    assert.notEqual(first.pid, second.pid);
    assert.deepEqual(mediaTask('second').clipExecution, { processId: second.pid, threadId: 12345 });
  });
});
