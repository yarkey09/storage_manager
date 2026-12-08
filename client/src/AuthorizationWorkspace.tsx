import { Cpu, ExternalLink, HardDrive, KeyRound, LoaderCircle, Plus } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiRequestError } from './api';
import baiduLogo from './assets/baidu-netdisk.png';
import type { BaiduConnectionEntry, MountedVolume, RuntimeCheckKey, StorageBinding } from './types';
import { WorkspaceState } from './workspace-ui';
import './authorization.css';

const stateLabels = {
  configured: '待授权', authorizing: '等待授权回调', authorized: '已授权', expired: '凭证已过期', error: '授权未完成',
};

const BAIDU_OPEN_PLATFORM_URL = 'https://pan.baidu.com/union/console/applist';
const NGROK_DOWNLOAD_URL = 'https://ngrok.com/download';
const NGROK_AUTHTOKEN_URL = 'https://dashboard.ngrok.com/get-started/your-authtoken';

const runtimeChecks = [
  { title: '算法环境', items: [
    ['python', 'Python'], ['dependencies', 'Python 依赖'],
    ['vision', '图像编码模型'], ['text', '文本编码模型'], ['tokenizer', '中文分词器'],
    ['inference', '模型推理'],
  ] },
  { title: '视频工具', items: [['ffmpeg', 'FFmpeg 抽帧'], ['ffprobe', 'FFprobe 视频信息']] },
] satisfies { title: string; items: [RuntimeCheckKey, string][] }[];

const checkLabels = { ready: '可用', missing: '缺失', error: '异常', skipped: '未验证' };

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

function BaiduCallbackGuide({ issue, busy, installBusy, tunnelError, onStartTunnel, onInstall }: {
  issue: 'missing' | 'unauthenticated' | null;
  busy: boolean;
  installBusy: boolean;
  tunnelError: string;
  onStartTunnel: () => void;
  onInstall: () => void;
}) {
  return (
    <div className="baidu-callback-guide" role="alert">
      <p className="baidu-callback-guide-intro">
        连接百度网盘前，需要先建立一条安全通道，让百度网盘能把授权结果送回本机。
      </p>
      {issue === 'missing' ? (
        <div className="baidu-callback-tunnel">
          <button type="button" className="primary-button" disabled={installBusy} onClick={onInstall}>
            {installBusy ? '正在安装 ngrok…' : '自动安装 ngrok'}
          </button>
          <a className="ghost-button" href={NGROK_DOWNLOAD_URL} target="_blank" rel="noopener noreferrer">
            <ExternalLink size={16} />手动下载
          </a>
        </div>
      ) : (
        <div className="baidu-callback-tunnel">
          <button type="button" className="primary-button" disabled={busy} onClick={onStartTunnel}>
            {busy ? '正在建立…' : '自动建立安全通道'}
          </button>
          {issue === 'unauthenticated' && (
            <a className="ghost-button" href={NGROK_AUTHTOKEN_URL} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={16} />获取登录令牌
            </a>
          )}
        </div>
      )}
      {issue === 'missing' && (
        <p className="baidu-callback-tunnel-hint">自动安装需要本机已安装 Homebrew；安装完成后即可建立通道。</p>
      )}
      {issue === 'unauthenticated' && (
        <p className="baidu-callback-tunnel-hint">ngrok 未通过身份验证。登录 ngrok 获取令牌，在终端运行 <code>ngrok config add-authtoken &lt;token&gt;</code>，再建立安全通道。</p>
      )}
      {tunnelError && <p className="baidu-callback-guide-error">{tunnelError}</p>}
    </div>
  );
}

