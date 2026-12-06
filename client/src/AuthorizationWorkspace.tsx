import { ExternalLink, HardDrive, KeyRound, Plus } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from './api';
import baiduLogo from './assets/baidu-netdisk.png';
import type { BaiduConnectionEntry, MountedVolume, StorageBinding } from './types';
import { WorkspaceState } from './workspace-ui';
import './authorization.css';

const stateLabels = {
  configured: '待授权', authorizing: '等待授权回调', authorized: '已授权', expired: '凭证已过期', error: '授权未完成',
};

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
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
  const [custom, setCustom] = useState(false);
  const [appName, setAppName] = useState('');
  const [appNameEdit, setAppNameEdit] = useState<{ id: string; value: string } | null>(null);
  const [appKey, setAppKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [fallbackLink, setFallbackLink] = useState<{ id: string; url: string } | null>(null);
  const [confirmation, setConfirmation] = useState<{ item: BaiduConnectionEntry; action: 'remove' | 'renew' } | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (confirmation && !dialogRef.current?.open) dialogRef.current?.showModal();
  }, [confirmation]);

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
        {(configError || config?.error) && <WorkspaceState variant="inline" kind="error" title={configError || config?.error || ''} />}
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
