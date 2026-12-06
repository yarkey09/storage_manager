import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import type { BackgroundTask, CleanupCategory } from './types';
import { WorkspaceState } from './workspace-ui';

export const cleanupCategoryNames: Record<CleanupCategory, string> = {
  quality: '低质量文件', screenshots: '截屏', large: '超大文件',
};

export function useCleanupCheck(category: CleanupCategory | 'duplicates', nodeId: string, minBytes: number, active = true) {
  const scope = JSON.stringify([category, nodeId, minBytes]);
  const [status, setStatus] = useState<{ scope: string; task: BackgroundTask | null }>();
  const [launch, setLaunch] = useState<{ scope: string; pending: boolean; error?: string }>();
  const lifetime = useRef<AbortController | null>(null);
  const launchInFlight = useRef(false);
  const revision = useRef(0);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    lifetime.current = controller;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      const requested = revision.current;
      try {
        if (!launchInFlight.current) {
          const { task } = await api.cleanupCheck(category, nodeId, minBytes, false, controller.signal);
          if (!controller.signal.aborted && revision.current === requested) {
            setStatus((previous) => previous?.scope === scope
              && previous.task?.id === task?.id && previous.task?.state === task?.state
              && previous.task?.updatedAt === task?.updatedAt
              ? previous : { scope, task });
          }
        }
      } catch { /* Retry the status read without affecting the running task. */ }
      finally {
        if (!controller.signal.aborted) timer = setTimeout(read, 1000);
      }
    };
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
      lifetime.current = null;
    };
  }, [active, category, nodeId, minBytes, scope]);

  const task = status?.scope === scope ? status.task : null;
  const running = task?.state === 'running' || task?.state === 'pending';
  const starting = launch?.scope === scope && launch.pending;
  const start = async () => {
    if (!lifetime.current || launchInFlight.current || running) return;
    launchInFlight.current = true;
    revision.current++;
    setLaunch({ scope, pending: true });
    try {
      // The server acknowledges the task start; leaving the page only stops status reads.
      const { task } = await api.cleanupCheck(category, nodeId, minBytes, true);
      setStatus({ scope, task });
      setLaunch({ scope, pending: false });
    } catch (cause) {
      setLaunch({ scope, pending: false, error: cause instanceof Error ? cause.message : '无法启动检查' });
    } finally {
      launchInFlight.current = false;
    }
  };
  const error = (launch?.scope === scope ? launch.error : null)
    || (task?.state === 'failed' || task?.state === 'interrupted' ? task.error || '检查未完成' : null);
  return {
    task, start, checking: running || starting, error,
    completedId: task?.state === 'completed' ? task.id : null,
  };
}

export function CleanupCheckProgress({ task, title }: { task: BackgroundTask | null; title: string }) {
  const progress = task?.progress;
  const total = progress?.total;
  return <WorkspaceState kind="loading" title={task?.phase || title}
    detail={progress && total != null ? `${progress.done.toLocaleString('zh-CN')} / ${total.toLocaleString('zh-CN')} ${progress.unit}` : undefined}
    action={progress && total != null && total > 0
      ? <progress className="duplicate-check-progress" aria-label="检查进度" value={progress.done} max={total} />
      : undefined} />;
}
