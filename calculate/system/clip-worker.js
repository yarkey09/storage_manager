import { spawn } from 'node:child_process';

const MAX_RESPONSE_LENGTH = 64 * 1024 * 1024;

class ClipWorker {
  constructor(pool) {
    const { command, args, cwd, timeout } = pool;
    this.timeout = timeout;
    this.id = 0;
    this.buffer = '';
    this.stopping = false;
    this.group = process.platform !== 'win32';
    const child = this.child = spawn(command, args, {
      cwd, detached: this.group, stdio: ['pipe', 'pipe', 'ignore'],
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.receive(chunk));
    child.stdin.on('error', (error) => this.stop(error));
    child.on('error', (error) => this.stop(error));
    child.on('exit', () => this.stop(new Error('CLIP 进程提前退出')));
    child.on('close', () => pool.didClose(this));
  }

  analyze(paths, onExecution) {
    if (this.stopping || this.pending) throw new Error('CLIP 进程不可用');
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.stop(new Error('CLIP 分析超时')), this.timeout);
      this.pending = { id, count: paths.length, resolve, reject, timer, onExecution };
      this.reportExecution();
      this.child.stdin.write(`${JSON.stringify({ id, paths })}\n`, 'utf8');
    });
  }

  reportExecution() {
    if (this.child.pid) {
      this.pending?.onExecution?.({ processId: this.child.pid, threadId: this.threadId ?? null });
    }
  }

  receive(chunk) {
    if (this.stopping) return;
    this.buffer += chunk;
    try {
      for (let end = this.buffer.indexOf('\n'); end >= 0; end = this.buffer.indexOf('\n')) {
        if (end > MAX_RESPONSE_LENGTH) throw new Error('CLIP 分析结果过大');
        const { threadId, id, results } = JSON.parse(this.buffer.slice(0, end));
        this.buffer = this.buffer.slice(end + 1);
        if (id === undefined && this.threadId === undefined && Number.isSafeInteger(threadId) && threadId > 0) {
          this.threadId = threadId;
          this.reportExecution();
          continue;
        }
        const request = this.pending;
        if (!request || id !== request.id || !Array.isArray(results) || results.length !== request.count) {
          throw new Error('CLIP 分析结果格式无效');
        }
        this.pending = null;
        clearTimeout(request.timer);
        request.resolve(results);
      }
      if (this.buffer.length > MAX_RESPONSE_LENGTH) throw new Error('CLIP 分析结果过大');
    } catch (error) {
      this.stop(error);
    }
  }

  stop(error = new Error('CLIP 进程已关闭')) {
    if (this.stopping) return;
    this.stopping = true;
    const request = this.pending;
    this.pending = null;
    this.buffer = '';
    if (request) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.child.stdin.destroy();
    if (this.child.pid) {
      try {
        // Also stop ffmpeg/ffprobe if a request timed out or the service is shutting down.
        if (this.group) process.kill(-this.child.pid, 'SIGKILL');
        else this.child.kill('SIGKILL');
      } catch (cause) {
        if (cause.code !== 'ESRCH') this.child.kill('SIGKILL');
      }
    }
  }
}

export class ClipWorkerPool {
  constructor({ command, args, cwd, limit = 3, timeout = 30 * 60 * 1000 }) {
    Object.assign(this, { command, args, cwd, limit, timeout });
    this.workers = new Set();
    this.waiters = [];
    this.closed = false;
  }

  createSession() {
    let worker;
    const release = () => {
      worker?.stop();
      worker = null;
    };
    return {
      analyze: async (paths, onWaiting, onExecution) => {
        for (let attempt = 0; ; attempt++) {
          try {
            if (!worker || worker.stopping) {
              const waiting = !this.closed && this.workers.size >= this.limit;
              if (waiting) onWaiting?.(true);
              worker = await this.acquire();
              if (waiting) onWaiting?.(false);
            }
            return await worker.analyze(paths, onExecution);
          } catch (error) {
            release();
            if (attempt || this.closed) throw error;
          }
        }
      },
      // Yield a finished stage's slot if another directory is already waiting.
      canHandoff: () => Boolean(worker && !worker.stopping && !this.closed && !this.waiters.length),
      release,
    };
  }

  acquire() {
    if (this.closed) return Promise.reject(new Error('CLIP 进程池已关闭'));
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.dispatch();
    });
  }

  dispatch() {
    while (!this.closed && this.waiters.length && this.workers.size < this.limit) {
      const { resolve, reject } = this.waiters.shift();
      try {
        const worker = new ClipWorker(this);
        this.workers.add(worker);
        resolve(worker);
      } catch (error) {
        reject(error);
      }
    }
  }

  didClose(worker) {
    this.workers.delete(worker);
    this.dispatch();
  }

  close() {
    this.closed = true;
    for (const { reject } of this.waiters.splice(0)) reject(new Error('CLIP 进程池已关闭'));
    for (const worker of this.workers) worker.stop();
  }
}