function TunnelReady({ callbackUrl }: { callbackUrl: string }) {
  return (
    <div className="baidu-callback-guide" role="status">
      <p className="baidu-callback-guide-intro">安全通道已就绪，接下来到百度开放平台创建应用并完成授权：</p>
      <div className="baidu-callback-tunnel">
        <span className="baidu-callback-tunnel-label">回调地址</span>
        <code className="baidu-callback-tunnel-url">{callbackUrl}/api/baidu/oauth/callback</code>
      </div>
      <ol className="baidu-callback-guide-steps">
        <li>
          打开百度网盘开放平台，创建一个应用：
          <div className="baidu-callback-tunnel">
            <a className="primary-button" href={BAIDU_OPEN_PLATFORM_URL} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={16} />打开百度网盘开放平台
            </a>
          </div>
        </li>
        <li>进入应用的「应用详情 → 安全设置」，把上面的回调地址填到「授权回调地址」，保存后复制 AppKey 和 SecretKey。</li>
        <li>回到这里，点击上方「添加百度网盘开放平台授权」，粘贴 AppKey 和 SecretKey 即可开始授权。</li>
      </ol>
    </div>
  );
}

function NodeLinks({ nodes, onView }: { nodes: StorageBinding[]; onView: (id: string) => void }) {
  if (!nodes.length) return null;
  return (
    <div className="authorization-nodes">
      <span>关联节点</span>
      {nodes.map(({ id, name, path }) => (
        <button key={id} type="button" onClick={() => onView(id)} title={path}>{name}</button>
      ))}
    </div>
  );
}

