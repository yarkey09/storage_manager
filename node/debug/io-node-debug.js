(() => {
  const state = { nodes: [], selectedId: null, busy: false, baiduTest: null };
  const $ = (selector) => document.querySelector(selector);
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
  const symbols = { baidu: '☁', folder: '□' };
  const warningStates = new Set(['unauthorized', 'unconfigured', 'expired', 'offline']);
  const capabilityLabels = {
    list: '列出目录', stat: '读取元数据', mkdir: '创建目录',
    importFile: '导入文件', exportFile: '导出文件', quota: '容量信息',
    auth: '账号授权', watch: '目录监听', delete: '删除文件',
  };
  const stateLabels = {
    ready: '可用', offline: '离线', unconfigured: '未配置',
    unauthorized: '未授权', expired: '授权过期', error: '异常',
  };
  const kindLabels = { directory: '文件夹', file: '文件', other: '其他' };

  function stateTone(value) {
    if (value === 'ready') return 'ready';
    if (warningStates.has(value)) return 'warning';
    return value === 'error' ? 'error' : '';
  }

  function roleLabel(role, full = false) {
    const label = role === 'source' ? '输入' : role === 'sink' ? '输出' : '双向';
    return full ? `${label}节点` : label;
  }

  function fmtBytes(bytes) {
    const value = Number(bytes || 0);
    if (!value) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const index = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
    return `${(value / (1024 ** index)).toFixed(index ? 1 : 0)} ${units[index]}`;
  }

  function timeLabel(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { hour12: false });
  }

  function log(operation, payload, error = false) {
    const entry = document.createElement('div');
    entry.className = `log-entry${error ? ' is-error' : ''}`;
    entry.innerHTML = `<div class="log-meta"><strong>${esc(operation)}</strong><span>${new Date().toLocaleTimeString('zh-CN', { hour12: false })}</span></div>
      <pre>${esc(JSON.stringify(payload, null, 2))}</pre>`;
    $('#console-log').prepend(entry);
  }

  async function request(path, options) {
    const started = performance.now();
    const response = await fetch(path, {
      headers: options?.body ? { 'Content-Type': 'application/json' } : undefined,
      ...options,
    });
    const data = await response.json().catch(() => ({}));
    const meta = { status: response.status, durationMs: Math.round(performance.now() - started), data };
    log(`${options?.method || 'GET'} ${path}`, meta, !response.ok);
    if (!response.ok) throw new Error(data.message || `HTTP ${response.status}`);
    return data;
  }

  function renderNodeList() {
    $('#node-list').innerHTML = state.nodes.map((node) => `
      <button class="node-item ${node.id === state.selectedId ? 'is-active' : ''}" data-node-id="${esc(node.id)}" type="button">
        <span class="node-symbol">${symbols[node.type] || '◇'}</span>
        <span class="node-copy"><strong>${esc(node.name)}</strong><small>${esc(node.type)} / ${roleLabel(node.role)}</small></span>
        <i class="node-state-dot is-${stateTone(node.state)}" title="${esc(stateLabels[node.state] || node.state)}"></i>
      </button>`).join('');
  }

  function selectedNode() {
    return state.nodes.find((node) => node.id === state.selectedId) || null;
  }

  function detailItem(label, value, { mono = false } = {}) {
    return `<div><dt>${esc(label)}</dt><dd class="${mono ? 'is-mono' : ''}">${esc(value || '—')}</dd></div>`;
  }

  function renderNodeDetails(node) {
    const details = [
      detailItem('节点 ID', node.id, { mono: true }),
      detailItem('节点类型', node.type),
      detailItem('节点角色', roleLabel(node.role, true)),
      detailItem('当前状态', stateLabels[node.state] || node.state),
      detailItem(node.type === 'baidu' ? '远端根目录' : '根目录', node.root, { mono: true }),
    ];
    if (node.type === 'baidu') {
      details.push(
        detailItem('Provider 状态', node.providerState, { mono: true }),
        detailItem('AppKey', node.appKeyHint),
        detailItem('Token 到期', timeLabel(node.tokenExpiresAt)),
        detailItem('刷新令牌', node.hasRefreshToken ? '已保存' : '无'),
      );
    }
    $('#node-details').innerHTML = details.join('');
  }

  function renderBaiduPanel(node) {
    const panel = $('#baidu-panel');
    panel.hidden = node.type !== 'baidu';
    if (panel.hidden) return;
    const configured = Boolean(node.configured);
    const authorized = Boolean(node.authorized);
    $('#baidu-connection-label').textContent = configured
      ? (authorized ? '配置有效 / 已授权' : '已配置 / 等待授权')
      : '尚未保存应用配置';
    $('#baidu-app-key').placeholder = node.appKeyHint
      ? `当前 ${node.appKeyHint}；修改时输入完整 AppKey`
      : '百度开放平台 AppKey';
    if (document.activeElement !== $('#baidu-redirect-uri') && node.oauth?.redirectUri) {
      $('#baidu-redirect-uri').value = node.oauth.redirectUri;
    }
    $('#begin-baidu-auth').disabled = !configured;
    $('#complete-baidu-auth').disabled = !configured;
    $('#disconnect-baidu').disabled = !authorized;
    $('#test-baidu').disabled = !authorized;
    if (!state.baiduTest) {
      $('#baidu-test-title').textContent = authorized ? '已授权，等待验证' : '尚未测试';
      $('#baidu-test-detail').textContent = authorized
        ? '点击“测试连接”检查账号配额和已授权目录'
        : '保存配置并授权后执行真实 API 检查';
    }
  }

  function renderInspector() {
    const node = selectedNode();
    if (!node) return;
    $('#node-glyph').textContent = symbols[node.type] || '◇';
    $('#node-type').textContent = `${node.type.toUpperCase()} / ${roleLabel(node.role, true)} / ${node.id}`;
    $('#node-name').textContent = node.name;
    const badge = $('#node-state');
    badge.className = `state-badge is-${stateTone(node.state)}`;
    badge.querySelector('span').textContent = stateLabels[node.state] || node.state;
    $('#endpoint-label').textContent = `/api/io-nodes/${node.id}`;
    $('#path-input').value = node.root || '';
    renderNodeDetails(node);
    renderBaiduPanel(node);
    const names = ['list', 'stat', 'mkdir', 'importFile', 'exportFile', 'quota', 'auth', 'watch', 'delete'];
    $('#capability-grid').innerHTML = names.map((name) =>
      `<div class="capability ${node.capabilities?.[name] ? 'is-on' : ''}" title="${esc(name)}">${capabilityLabels[name]}</div>`).join('');
    document.querySelector('[data-command="status"]').disabled = false;
    document.querySelector('[data-command="list"]').disabled = !node.capabilities?.list;
    document.querySelector('[data-command="mkdir"]').disabled =
      !node.capabilities?.mkdir || node.type === 'baidu';
  }

  async function selectNode(id) {
    state.selectedId = id;
    state.baiduTest = null;
    renderNodeList();
    renderInspector();
    await getStatus();
    await listCurrent();
  }

  function renderEntries(result) {
    const entries = result.entries || [];
    $('#entry-summary').textContent = `${entries.length} 个项目 / ${result.path || '/'}`;
    $('#file-rows').innerHTML = entries.length ? entries.map((entry) => `
      <tr data-entry-path="${esc(entry.path || '')}" data-entry-kind="${esc(entry.kind)}">
        <td><span class="file-name"><i>${entry.kind === 'directory' ? '▰' : '·'}</i>${esc(entry.name)}</span></td>
        <td>${kindLabels[entry.kind] || esc(entry.kind)}</td>
        <td>${entry.kind === 'file' ? fmtBytes(entry.size) : '—'}</td>
        <td>${timeLabel(entry.modifiedAt)}</td>
      </tr>`).join('') : '<tr class="empty-row"><td colspan="4">目录为空</td></tr>';
  }

  async function withBusy(task, onError = null) {
    if (state.busy) return;
    state.busy = true;
    document.querySelectorAll('.command').forEach((button) => { button.disabled = true; });
    try {
      await task();
    } catch (error) {
      $('#entry-summary').textContent = error.message;
      if (onError) onError(error);
    } finally {
      state.busy = false;
      renderInspector();
    }
  }

  async function listCurrent() {
    const node = selectedNode();
    if (!node?.capabilities?.list) return;
    await withBusy(async () => {
      const path = $('#path-input').value.trim();
      renderEntries(await request(`/api/io-nodes/${encodeURIComponent(node.id)}/list?path=${encodeURIComponent(path)}`));
    });
  }

  async function getStatus() {
    const node = selectedNode();
    if (!node) return;
    await withBusy(async () => {
      const result = await request(`/api/io-nodes/${encodeURIComponent(node.id)}/status`);
      state.nodes = state.nodes.map((item) => item.id === node.id ? result : item);
      renderNodeList();
      renderInspector();
    });
  }

  function setBaiduTest(result = null, error = null) {
    state.baiduTest = result || { error: error?.message };
    if (error) {
      $('#baidu-test-title').textContent = '连接失败';
      $('#baidu-test-detail').textContent = error.message;
      return;
    }
    const quota = result.quota?.quota || {};
    const usage = Number(quota.total) > 0
      ? `${fmtBytes(quota.used)} / ${fmtBytes(quota.total)}`
      : '容量信息已读取';
    $('#baidu-test-title').textContent = '连接成功';
    $('#baidu-test-detail').textContent =
      `${usage} · 根目录 ${result.rootEntryCount} 个项目 · ${timeLabel(result.checkedAt)}`;
  }

  function updateSelectedNode(result) {
    state.nodes = state.nodes.map((node) => node.id === state.selectedId ? result : node);
    renderNodeList();
    renderInspector();
  }

  async function configureBaidu() {
    const node = selectedNode();
    if (node?.type !== 'baidu') return;
    const appKey = $('#baidu-app-key').value.trim();
    const secretKey = $('#baidu-secret-key').value.trim();
    const redirectUri = $('#baidu-redirect-uri').value.trim();
    if (!appKey || !secretKey || !redirectUri) {
      setBaiduTest(null, new Error('AppKey、SecretKey 和回调地址均不能为空'));
      return;
    }
    await withBusy(async () => {
      const result = await request(`/api/io-nodes/${encodeURIComponent(node.id)}/configure`, {
        method: 'POST',
        body: JSON.stringify({ appKey, secretKey, redirectUri }),
      });
      $('#baidu-app-key').value = '';
      $('#baidu-secret-key').value = '';
      state.baiduTest = null;
      updateSelectedNode(result);
      $('#baidu-test-title').textContent = '配置已保存';
      $('#baidu-test-detail').textContent = '下一步打开百度授权页并选择目录';
    }, (error) => setBaiduTest(null, error));
  }

  async function beginBaiduAuth() {
    const node = selectedNode();
    if (node?.type !== 'baidu') return;
    const authWindow = window.open('about:blank', 'cubby-baidu-oauth');
    if (authWindow) authWindow.opener = null;
    try {
      const result = await request(`/api/io-nodes/${encodeURIComponent(node.id)}/begin-auth`, {
        method: 'POST',
      });
      if (authWindow) authWindow.location.href = result.url;
      else throw new Error('浏览器阻止了授权页，请允许本站打开新窗口');
      $('#baidu-test-title').textContent = '等待授权回调';
      $('#baidu-test-detail').textContent = '将回调地址中的 code 与 state 填入下方';
    } catch (error) {
      authWindow?.close();
      setBaiduTest(null, error);
    }
  }

  async function completeBaiduAuth() {
    const node = selectedNode();
    const code = $('#baidu-auth-code').value.trim();
    const authState = $('#baidu-auth-state').value.trim();
    if (node?.type !== 'baidu' || !code || !authState) {
      setBaiduTest(null, new Error('请填写回调中的 code 与 state'));
      return;
    }
    await withBusy(async () => {
      const result = await request(`/api/io-nodes/${encodeURIComponent(node.id)}/complete-auth`, {
        method: 'POST',
        body: JSON.stringify({ code, state: authState }),
      });
      $('#baidu-auth-code').value = '';
      $('#baidu-auth-state').value = '';
      state.baiduTest = null;
      updateSelectedNode(result);
      $('#baidu-test-title').textContent = '授权完成';
      $('#baidu-test-detail').textContent = '现在可以测试真实连接';
    }, (error) => setBaiduTest(null, error));
  }

  async function disconnectBaidu() {
    const node = selectedNode();
    if (node?.type !== 'baidu') return;
    await withBusy(async () => {
      const result = await request(`/api/io-nodes/${encodeURIComponent(node.id)}/disconnect`, {
        method: 'POST',
      });
      state.baiduTest = null;
      updateSelectedNode(result);
      $('#baidu-test-title').textContent = '连接已断开';
      $('#baidu-test-detail').textContent = '应用配置仍保留，可重新授权';
    }, (error) => setBaiduTest(null, error));
  }

  async function testBaiduConnection() {
    const node = selectedNode();
    if (node?.type !== 'baidu') return;
    $('#baidu-test-title').textContent = '正在检查';
    $('#baidu-test-detail').textContent = '读取账号配额与已授权目录…';
    try {
      const result = await request(`/api/io-nodes/${encodeURIComponent(node.id)}/test`, {
        method: 'POST',
      });
      updateSelectedNode(result.status);
      setBaiduTest(result);
      renderEntries(await request(
        `/api/io-nodes/${encodeURIComponent(node.id)}/list?path=${encodeURIComponent(result.root)}`,
      ));
    } catch (error) {
      setBaiduTest(null, error);
    }
  }

  async function createDirectory(name) {
    const node = selectedNode();
    if (!node || node.type === 'baidu') return;
    await withBusy(async () => {
      await request(`/api/io-nodes/${encodeURIComponent(node.id)}/mkdir`, {
        method: 'POST',
        body: JSON.stringify({ parent: $('#path-input').value.trim(), name }),
      });
      const path = $('#path-input').value.trim();
      renderEntries(await request(`/api/io-nodes/${encodeURIComponent(node.id)}/list?path=${encodeURIComponent(path)}`));
    });
  }

  async function loadNodes() {
    try {
      const result = await request('/api/io-nodes');
      state.nodes = result.nodes;
      $('#service-state').textContent = '在线';
      $('#type-count').textContent = result.registryTypes.length;
      $('#type-list').textContent = result.registryTypes.join(' / ');
      $('#node-count').textContent = result.nodes.length;
      if (!state.selectedId || !state.nodes.some((node) => node.id === state.selectedId)) {
        state.selectedId = result.nodes[0]?.id || null;
      }
      renderNodeList();
      renderInspector();
      if (state.selectedId) await listCurrent();
    } catch (error) {
      $('#service-state').textContent = '离线';
      $('#node-list').innerHTML = `<div class="sandbox-note"><strong>服务异常</strong><p>${esc(error.message)}</p></div>`;
    }
  }

  $('#node-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-node-id]');
    if (button) selectNode(button.dataset.nodeId);
  });
  $('#refresh-all').addEventListener('click', loadNodes);
  $('#clear-path').addEventListener('click', () => { $('#path-input').value = ''; });
  $('#clear-log').addEventListener('click', () => { $('#console-log').replaceChildren(); });
  $('#path-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') listCurrent();
  });
  document.querySelector('[data-command="list"]').addEventListener('click', listCurrent);
  document.querySelector('[data-command="status"]').addEventListener('click', getStatus);
  document.querySelector('[data-command="mkdir"]').addEventListener('click', () => {
    $('#folder-name').value = '';
    $('#mkdir-dialog').showModal();
    $('#folder-name').focus();
  });
  $('#cancel-mkdir').addEventListener('click', () => $('#mkdir-dialog').close());
  $('#mkdir-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const name = $('#folder-name').value.trim();
    if (!name) return;
    $('#mkdir-dialog').close();
    createDirectory(name);
  });
  $('#baidu-config-form').addEventListener('submit', (event) => {
    event.preventDefault();
    configureBaidu();
  });
  $('#begin-baidu-auth').addEventListener('click', beginBaiduAuth);
  $('#complete-baidu-auth').addEventListener('click', completeBaiduAuth);
  $('#disconnect-baidu').addEventListener('click', disconnectBaidu);
  $('#test-baidu').addEventListener('click', testBaiduConnection);
  $('#file-rows').addEventListener('click', (event) => {
    const row = event.target.closest('[data-entry-path]');
    if (!row || row.dataset.entryKind !== 'directory') return;
    $('#path-input').value = row.dataset.entryPath;
    listCurrent();
  });
  loadNodes();
})();