export function AuthorizationWorkspace({ refreshVersion, onViewNode, onUseVolume }: {
  refreshVersion: number;
  onViewNode: (id: string) => void;
  onUseVolume: (volume: MountedVolume) => void;
}) {
  const [connections, setConnections] = useState<BaiduConnectionEntry[] | null>(null);
  const [config, setConfig] = useState<Awaited<ReturnType<typeof api.baiduAuthorizationStatus>> | null>(null);
  const [diskData, setDiskData] = useState<Awaited<ReturnType<typeof api.mountedVolumes>> | null>(null);
  const [connectionError, setConnectionError] = useState('');
  const [configError, setConfigError] = useState('');
  const [diskError, setDiskError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [tunnelError, setTunnelError] = useState('');
  const [ngrokIssue, setNgrokIssue] = useState<'missing' | 'unauthenticated' | null>(null);
  const [installBusy, setInstallBusy] = useState(false);
  const [custom, setCustom] = useState(false);
  const [appName, setAppName] = useState('');
  const [appNameEdit, setAppNameEdit] = useState<{ id: string; value: string } | null>(null);
  const [appKey, setAppKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [fallbackLink, setFallbackLink] = useState<{ id: string; url: string } | null>(null);
  const [confirmation, setConfirmation] = useState<{ item: BaiduConnectionEntry; action: 'remove' | 'renew' } | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [runtime, setRuntime] = useState<Awaited<ReturnType<typeof api.runtimeEnvironmentStatus>> | null>(null);
  const [runtimeError, setRuntimeError] = useState('');
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [environmentTick, setEnvironmentTick] = useState(0);

  useEffect(() => {
    if (confirmation && !dialogRef.current?.open) dialogRef.current?.showModal();
  }, [confirmation]);

  useEffect(() => {
    let active = true;
    let timeout: number | undefined;
    const load = async () => {
      try {
        const value = await api.runtimeEnvironmentStatus();
        if (!active) return;
        setRuntime(value);
        setRuntimeError('');
        if (value.checking || (value.task && ['pending', 'running'].includes(value.task.state))) {
          timeout = window.setTimeout(() => void load(), 1_500);
        }
      } catch (error) {
        if (active) setRuntimeError(errorMessage(error, '无法读取运行环境状态'));
      }
    };
    void load();
    return () => { active = false; window.clearTimeout(timeout); };
  }, [refreshVersion, environmentTick]);

  useEffect(() => {
    let active = true;
    void api.baiduAuthorizationStatus().then((value) => {
      if (active) { setConfig(value); setConfigError(''); }
    }).catch((error) => {
      if (active) { setConfig(null); setConfigError(errorMessage(error, '无法读取授权配置')); }
    });
    void api.mountedVolumes().then((value) => {
      if (active) { setDiskData(value); setDiskError(''); }
    }).catch((error) => {
      if (active) { setDiskData(null); setDiskError(errorMessage(error, '无法读取挂载卷')); }
    });
    return () => { active = false; };
  }, [refreshVersion]);

  useEffect(() => {
    if (busy) return;
    let active = true;
    let timeout: number | undefined;
    const stopAt = Date.now() + 10 * 60_000;
    const load = async () => {
      try {
        const { connections: items } = await api.baiduConnections();
        if (!active) return;
        setConnections(items);
        setConnectionError('');
        setFallbackLink((link) => items.some(({ id, state }) => id === link?.id && state === 'authorizing') ? link : null);
        if (Date.now() < stopAt && items.some(({ state }) => state === 'authorizing')) {
          timeout = window.setTimeout(() => void load(), 2_000);
        }
      } catch (error) {
        if (active) setConnectionError(errorMessage(error, '无法读取百度授权'));
      }
    };
    void load();
    return () => { active = false; window.clearTimeout(timeout); };
  }, [refreshVersion, busy]);

  const startTunnel = async () => {
    setTunnelBusy(true);
    setTunnelError('');
    setNgrokIssue(null);
    try {
      setConfig(await api.startBaiduCallbackTunnel());
    } catch (error) {
      const code = error instanceof ApiRequestError ? error.code : undefined;
      if (code === 'NGROK_NOT_INSTALLED') setNgrokIssue('missing');
      else if (code === 'NGROK_NOT_AUTHENTICATED') setNgrokIssue('unauthenticated');
      else setTunnelError(errorMessage(error, '无法建立 HTTPS 隧道'));
    } finally {
      setTunnelBusy(false);
    }
  };

  const installTunnel = async () => {
    setInstallBusy(true);
    setTunnelError('');
    try {
      await api.installBaiduCallbackTunnel();
      setNgrokIssue(null);
    } catch (error) {
      setTunnelError(errorMessage(error, '安装 ngrok 失败'));
    } finally {
      setInstallBusy(false);
    }
  };

  const installEnvironment = async () => {
    setInstalling(true);
    setRuntimeError('');
    try {
      setRuntime(await api.installRuntimeEnvironment());
      setEnvironmentTick((value) => value + 1);
    } catch (error) {
      setRuntimeError(errorMessage(error, '无法启动算法环境安装'));
    } finally {
      setInstalling(false);
    }
  };

  const checkEnvironment = async () => {
    setChecking(true);
    setRuntimeError('');
    try {
      setRuntime(await api.checkRuntimeEnvironment());
      setEnvironmentTick((value) => value + 1);
    } catch (error) {
      setRuntimeError(errorMessage(error, '无法检查运行时环境'));
    } finally {
      setChecking(false);
    }
  };

  const authorize = async (connection?: BaiduConnectionEntry) => {
    const tab = window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    setBusy(true);
    setActionError('');
    setFallbackLink(null);
    try {
      const result = connection
        ? await api.restartBaiduAuthorization(connection.id)
        : await api.createBaiduConnection(custom ? { appName: appName.trim(), appKey: appKey.trim(), secretKey: secretKey.trim() } : {});
      if (tab && !tab.closed) tab.location.replace(result.authorization.url);
      else setFallbackLink({ id: result.connection.id, url: result.authorization.url });
      if (!connection) { setCustom(false); setAppName(''); setAppKey(''); setSecretKey(''); }
    } catch (error) {
      tab?.close();
      setActionError(errorMessage(error, '无法发起百度授权'));
    } finally {
      setBusy(false);
    }
  };

  const saveAppName = async (event: FormEvent) => {
    event.preventDefault();
    if (!appNameEdit?.value.trim() || busy) return;
    setBusy(true);
    setActionError('');
    try {
      const updated = await api.setBaiduConnectionAppName(appNameEdit.id, appNameEdit.value.trim());
      setConnections((current) => current?.map((item) => item.id === updated.id
        ? { ...item, appName: updated.appName } : item) ?? null);
      setAppNameEdit(null);
    } catch (error) {
      setActionError(errorMessage(error, '无法保存应用名称'));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setBusy(true);
    setActionError('');
    try {
      await api.deleteBaiduConnection(id);
    } catch (error) {
      setActionError(errorMessage(error, '无法移除本机授权'));
    } finally {
      setBusy(false);
    }
  };

  const confirm = (item: BaiduConnectionEntry, action: 'remove' | 'renew') => {
    setConfirmation({ item, action });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (canAuthorize) void authorize();
  };
  const readyToAuthorize = Boolean(config?.callbackOrigin
    && (custom ? appName.trim() && appKey.trim() && secretKey.trim() : config.configured));
  const canAuthorize = readyToAuthorize && !busy;
  const environmentReport = runtime?.report ?? null;
  const environmentTask = runtime?.task ?? null;
  const environmentRunning = Boolean(environmentTask && ['pending', 'running'].includes(environmentTask.state));
  const environmentFailed = Boolean(environmentTask && ['failed', 'interrupted'].includes(environmentTask.state));
  const environmentChecking = checking || (!environmentRunning && Boolean(runtime?.checking));
  const canInstallEnvironment = environmentReport && environmentReport.checks.inference.state !== 'ready'
    && (runtime?.variant === 'int8' || runtime?.variant === 'fp32');

  return (
    <div className="ui-workspace authorization-workspace">
      <section className="ui-surface authorization-section" aria-labelledby="authorization-baidu">
        <header>
          <div className="authorization-heading">
            <img src={baiduLogo} alt="" width="36" height="36" />
            <div><h2 id="authorization-baidu">百度网盘</h2><span>
              {config?.configured && config.defaultAppName ? `默认应用：${config.defaultAppName}` : '百度开放平台 · 目录级授权'}
            </span></div>
          </div>
          <form className="authorization-form" onSubmit={submit}>
            {custom && (
              <div className="authorization-credentials">
                <label>应用名称<input autoComplete="off" maxLength={80} value={appName}
                  onChange={(event) => setAppName(event.target.value)} required /></label>
                <label>AppKey<input autoComplete="off" spellCheck={false} value={appKey}
                  onChange={(event) => setAppKey(event.target.value)} required /></label>
                <label>SecretKey<input type="password" autoComplete="new-password" value={secretKey}
                  onChange={(event) => setSecretKey(event.target.value)} required /></label>
              </div>
            )}
            <div className="authorization-actions">
              {(custom || config?.callbackOrigin) && (
                <button type="button" className={custom || config?.configured ? 'ghost-button' : 'primary-button'}
                  disabled={busy} aria-expanded={custom} onClick={() => {
                  setCustom(!custom); setAppName(''); setAppKey(''); setSecretKey('');
                  setActionError('');
                }}>{custom ? '取消' : '添加百度网盘开放平台授权'}</button>
              )}
              {readyToAuthorize && (
                <button className="primary-button" disabled={!canAuthorize}>
                  <ExternalLink size={17} />前往百度选择授权目录
                </button>
              )}
            </div>
          </form>
        </header>
        {configError && <WorkspaceState variant="inline" kind="error" title={configError} />}
        {!configError && config?.error && (
          <BaiduCallbackGuide
            issue={ngrokIssue}
            busy={tunnelBusy}
            installBusy={installBusy}
            tunnelError={tunnelError}
            onStartTunnel={() => void startTunnel()}
            onInstall={() => void installTunnel()}
          />
        )}
        {!configError && !config?.error && config?.tunnel?.running && config.tunnel.url && (
          <TunnelReady callbackUrl={config.tunnel.url} />
        )}
        {actionError && <WorkspaceState variant="inline" kind="error" title={actionError} />}
        {connectionError && <WorkspaceState variant="inline" kind="error" title={connectionError} />}
        {!connectionError && connections === null && (
          <WorkspaceState variant="inline" kind="loading" title="正在读取授权连接…" />
        )}
        {!connectionError && connections?.length === 0 && <WorkspaceState variant="inline" icon={KeyRound} title="暂无百度网盘授权" />}
        {connections && connections.length > 0 && (
          <ul className="authorization-list">
            {connections.map((item) => (
              <li key={item.id}>
                <div className="authorization-item">
                  <div className="authorization-item-title">
                    <strong>{item.appName || '未填写应用名称'}</strong>
                    <span className="status-chip" data-tone={item.state === 'authorized' ? 'success' : item.state === 'error' || item.state === 'expired' ? 'error' : undefined}><i />{stateLabels[item.state]}</span>
                  </div>
                  {appNameEdit?.id === item.id ? (
                    <form className="authorization-app-editor" onSubmit={(event) => void saveAppName(event)}>
                      <label className="authorization-credentials">百度开放平台应用名称
                        <input autoComplete="off" maxLength={80} value={appNameEdit.value} required
                          onChange={(event) => setAppNameEdit({ id: item.id, value: event.target.value })} />
                      </label>
                      <button className="secondary-button" disabled={busy || !appNameEdit.value.trim()}>保存</button>
                      <button type="button" className="ghost-button" disabled={busy} onClick={() => setAppNameEdit(null)}>取消</button>
                    </form>
                  ) : (
                    <div className="authorization-app-meta">
                      <span>百度开放平台应用{item.appKeyHint ? ` · AppKey ${item.appKeyHint}` : ''}</span>
                      <button type="button" className="authorization-name-link" disabled={busy}
                        onClick={() => setAppNameEdit({ id: item.id, value: item.appName || '' })}>
                        {item.appName ? '修改应用名称' : '填写应用名称'}
                      </button>
                    </div>
                  )}
                  {item.authorizedPaths.length > 0 && (
                    <ul className="authorization-paths" aria-label="已授权目录">
                      {item.authorizedPaths.map((path) => <li key={path}><code>{path}</code></li>)}
                    </ul>
                  )}
                  <NodeLinks nodes={item.nodes} onView={onViewNode} />
                  {(item.authError || item.requiresNewAuthorization) && (
                    <p className="authorization-error">{item.authError || '旧授权已停用，请新建百度授权。'}</p>
                  )}
                  {fallbackLink?.id === item.id && (
                    <a className="authorization-launch" href={fallbackLink.url} target="_blank" rel="noopener noreferrer">
                      打开百度授权页 <ExternalLink size={14} />
                    </a>
                  )}
                </div>
                <div className="authorization-actions">
                  <button type="button" className="secondary-button"
                    disabled={busy || !config?.callbackOrigin || item.requiresNewAuthorization}
                    onClick={() => item.nodes.length ? confirm(item, 'renew') : void authorize(item)}>
                    {item.state === 'authorized' ? '修改授权目录' : '重新授权'}
                  </button>
                  <button type="button" className="ghost-button authorization-remove"
                    disabled={busy || item.nodes.length > 0}
                    title={item.nodes.length ? '此授权仍有关联节点' : '移除 Cubby 本机保存的授权'}
                    onClick={() => confirm(item, 'remove')}>移除</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="ui-surface authorization-section" aria-labelledby="authorization-disks">
        <header>
          <div className="authorization-heading">
            <span className="authorization-disk-icon"><HardDrive size={23} /></span>
            <div><h2 id="authorization-disks">移动硬盘与挂载卷</h2><span>由本机系统管理访问权限</span></div>
          </div>
        </header>
        {diskError ? <WorkspaceState variant="inline" kind="error" title={diskError} />
          : !diskData ? <WorkspaceState variant="inline" kind="loading" title="正在读取挂载卷…" />
          : !diskData.supported ? <WorkspaceState variant="inline" icon={HardDrive} title="当前仅支持检测 macOS 的挂载卷" />
          : diskData.volumes.length === 0 ? <WorkspaceState variant="inline" icon={HardDrive} title="未检测到已挂载的存储卷" />
          : (
            <ul className="authorization-list">
              {diskData.volumes.map((volume) => (
                <li key={volume.path}>
                  <div className="authorization-item">
                    <div className="authorization-item-title">
                      <strong>{volume.name}</strong><span className="status-chip" data-tone="success"><i />已挂载</span>
                    </div>
                    <code>{volume.path}</code>
                    <NodeLinks nodes={volume.nodes} onView={onViewNode} />
                  </div>
                  <button className="secondary-button" type="button" onClick={() => onUseVolume(volume)}>
                    <Plus size={16} />新建节点
                  </button>
                </li>
              ))}
            </ul>
          )}
      </section>

      <section className="ui-surface authorization-section" aria-labelledby="authorization-environment">
        <header>
          <div className="authorization-heading">
            <span className="authorization-disk-icon"><Cpu size={23} /></span>
            <div>
              <h2 id="authorization-environment">运行时环境</h2>
              <span>{environmentReport
                ? `上次检查：${new Date(environmentReport.checkedAt).toLocaleString()}`
                : '本机算法与媒体分析依赖'}</span>
            </div>
          </div>
          <div className="authorization-actions">
            <button type="button" className="secondary-button" disabled={environmentChecking || installing || environmentRunning}
              onClick={() => void checkEnvironment()}>
              {environmentChecking && <LoaderCircle size={16} className="spin" aria-hidden="true" />}
              {environmentChecking ? '检查中…' : '检查环境'}
            </button>
            {(canInstallEnvironment || installing || environmentRunning) && (
              <button type="button" className="primary-button" disabled={environmentChecking || installing || environmentRunning}
                onClick={() => void installEnvironment()}>
                {(installing || environmentRunning) && <LoaderCircle size={16} className="spin" aria-hidden="true" />}
                {installing || environmentRunning ? '安装中…' : '安装算法环境'}
              </button>
            )}
          </div>
        </header>
        {runtimeError && <WorkspaceState variant="inline" kind="error" title={runtimeError} />}
        {environmentRunning && <p className="runtime-environment-message" role="status">
          {environmentTask?.current || environmentTask?.phase || '正在安装…'}
        </p>}
        {environmentFailed && environmentReport?.checks.inference.state !== 'ready' && environmentTask?.error
          && <p className="authorization-error runtime-environment-message">{environmentTask.error}</p>}
        {!environmentReport && !environmentRunning && !environmentChecking && !runtimeError
          && <p className="runtime-environment-message">尚未检查</p>}
        {environmentReport && runtimeChecks.map(({ title, items }, index) => (
          <div className="runtime-environment-group" key={title}>
            <h3>{title}{index === 0 && <span>Chinese-CLIP ViT-B/16 · {runtime?.variant}</span>}</h3>
            <dl>
              {items.map(([key, label]) => {
                const { state, detail } = environmentReport.checks[key];
                const filesOnly = ['vision', 'text', 'tokenizer'].includes(key) && environmentReport.checks.inference.state !== 'ready';
                return (
                  <div className="runtime-environment-row" key={key}>
                    <dt>{label}</dt>
                    <dd><span className="status-chip" data-tone={state === 'ready' ? (filesOnly ? undefined : 'success') : state === 'skipped' ? undefined : 'error'}>
                      <i />{state === 'ready' && filesOnly ? '文件可读' : checkLabels[state]}
                    </span></dd>
                    <dd className="runtime-environment-detail">{detail}</dd>
                  </div>
                );
              })}
            </dl>
          </div>
        ))}
      </section>

      <dialog ref={dialogRef} className="authorization-dialog" aria-labelledby="authorization-confirm-title"
        onClose={() => setConfirmation(null)}>
        {confirmation && (
          <>
            <h3 id="authorization-confirm-title">{confirmation.action === 'remove' ? '移除本机授权？' : '重新授权百度网盘？'}</h3>
            <p>{confirmation.action === 'remove'
              ? 'Cubby 将移除本机保存的授权凭据。网盘文件不会被删除，如需撤销百度侧的授权，请在百度账号中操作。'
              : '请保留以下节点对应的授权目录，否则这些节点可能无法访问。'}</p>
            {confirmation.action === 'renew' && (
              <ul className="authorization-paths">
                {confirmation.item.nodes.map(({ id, path }) => <li key={id}><code>{path}</code></li>)}
              </ul>
            )}
            <div className="authorization-actions">
              <button type="button" className="ghost-button" autoFocus onClick={() => dialogRef.current?.close()}>取消</button>
              <button type="button" className={confirmation.action === 'remove' ? 'danger-button' : 'primary-button'} onClick={() => {
                dialogRef.current?.close();
                if (confirmation.action === 'remove') void remove(confirmation.item.id);
                else void authorize(confirmation.item);
              }}>{confirmation.action === 'remove' ? '移除授权' : '打开百度授权页'}</button>
            </div>
          </>
        )}
      </dialog>
    </div>
  );
}
