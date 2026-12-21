/**
 * 81_cowork_mcp_cli_cron.js
 * MCP 配置中心 / CLI 自动发现 / Cron 速填助手
 * 统一导出：openMcpCenterSheet、openCliDiscoverySheet、openCronHelperSheet
 */
(function () {
  'use strict';

  // ===== 通用小工具 =====
  const qs = (sel, root) => (root || document).querySelector(sel);
  const qsa = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  // 聚焦兼容旧内核，并始终优先阻止浏览器自动滚动。
  function focusWithoutScroll(node) {
    if (!node || typeof node.focus !== 'function') return;
    try { node.focus({ preventScroll: true }); } catch (_) {
      try { node.focus(); } catch (_) {}
    }
  }

  // 同页重绘专用：使用 id、name、data 属性与最近卡片标识还原焦点。
  function renderFocusKey(node) {
    const data = Object.keys(node.dataset || {}).sort().map(key => [key, node.dataset[key]]);
    const context = node.closest('[data-cli-id], [data-mcp-id]');
    return JSON.stringify([
      node.tagName, node.id || '', node.name || '', node.type || '', node.placeholder || '', node.getAttribute('aria-label') || '', data,
      context ? [context.dataset.cliId || '', context.dataset.mcpId || ''] : [],
      data.length || context ? '' : node.textContent.trim()
    ]);
  }

  function captureSheetView(body, samePage) {
    if (!body || !samePage || typeof document === 'undefined') return null;
    const active = document.activeElement;
    const focus = active && body.contains(active) ? renderFocusKey(active) : null;
    return { scrollTop: body.scrollTop, focus };
  }

  function restoreSheetView(body, view) {
    if (!body || !view) return;
    // 首次打开没有快照，保持浏览器默认的顶部位置；显式定位表单仍可随后滚动。
    body.scrollTop = view.scrollTop;
    if (view.focus) {
      const candidates = qsa('button, input, select, textarea, summary, a[href], [tabindex]', body);
      const matches = candidates.filter(node => renderFocusKey(node) === view.focus);
      focusWithoutScroll(matches[0]);
    }
    body.scrollTop = view.scrollTop;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function btn(text, cls, onClick) {
    const b = el('button', cls || 'soft-btn', text);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  // 统一返回「扩展与自动化」的导航条；按钮刻意不带 soft-btn，避免干扰页面按钮选择器
  function makeBackBar(hintText) {
    const bar = el('nav', 'cowork-subhead');
    bar.setAttribute('aria-label', '扩展子面板导航');
    const back = el('button', 'cowork-back-btn', '← 返回扩展与自动化');
    back.type = 'button';
    back.addEventListener('click', () => {
      if (typeof openSettingsSheet === 'function') openSettingsSheet('cowork');
    });
    const hint = el('span', 'cowork-subhead-hint', hintText || '');
    bar.append(back, hint);
    return bar;
  }

  // 统一的「标签 + 控件」字段容器
  function makeField(labelText, control, wide = false) {
    const field = el('label', 'mcp-field' + (wide ? ' is-wide' : ''));
    field.appendChild(el('span', 'field-label', labelText));
    if (control) field.appendChild(control);
    return field;
  }

  // 骨架占位样式：模块内注入一次，固定加载态最小高度，消除窄白框突跳。
  function ensureSkeletonStyles() {
    if (qs('#coworkSkeletonStyles') || !document.head) return;
    const style = el('style', '', `
.cowork-skeleton-box{display:grid;gap:10px;min-height:220px;align-content:start;padding:16px;border:1px solid var(--line);border-radius:12px;background:var(--surface-soft)}
.cowork-skeleton-line{display:block;height:14px;border-radius:7px;background:color-mix(in srgb,var(--ink-3) 18%,transparent)}
.cowork-skeleton-line.is-wide{width:72%}
.cowork-skeleton-text{color:var(--ink-3);font-size:12.5px}
`);
    style.id = 'coworkSkeletonStyles';
    document.head.appendChild(style);
  }

  // 统一的三条柔和骨架条加载态 HTML（保留「加载中…」文字）。
  function skeletonBoxHtml(text) {
    return '<div class="cowork-skeleton-box">' +
      '<span class="cowork-skeleton-line"></span>' +
      '<span class="cowork-skeleton-line is-wide"></span>' +
      '<span class="cowork-skeleton-line"></span>' +
      '<span class="cowork-skeleton-text">' + text + '</span></div>';
  }

  // 统一的两列表单网格
  function makeFormGrid(cls) {
    return el('div', cls || 'mcp-form-grid');
  }

  function buildKvRows(container, keyLabel, valLabel, dataObj) {
    container.innerHTML = '';
    const addRow = (k, v) => {
      const row = el('div', 'kv-row');
      const ki = el('input', 'soft-input');
      ki.placeholder = keyLabel;
      ki.value = k || '';
      ki.style.fontSize = '16px';
      const vi = el('input', 'soft-input');
      vi.placeholder = valLabel;
      vi.value = v || '';
      vi.style.fontSize = '16px';
      const del = btn('删除', 'soft-btn is-sm is-danger danger', () => row.remove());
      row.append(ki, vi, del);
      container.appendChild(row);
    };
    if (dataObj) Object.entries(dataObj).forEach(([k, v]) => addRow(k, v));
    if (!container.children.length) addRow('', '');
    const add = btn('+ 添加一行', 'soft-btn is-sm kv-add-btn', () => addRow('', ''));
    container.appendChild(add);
    return () => {
      const obj = {};
      qsa('.kv-row', container).forEach((r) => {
        const [ki, vi] = qsa('input', r);
        if (ki.value.trim()) obj[ki.value.trim()] = vi.value;
      });
      return obj;
    };
  }

  function collectTargets(root) {
    return qsa('input[type="checkbox"][data-target]', root)
      .filter((c) => c.checked)
      .map((c) => c.dataset.target);
  }

  const MCP_TARGET_IDS = ['claude', 'codex', 'gemini', 'kimi', 'workbuddy'];
  const MCP_ALL_TARGET_IDS = ['agy', 'codex', 'droid', 'pi', 'claude', 'gemini', 'kimi', 'workbuddy'];
  const MCP_TARGET_LABELS = {
    agy: 'Antigravity', codex: 'Codex', droid: 'Droid', pi: 'Pi', claude: 'Claude',
    gemini: 'Gemini', kimi: 'Kimi', workbuddy: 'WorkBuddy'
  };
  const discoveredCliCache = { items: [], custom_clis: [], acp_registry: null };

  function setMcpButtonBusy(button, busy, pendingText) {
    if (!button) return;
    if (busy) {
      if (!button.dataset.mcpIdleText) button.dataset.mcpIdleText = button.textContent;
      button.disabled = true;
      button.textContent = pendingText || '处理中…';
    } else {
      button.disabled = false;
      button.textContent = button.dataset.mcpIdleText || button.textContent;
      delete button.dataset.mcpIdleText;
    }
  }

  function partitionMcpTargets(selectedTargets) {
    const currentState = typeof state === 'undefined' ? {} : state;
    const selected = new Set((Array.isArray(selectedTargets) ? selectedTargets : [])
      .map((id) => String(id).toLowerCase()));
    const knownClis = [
      ...(Array.isArray(currentState.engines) ? currentState.engines : []),
      ...[discoveredCliCache, currentState.cliDiscovery, currentState.cliDiscoveryCache, currentState.discoveredClis]
        .flatMap((cache) => [
          ...(Array.isArray(cache?.items) ? cache.items : []),
          ...(Array.isArray(cache?.custom_clis) ? cache.custom_clis : [])
        ])
    ];
    // 只有明确标记 installed === false 且未被当前服务勾选的目标才收起；旧 mock 缺字段时保持主区展示。
    const missingIds = new Set(knownClis
      .filter((cli) => cli && cli.installed === false)
      .map((cli) => String(cli.id || cli.name || '').toLowerCase()));
    const primary = [];
    const missing = [];
    MCP_TARGET_IDS.forEach((id) => {
      (selected.has(id) || !missingIds.has(id) ? primary : missing).push(id);
    });
    return { primary, missing };
  }

  // ===== 1. MCP 配置中心 =====
  async function openMcpCenterSheet(opts = {}) {
    ensureSkeletonStyles();
    openSheet('MCP 配置中心', skeletonBoxHtml('加载中…'), true);
    // 初始骨架直接内嵌扩展中心导航，切到 MCP 时不再闪断顶部 4 页签。
    const body = qs('#sheetBody');
    if (body && typeof window.renderExtensionsHubNav === 'function') {
      body.insertBefore(window.renderExtensionsHubNav('mcp', '统一维护 MCP 服务、在线市场模板与多端 CLI 同步'), body.firstChild);
    }
    const options = opts && typeof opts === 'object' ? opts : {};
    const ui = {
      subTab: options.subTab === 'market' ? 'market' : 'local',
      formOpen: Boolean(options.prefillServer), formEditing: false, formServer: options.prefillServer || null,
      targets: [], targetLabels: {}, syncResult: null
    };
    let servers = [], detectedList = [];

    function normalizeTargetCatalog(payload) {
      const raw = Array.isArray(payload) ? payload : (Array.isArray(payload?.targets) ? payload.targets : []);
      const valid = raw.filter(item => item && item.id).map(item => ({
        ...item, id: String(item.id).toLowerCase(), label: item.label || MCP_TARGET_LABELS[String(item.id).toLowerCase()] || item.id
      }));
      if (!valid.length) return [];
      // 真实接口返回八个目标；若个别版本漏项，用已知目标补齐但保留真实安装状态。
      const byId = new Map(valid.map(item => [item.id, item]));
      MCP_ALL_TARGET_IDS.forEach(id => {
        if (!byId.has(id)) byId.set(id, { id, label: MCP_TARGET_LABELS[id], installed: false });
      });
      return MCP_ALL_TARGET_IDS.map(id => byId.get(id)).filter(Boolean);
    }

    function fallbackTargetCatalog() {
      const { primary, missing } = partitionMcpTargets([]);
      return [...primary, ...missing].map(id => ({ id, label: MCP_TARGET_LABELS[id] || id, installed: !missing.includes(id) }));
    }

    function targetPartition(selectedTargets) {
      const selected = new Set((Array.isArray(selectedTargets) ? selectedTargets : []).map(id => String(id).toLowerCase()));
      if (ui.targets.length) {
        return {
          primary: ui.targets.filter(target => target.installed || selected.has(target.id)),
          missing: ui.targets.filter(target => !target.installed && !selected.has(target.id))
        };
      }
      const { primary, missing } = partitionMcpTargets(selectedTargets);
      return {
        primary: primary.map(id => ({ id, label: MCP_TARGET_LABELS[id] || id, installed: true })),
        missing: missing.map(id => ({ id, label: MCP_TARGET_LABELS[id] || id, installed: false }))
      };
    }

    function requiredText(fields, kind) {
      return (Array.isArray(fields) ? fields : []).filter(field => field && field.required !== false).map(field => {
        const name = typeof field === 'string' ? field : (field.name || field.key || '');
        const description = typeof field === 'string' ? '' : (field.description || '');
        return name + (description ? '（' + description + '）' : '') + (kind === '请求头' ? ' 请求头' : '');
      }).filter(Boolean).join('、');
    }

    function syncReceipt(data) {
      const out = el('div', 'sync-result');
      const results = Array.isArray(data?.results) ? data.results.filter(Boolean) : [];
      if (!results.length) out.appendChild(el('div', 'sync-line', data?.error ? String(data.error) : '没有需要同步的目标。'));
      results.forEach(result => {
        const line = el('div', 'sync-line');
        const target = result.target || result.cli || '';
        const accountCount = result.account_sync_count ?? (Array.isArray(result.synced_accounts) ? result.synced_accounts.length : null);
        const details = [];
        if (Array.isArray(result.synced_ids)) details.push('MCP ' + result.synced_ids.length);
        if (accountCount != null) details.push('Antigravity 账号 ' + accountCount);
        if (result.backup_path) details.push('备份 ' + result.backup_path);
        line.innerHTML = '<strong>' + escapeHtml(ui.targetLabels[String(target).toLowerCase()] || target) + '</strong>：' +
          (result.ok ? '成功' : '失败') + (details.length ? ' · ' + escapeHtml(details.join(' · ')) : '') +
          (result.error ? ' — ' + escapeHtml(result.error) : '');
        out.appendChild(line);
      });
      return out;
    }

    async function refresh() {
      // 托管列表、本机发现与目标状态并行加载；目标接口缺失时保留旧五目标行为。
      const [data, detected, targetData] = await Promise.all([
        apiFetch('/api/mcp/servers'),
        apiFetch('/api/mcp/detect').catch(() => ({})),
        apiFetch('/api/mcp/targets').catch(() => ({ targets: [] }))
      ]);
      servers = Array.isArray(data?.servers) ? data.servers.filter(Boolean) : [];
      ui.targetLabels = data?.target_labels && typeof data.target_labels === 'object' ? data.target_labels : {};
      const loadedTargets = normalizeTargetCatalog(targetData);
      ui.targets = loadedTargets.length ? loadedTargets : fallbackTargetCatalog();
      loadedTargets.forEach(target => { if (!ui.targetLabels[target.id]) ui.targetLabels[target.id] = target.label; });

      const grouped = detected?.cli && typeof detected.cli === 'object' ? detected.cli : detected;
      const byId = new Map();
      Object.entries(grouped && typeof grouped === 'object' ? grouped : {}).forEach(([cli, items]) => {
        (Array.isArray(items) ? items : []).filter(Boolean).forEach((item) => {
          const id = String(item.id || '').trim();
          if (!id) return;
          const existing = byId.get(id);
          if (!existing) {
            byId.set(id, { ...item, id, sources: [cli] });
            return;
          }
          if (!existing.sources.includes(cli)) existing.sources.push(cli);
          ['name', 'transport', 'command', 'args', 'url', 'description', 'source_path'].forEach((key) => {
            if ((existing[key] == null || existing[key] === '') && item[key] != null) existing[key] = item[key];
          });
          (Array.isArray(item.targets) ? item.targets : []).forEach((target) => {
            if (!existing.sources.includes(target)) existing.sources.push(target);
          });
        });
      });
      detectedList = Array.from(byId.values());
      render();
    }

    function renderSubtabs() {
      const tabs = el('div', 'mcp-subtabs');
      const definitions = [['local', '已配置与发现'], ['market', 'MCP 市场']];
      definitions.forEach(([id, label]) => {
        const active = ui.subTab === id;
        const tab = btn(label, 'caps' + (active ? ' is-active' : ''), () => {
          if (ui.subTab === id) return;
          ui.subTab = id;
          ui.formOpen = false;
          ui.formServer = null;
          render();
        });
        tab.dataset.mcpSubtab = id;
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-selected', active ? 'true' : 'false');
        tabs.appendChild(tab);
      });
      return tabs;
    }

    function renderMarket() {
      const host = el('div', 'mcp-market-panel');
      body.appendChild(host);
      if (window.ExtensionsHub && typeof window.ExtensionsHub.renderMcpMarketPanel === 'function') {
        void window.ExtensionsHub.renderMcpMarketPanel(host, {
          onInstallToForm(prefillServer) {
            ui.subTab = 'local';
            ui.formOpen = true;
            ui.formEditing = false;
            ui.formServer = prefillServer;
            render();
            const form = qs('.form-wrap', body);
            if (form && typeof form.scrollIntoView === 'function') form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          },
          onInstalled() { void refresh(); }
        });
      } else {
        host.appendChild(el('div', 'empty-tip', '扩展中心模块尚未加载，请刷新页面后重试。'));
      }
    }

    function renderLocal() {
      if (ui.formOpen) { renderEditForm(); return; }
      const top = el('div', 'section-toolbar');
      top.append(
        btn('探测并导入本机 MCP' + (detectedList.length ? '（发现 ' + detectedList.length + '）' : ''), 'solid-btn', async () => {
          showToast('正在探测…');
          try {
            const result = await apiFetch('/api/mcp/import-detected', { method: 'POST' }) || {};
            showToast('导入完成：导入 ' + (result.imported ?? 0) + '，跳过 ' + (result.skipped ?? 0));
          } catch (e) { showToast('探测导入失败'); }
          await refresh();
        }),
        btn('新建 MCP', 'soft-btn', () => showEditForm()),
        btn('刷新发现', 'soft-btn', async () => { await refresh(); showToast('本机发现已刷新'); }),
        btn('同步全部到 CLI', 'soft-btn', async () => {
          setMcpButtonBusy(button, true, '同步中…');
          try {
            const data = await apiFetch('/api/mcp/sync', { method: 'POST', body: JSON.stringify({}) }) || {};
            ui.syncResult = syncReceipt(data);
            showToast('MCP 同步完成');
            render();
          } catch (e) { showToast('MCP 同步失败'); }
          finally { setMcpButtonBusy(button, false); }
        })
      );
      // 闭包按钮在同步结束后恢复原文，即使页面已重绘也不影响原节点。
      const button = top.lastElementChild;
      body.appendChild(top);
      if (ui.syncResult) body.appendChild(ui.syncResult);

      const hostedIds = new Set(servers.map(sv => String(sv.id)));
      if (servers.length) {
        body.appendChild(el('div', 'mcp-section-title', '已托管 MCP（' + servers.length + '）'));
        const list = el('div', 'card-list');
        servers.forEach((sv) => {
          const card = el('div', 'card');
          const head = el('div', 'card-head');
          head.innerHTML = `<strong>${escapeHtml(sv.name || sv.id)}</strong>` +
            `<span class="badge">${escapeHtml(sv.transport || '')}</span>`;
          const targets = Array.isArray(sv.targets) ? sv.targets : (sv.target_cli ? [sv.target_cli] : []);
          targets.filter(Boolean).forEach((target) => head.appendChild(el('span', 'badge', ui.targetLabels[String(target).toLowerCase()] || target)));
          card.appendChild(head);
          const summary = [sv.command || '', ...(Array.isArray(sv.args) ? sv.args : [])].filter(Boolean).join(' ') || sv.url || '';
          if (summary) card.appendChild(el('div', 'card-sub mono', summary));
          if (sv.description) card.appendChild(el('div', 'card-sub', sv.description));
          const actions = el('div', 'card-actions');
          const toggle = btn(sv.enabled ? '已启用' : '已停用', sv.enabled ? 'solid-btn is-sm small' : 'soft-btn is-sm small', async () => {
            await apiFetch(`/api/mcp/servers/${encodeURIComponent(sv.id)}/toggle`, { method: 'POST' });
            await refresh();
          });
          toggle.dataset.mcpAction = 'toggle';
          toggle.dataset.mcpId = String(sv.id);
          const edit = btn('编辑', 'soft-btn is-sm small', () => showEditForm(sv));
          edit.dataset.mcpAction = 'edit';
          edit.dataset.mcpId = String(sv.id);
          const del = btn('删除', 'soft-btn is-sm small is-danger danger', async () => {
            if (!confirm(`确认删除「${sv.name || sv.id}」？`)) return;
            await apiFetch(`/api/mcp/servers/${encodeURIComponent(sv.id)}`, { method: 'DELETE' });
            await refresh();
          });
          del.dataset.mcpAction = 'delete';
          del.dataset.mcpId = String(sv.id);
          actions.append(toggle, edit, del);
          card.appendChild(actions);
          list.appendChild(card);
        });
        body.appendChild(list);
      }

      if (detectedList.length) {
        body.appendChild(el('div', 'mcp-section-title', '本机自动发现（' + detectedList.length + '）'));
        const detectedCards = el('div', 'card-list');
        detectedList.forEach((item) => {
          const imported = hostedIds.has(item.id);
          const card = el('div', 'card is-detected mcp-detected-card');
          const head = el('div', 'card-head');
          // 名称与 ID（去空白后）相同时不再左右重复展示 mono ID，仅不同时输出辅助标识。
          const displayName = String(item.name || item.id || '').trim();
          const displayId = String(item.id || '').trim();
          const showAuxId = displayId && displayName !== displayId;
          head.innerHTML = `<strong>${escapeHtml(displayName)}</strong>` +
            (showAuxId ? `<span class="mono">${escapeHtml(displayId)}</span>` : '') +
            `<span class="badge">${escapeHtml(item.transport || '')}</span>`;
          item.sources.forEach((source) => head.appendChild(el('span', 'badge is-source', source)));
          if (imported) head.appendChild(el('span', 'badge is-imported', '已导入'));
          card.appendChild(head);
          const summary = [item.command || '', ...(Array.isArray(item.args) ? item.args : [])].filter(Boolean).join(' ') || item.url || '';
          if (summary) card.appendChild(el('div', 'card-sub mono', summary));
          if (item.description) card.appendChild(el('div', 'card-sub', item.description));
          if (item.source_path) card.appendChild(el('div', 'card-sub mono', item.source_path));
          if (!imported) {
            const actions = el('div', 'card-actions');
            const importButton = btn('导入托管', 'soft-btn is-sm', async () => {
              const validIds = new Set((ui.targets.length ? ui.targets.map(target => target.id) : MCP_ALL_TARGET_IDS));
              const payload = { ...item, enabled: item.enabled !== false,
                targets: item.sources.filter(source => validIds.has(String(source).toLowerCase())) };
              delete payload.sources;
              await apiFetch('/api/mcp/servers', { method: 'POST', body: JSON.stringify(payload) });
              showToast('已导入「' + (item.name || item.id) + '」');
              await refresh();
            });
            importButton.dataset.mcpAction = 'import';
            importButton.dataset.mcpId = String(item.id);
            actions.appendChild(importButton);
            card.appendChild(actions);
          }
          detectedCards.appendChild(card);
        });
        body.appendChild(detectedCards);
      }

      if (!servers.length && !detectedList.length) {
        body.appendChild(el('div', 'empty-tip', '暂无已托管 MCP，也未在本机 CLI 配置中发现 MCP。可点击「刷新发现」重试或「新建 MCP」。'));
      }
    }

    function showEditForm(sv, prefillServer) {
      ui.formOpen = true;
      ui.formEditing = Boolean(sv);
      ui.formServer = prefillServer || sv || {};
      ui.syncResult = null;
      render();
    }

    function renderEditForm() {
      const source = ui.formServer || {};
      const sv = ui.formEditing ? source : {};
      const prefill = ui.formEditing ? {} : source;
      const wrap = el('form', 'form-wrap');
      wrap.id = 'mcpServerForm';
      wrap.onsubmit = event => event.preventDefault();
      const required = [requiredText(prefill.required_env, '环境变量'), requiredText(prefill.required_headers, '请求头')].filter(Boolean);
      if (required.length) {
        const hint = el('div', 'ext-prefill-hint');
        hint.textContent = '市场模板需要补填必填项：' + required.join('；');
        wrap.appendChild(hint);
      }
      wrap.appendChild(el('h4', '', ui.formEditing ? '编辑 MCP' : '新建 MCP'));

      const idI = el('input', 'soft-input');
      idI.placeholder = '输入唯一标识';
      idI.value = source.id || '';
      idI.style.fontSize = '16px';
      const nameI = el('input', 'soft-input');
      nameI.placeholder = '显示名称';
      nameI.value = source.name || '';
      nameI.style.fontSize = '16px';
      const descI = el('input', 'soft-input');
      descI.placeholder = '用途说明（可选）';
      descI.value = source.description || '';
      descI.style.fontSize = '16px';
      const transI = el('select', 'soft-input');
      transI.style.fontSize = '16px';
      ['stdio', 'sse', 'http'].forEach((transport) => {
        const option = el('option', '', transport);
        option.value = transport;
        if ((source.transport || 'stdio') === transport) option.selected = true;
        transI.appendChild(option);
      });
      const cmdI = el('input', 'soft-input');
      cmdI.placeholder = '输入启动命令（stdio 模式）';
      cmdI.value = source.command || '';
      cmdI.style.fontSize = '16px';
      const argsI = el('textarea', 'soft-input mcp-args-input');
      argsI.rows = 2;
      argsI.placeholder = '输入启动参数（每行一个或空格分隔）';
      argsI.value = Array.isArray(source.args) ? source.args.join('\n') : (source.args || '');
      argsI.style.fontSize = '16px';
      const urlI = el('input', 'soft-input');
      urlI.placeholder = 'URL（sse/http 时填写）';
      urlI.value = source.url || '';
      urlI.style.fontSize = '16px';

      const fieldGrid = makeFormGrid('mcp-form-grid');
      fieldGrid.append(
        makeField('ID', idI), makeField('名称', nameI), makeField('用途说明', descI, true),
        makeField('传输协议', transI), makeField('命令', cmdI),
        makeField('参数', argsI, true), makeField('URL', urlI, true)
      );

      const envWrap = el('div', 'kv-wrap');
      const getEnv = buildKvRows(envWrap, '变量名', '变量值', source.env || null);
      const envBlock = el('div', 'mcp-block');
      envBlock.append(el('div', 'field-label', '环境变量'), envWrap);
      const headersWrap = el('div', 'kv-wrap');
      const getHeaders = buildKvRows(headersWrap, '请求头名称', '请求头值', source.headers || null);
      const headersBlock = el('div', 'mcp-block');
      headersBlock.append(el('div', 'field-label', '请求头（sse/http）'), headersWrap);

      const targetsWrap = el('div', 'mcp-targets');
      const configuredTargets = Array.isArray(source.targets) ? source.targets : [];
      const { primary, missing } = targetPartition(configuredTargets);
      const appendTarget = (container, target) => {
        const label = el('label', 'chip-label');
        const checkbox = el('input', '');
        checkbox.type = 'checkbox';
        checkbox.dataset.target = target.id;
        checkbox.style.fontSize = '16px';
        checkbox.checked = configuredTargets.map(String).includes(target.id);
        label.append(checkbox, ' ' + (target.label || target.id));
        container.appendChild(label);
      };
      const primaryWrap = el('div', 'checkbox-group');
      primary.forEach(target => appendTarget(primaryWrap, target));
      targetsWrap.appendChild(primaryWrap);
      if (missing.length) {
        const fold = el('details', 'cli-missing-fold mcp-missing-targets');
        fold.open = false;
        fold.appendChild(el('summary', '', `未安装 CLI（${missing.length}）`));
        const missingWrap = el('div', 'checkbox-group');
        missing.forEach(target => appendTarget(missingWrap, target));
        fold.appendChild(missingWrap);
        targetsWrap.appendChild(fold);
      }
      const targetsBlock = el('div', 'mcp-block');
      targetsBlock.append(el('div', 'field-label', '目标 CLI'), targetsWrap);

      const buildPayload = () => ({
        id: idI.value.trim(), name: nameI.value.trim(), description: descI.value.trim(),
        transport: transI.value, command: cmdI.value.trim() || undefined,
        args: String(argsI.value || '').split(/\r?\n|\s+/).map(arg => arg.trim()).filter(Boolean),
        url: urlI.value.trim() || undefined, env: getEnv(), headers: getHeaders(),
        targets: collectTargets(targetsWrap)
      });

      const dryBtn = btn('试跑预览 (dry_run)', 'soft-btn', async () => {
        const payload = buildPayload();
        payload.dry_run = true;
        payload.probe = true;
        showToast('试跑中…');
        try {
          const data = (await apiFetch('/api/mcp/servers', { method: 'POST', body: JSON.stringify(payload) })) || {};
          const probe = data.probe_result || data.probe;
          const probeText = probe && typeof probe === 'object' ? (probe.message || probe.error || JSON.stringify(probe)) : probe;
          showToast(data.ok === false ? ('试跑失败：' + (data.error || '未知')) :
            ('试跑成功' + (probeText ? '：' + probeText : (payload.transport === 'http' || payload.transport === 'sse' ? '，连通探测完成' : ''))));
        } catch (e) { showToast('试跑失败：' + (e.message || '未知')); }
      });
      const saveBtn = btn('保存', 'solid-btn', async () => {
        const payload = buildPayload();
        const url = ui.formEditing ? `/api/mcp/servers/${encodeURIComponent(source.id)}` : '/api/mcp/servers';
        const method = ui.formEditing ? 'PUT' : 'POST';
        await apiFetch(url, { method, body: JSON.stringify(payload) });
        ui.formOpen = false;
        ui.formServer = null;
        showToast('保存成功');
        await refresh();
      });
      const cancelBtn = btn('取消', 'soft-btn', () => {
        ui.formOpen = false; ui.formServer = null; render();
      });
      const syncBtn = btn('同步到各 CLI', 'solid-btn', async () => {
        showToast('同步中…');
        try {
          const data = (await apiFetch('/api/mcp/sync', { method: 'POST', body: JSON.stringify({}) })) || {};
          ui.syncResult = syncReceipt(data);
          body.appendChild(ui.syncResult);
          showToast('同步完成');
        } catch (e) { showToast('同步失败'); }
      });

      // 空占位与四枚按钮保持相邻兄弟，兼容既有表单选择器。
      const actionRow = el('div', 'mcp-action-row');
      actionRow.append(el('div', 'form-actions', ''), dryBtn, saveBtn, cancelBtn, syncBtn);
      wrap.append(fieldGrid, envBlock, headersBlock, targetsBlock, actionRow);
      body.appendChild(wrap);
    }

    function render() {
      // 仅本页已有内容时保存视图；首次打开或从其他设置页进入仍从顶部开始。
      const view = captureSheetView(body, Boolean(qs('.mcp-subtabs', body)));
      body.innerHTML = '';
      if (typeof window.renderExtensionsHubNav === 'function') {
        body.appendChild(window.renderExtensionsHubNav('mcp', '统一维护 MCP 服务、在线市场模板与多端 CLI 同步'));
      } else {
        body.appendChild(makeBackBar('集中维护传输方式、环境变量与目标 CLI'));
      }
      const subtabs = renderSubtabs();
      body.appendChild(subtabs);
      if (ui.subTab === 'market') renderMarket();
      else {
        renderLocal();
        const actions = Array.from(body.children).find(node => node.classList.contains('section-toolbar'));
        if (actions) {
          const toolbar = el('div', 'mcp-toolbar');
          body.insertBefore(toolbar, subtabs);
          toolbar.append(subtabs, actions);
        }
      }
      restoreSheetView(body, view);
    }

    await refresh();
  }

  // 目录项与 bootstrap 的扩展引擎共用同一份启用状态，切换后无需整页刷新。
  function discoveryRows(discovery) {
    return [
      ...(Array.isArray(discovery?.items) ? discovery.items : []),
      ...(Array.isArray(discovery?.custom_clis) ? discovery.custom_clis : [])
    ].filter((row) => row && typeof row === 'object');
  }

  function syncDiscoveredEngines(discovery) {
    state.discoveredEngines = discoveryRows(discovery)
      .filter((row) => row.tier !== 'core' && row.enabled !== false && row.installed !== false)
      .map((row) => ({
        engine_id: 'ext:' + String(row.engine_id || row.id || '').replace(/^ext:/, ''),
        id: String(row.engine_id || row.id || '').replace(/^ext:/, ''),
        name: row.name || row.id || '',
        vendor: row.vendor || '自定义 CLI',
        binary: row.binary_path || row.binary || '',
        protocol: row.protocol || (row.acp ? 'acp' : 'headless'),
        headless_args: Array.isArray(row.headless_args) ? row.headless_args : [],
        acp_args: Array.isArray(row.acp_args) ? row.acp_args : [],
        default_exit: row.default_exit || 'auto',
        custom: row.source === 'custom' || row.tier === 'custom' || row.custom === true,
        // 保留启用状态与真实登录态元数据，避免设置页与登录终端读到旧状态。
        enabled: row.enabled !== false,
        logged_in: row.logged_in === true,
        auth_detail: typeof row.auth_detail === 'string' ? row.auth_detail : '',
        login_cmd: typeof row.login_cmd === 'string' ? row.login_cmd : '',
        version: row.version || row.registry_version || '',
        ...(Array.isArray(row.models) ? {models: row.models} : {}),
        ...(Array.isArray(row.preset_models) ? {preset_models: row.preset_models} : {}),
        ...(row.default_model ? {default_model: row.default_model} : {}),
        ...(Array.isArray(row.efforts) ? {efforts: row.efforts} : {})
      }))
      .filter((row) => row.id);
  }

  // 东八区目录时间统一显示为 MM-DD HH:mm，UTC+8 由状态条标签注明。
  function formatAcpSyncTime(timestamp) {
    const seconds = Number(timestamp);
    if (!Number.isFinite(seconds) || seconds <= 0) return '尚未同步';
    const date = new Date(seconds * 1000);
    if (Number.isNaN(date.getTime())) return '尚未同步';
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(date);
    const value = type => parts.find((part) => part.type === type)?.value || '';
    return `${value('month')}-${value('day')} ${value('hour')}:${value('minute')}`;
  }

  // ===== 2. CLI / ACP 自动发现 =====
  async function openCliDiscoverySheet() {
    ensureSkeletonStyles();
    openSheet('CLI / ACP 自动发现', skeletonBoxHtml('加载中…'), true);
    const body = qs('#sheetBody');
    let currentBuiltin = {}, currentDiscovery = {items: [], custom_clis: []};

    const applyDiscovery = (discovery) => {
      currentDiscovery = {...(discovery && typeof discovery === 'object' ? discovery : {})};
      // 旧版 mock 只有 cores/extras，不能补出空 items 掩盖其真实结构。
      if (Array.isArray(currentDiscovery.items)) currentDiscovery.items = currentDiscovery.items.filter(Boolean);
      else delete currentDiscovery.items;
      if (Array.isArray(currentDiscovery.custom_clis)) currentDiscovery.custom_clis = currentDiscovery.custom_clis.filter(Boolean);
      else delete currentDiscovery.custom_clis;
      discoveredCliCache.items = Array.isArray(currentDiscovery.items) ? currentDiscovery.items : [];
      discoveredCliCache.custom_clis = Array.isArray(currentDiscovery.custom_clis) ? currentDiscovery.custom_clis : [];
      discoveredCliCache.acp_registry = currentDiscovery.acp_registry || null;
      syncDiscoveredEngines(currentDiscovery);
      return currentDiscovery;
    };

    const refreshExtensionState = async () => {
      // 先同步内存与已打开的选模浮层，再拉取完整引导数据刷新其他依赖。
      if (typeof isCoworkEngine === 'function' && isCoworkEngine(state.selectedEngine)
          && !coworkEngineSpecs().some((row) => row.id === state.selectedEngine)) {
        restoreComposerChoice(state.selectedEngine, state.selectedModel, state.selectedEffort);
      }
      if (typeof syncControlsUI === 'function') syncControlsUI();
      if (typeof modelMenu !== 'undefined' && modelMenu && typeof openModelSheet === 'function') {
        openModelSheet(modelMenu.engId, false, modelMenu.tab || 'main');
      }
      if (typeof loadBootstrap === 'function') await loadBootstrap();
    };

    const refresh = async (force) => {
      const [builtinRes, discRes] = await Promise.all([
        apiFetch('/api/builtin-agent'),
        apiFetch('/api/cli-discovery' + (force ? '?force=1' : ''))
      ]);
      currentBuiltin = builtinRes || {};
      render(currentBuiltin, applyDiscovery(discRes));
    };

    const render = (builtin, discovery) => {
      // 页面根卡片存在才视为同页刷新；首次从外部打开保持 scrollTop = 0。
      const view = captureSheetView(body, Boolean(qs('#cliDiscoveryCard', body)));
      body.innerHTML = '';
      body.appendChild(makeBackBar('管理零配置内置 Agent 与本机已安装 CLI'));

      // 零配置内置默认 Agent
      const builtinCard = el('div', 'card');
      builtinCard.innerHTML = '<h4>零配置内置默认 Agent</h4>';
      const builtinReady = Boolean(builtin.configured || builtin.enabled);
      const status = el('div', 'status-line', '当前状态：' + (builtinReady ? '已启用' : '未启用') +
        (builtin.model ? ' / 模型：' + builtin.model : ''));
      builtinCard.appendChild(status);

      const presetWrap = el('div', 'chip-group');
      const fallbackPresets = [
        { k: 'openai', n: 'OpenAI' },
        { k: 'deepseek', n: 'DeepSeek' },
        { k: 'openrouter', n: 'OpenRouter' },
        { k: 'anthropic_compat', n: 'Anthropic' },
        { k: 'siliconflow', n: '硅基流动' },
        { k: 'gemini_openai', n: 'Gemini' },
        { k: 'moonshot', n: 'Moonshot' },
        { k: 'zhipu', n: '智谱 GLM' }
      ];
      const presets = Array.isArray(builtin.presets) && builtin.presets.length
        ? builtin.presets.map((p) => ({ k: p.id, n: p.name }))
        : fallbackPresets;
      let selectedPreset = builtin.preset_id || builtin.provider || '';
      presets.forEach((p) => {
        const chip = btn(p.n, selectedPreset === p.k ? 'solid-btn chip' : 'soft-btn chip', () => {
          selectedPreset = p.k;
          qsa('.chip', presetWrap).forEach((c) => c.className = 'soft-btn chip');
          chip.className = 'solid-btn chip';
        });
        presetWrap.appendChild(chip);
      });
      builtinCard.appendChild(presetWrap);

      const keyI = el('input', 'soft-input');
      keyI.placeholder = 'API Key（留空则仅更新模型）';
      keyI.type = 'password';
      keyI.style.fontSize = '16px';
      const modelI = el('input', 'soft-input');
      modelI.placeholder = '输入模型名（可选）';
      modelI.value = builtin.model || '';
      modelI.style.fontSize = '16px';
      const baseI = el('input', 'soft-input');
      baseI.placeholder = 'Base URL（可选）';
      baseI.value = builtin.base_url || '';
      baseI.style.fontSize = '16px';

      const saveBuiltin = btn('保存并启用', 'solid-btn', async () => {
        const presetId = selectedPreset || 'openai';
        const payload = { preset_id: presetId, provider: presetId };
        if (keyI.value.trim()) payload.api_key = keyI.value.trim();
        if (modelI.value.trim()) payload.model = modelI.value.trim();
        if (baseI.value.trim()) payload.base_url = baseI.value.trim();
        await apiFetch('/api/builtin-agent', { method: 'POST', body: JSON.stringify(payload) });
        showToast('已保存');
        await refresh();
        if (typeof loadBootstrap === 'function') await loadBootstrap();
      });

      const builtinGrid = makeFormGrid('cli-builtin-grid');
      const baseRow = el('div', 'cli-builtin-inline');
      baseRow.append(makeField('Base URL', baseI), saveBuiltin);
      builtinGrid.append(
        makeField('API Key', keyI),
        makeField('模型', modelI),
        baseRow
      );
      builtinCard.appendChild(builtinGrid);
      body.appendChild(builtinCard);

      // 两层 CLI / ACP 自动发现：默认只展开已安装项，未安装目录仍沿用原折叠契约。
      const discCard = el('div', 'card');
      discCard.id = 'cliDiscoveryCard';
      discCard.innerHTML = '<h4>两层 CLI / ACP 自动发现</h4>';
      const topBar = el('div', 'section-toolbar cli-discovery-toolbar');
      const syncRegistryBtn = btn('', 'soft-btn cli-sync-registry', async () => {
        syncRegistryBtn.disabled = true;
        syncRegistryBtn.setAttribute('aria-busy', 'true');
        try {
          const result = await apiFetch('/api/cli-discovery/sync-registry', {method: 'POST', body: JSON.stringify({})});
          if (result?.ok === false) throw new Error(result.error || result.message || '服务端未完成同步');
          if (result?.scan && typeof result.scan === 'object') render(currentBuiltin, applyDiscovery(result.scan));
          else await refresh();
          await refreshExtensionState();
          showToast('官方 ACP 目录已同步');
        } catch (error) {
          showToast('同步官方 ACP 目录失败：' + (error?.message || '未知错误'), 3500);
        } finally {
          syncRegistryBtn.disabled = false;
          syncRegistryBtn.setAttribute('aria-busy', 'false');
        }
      });
      syncRegistryBtn.id = 'cliSyncRegistry';
      syncRegistryBtn.type = 'button';
      const syncSpinner = el('span', 'cli-sync-spinner');
      syncSpinner.setAttribute('aria-hidden', 'true');
      const syncLabel = el('span', '', '同步官方 ACP 目录');
      syncRegistryBtn.append(syncSpinner, syncLabel);
      topBar.append(
        btn('重新扫描', 'soft-btn', async () => {
          try { await refresh(true); await refreshExtensionState(); showToast('本机发现已刷新'); }
          catch (error) { showToast('重新扫描失败：' + (error?.message || '未知错误')); }
        }),
        btn('登记自定义 CLI', 'soft-btn', () => showCustomForm()),
        syncRegistryBtn
      );
      discCard.appendChild(topBar);

      const registry = discovery.acp_registry && typeof discovery.acp_registry === 'object' ? discovery.acp_registry : null;
      if (registry) {
        const registryBar = el('div', 'cli-registry-status');
        registryBar.id = 'cliRegistryStatus';
        registryBar.setAttribute('role', 'status');
        const stats = [
          ['总扩展数', registry.total_count],
          ['本机已装', registry.installed_acp_count],
          ['宿主架构', registry.host_arch],
          [registry.using_snapshot ? '目录来源' : '同步(UTC+8)', registry.using_snapshot ? '内置快照' : formatAcpSyncTime(registry.synced_at)]
        ];
        stats.forEach(([label, value]) => {
          const stat = el('span', 'cli-registry-stat');
          stat.append(el('span', 'cli-registry-label', label), el('strong', '', value === null || value === undefined || value === '' ? '—' : String(value)));
          registryBar.appendChild(stat);
        });
        discCard.appendChild(registryBar);
      }

      const controls = el('div', 'cli-discovery-controls');
      const search = el('input', 'soft-input cli-discovery-search');
      search.id = 'cliDiscoverySearch';
      search.type = 'search';
      search.autocomplete = 'off';
      search.placeholder = '搜索名称、厂商或安装命令';
      search.setAttribute('aria-label', '搜索外部 CLI');
      const filters = el('div', 'cli-discovery-filters');
      filters.setAttribute('role', 'group');
      filters.setAttribute('aria-label', '筛选外部 CLI');
      const filterDefs = [['all', '全部'], ['installed', '已安装'], ['acp', '官方 ACP'], ['custom', '自定义']];
      let activeFilter = 'all';
      controls.append(search, filters);
      discCard.appendChild(controls);

      const list = el('div', 'cli-list');
      list.id = 'cliDiscoveryList';
      discCard.appendChild(list);
      const hasRealSchema = Array.isArray(discovery.items);
      const allItems = hasRealSchema ? discoveryRows(discovery)
        : [...(Array.isArray(discovery.cores) ? discovery.cores : []), ...(Array.isArray(discovery.extras) ? discovery.extras : [])];

      const renderCliRow = (c, isLegacyMock) => {
        const row = el('div', 'cli-row cli-discovery-row');
        row.dataset.cliId = String(c.id || c.name || '');
        const info = el('span', 'cli-info');
        const isCore = c.tier === 'core';
        const isAcp = c.source === 'acp_registry' || String(c.protocol || '').toLowerCase() === 'acp' || c.acp === true;
        const isCustom = Boolean(c.custom || c.tier === 'custom' || c.source === 'custom');
        const protocol = isAcp ? 'ACP' : 'Headless';
        info.innerHTML = `<strong>${escapeHtml(c.name || c.id || '')}</strong>` +
          ` <span class="badge cli-protocol-badge${isAcp ? ' acp' : ''}">${protocol}</span>` +
          `${isCore ? ' <span class="badge">核心</span>' : ''}` +
          `${isCustom ? ' <span class="badge custom">自定义</span>' : ''}`;
        const badges = el('span', 'cli-badges');
        const latestVersion = c.registry_version === null || c.registry_version === undefined || c.registry_version === '' ? '—' : String(c.registry_version);
        badges.appendChild(el('span', 'badge cli-version-badge',
          `最新 ${escapeHtml(latestVersion)} · 本机 ${c.version ? escapeHtml(String(c.version)) : '未探测'}`));
        if (c.arm64_compatible === false) badges.appendChild(el('span', 'badge cli-arm64-badge is-warn', '不支持 ARM64'));
        else if (c.arm64_compatible === true) badges.appendChild(el('span', 'badge cli-arm64-badge is-ok', 'ARM64 兼容'));
        if (c.host_compatible === false) badges.appendChild(el('span', 'badge cli-arm64-badge is-warn', '当前架构不兼容'));
        info.appendChild(badges);
        if (c.description) info.appendChild(el('div', 'cli-description', c.description));
        const actions = el('span', 'cli-actions');
        if (!isLegacyMock && isCore) {
          actions.appendChild(el('span', 'subtle-tag is-ok', '已自动接入'));
        } else if (!isLegacyMock && c.installed === false) {
          actions.appendChild(el('span', 'subtle-tag', '未安装'));
        } else {
          const toggle = btn(c.enabled ? '已启用' : '已停用', c.enabled ? 'solid-btn is-sm small' : 'soft-btn is-sm small', async () => {
            toggle.disabled = true;
            try {
              const cliId = c.id || c.name;
              await apiFetch(`/api/cli-discovery/toggle`, {
                method: 'POST',
                body: JSON.stringify({ cli_id: cliId, name: c.name, enabled: !c.enabled })
              });
              await refresh();
              await refreshExtensionState();
              // 启停成功后同步刷新外部 CLI 账号数据并重绘可能打开的设置弹窗。
              if (typeof refreshAuthAccounts === 'function') refreshAuthAccounts('ext:' + cliId);
              if (typeof renderAuthServices === 'function') {
                const authServices = typeof $ === 'function' ? $('authServices') : null;
                if (authServices) authServices.innerHTML = renderAuthServices();
              }
              if (typeof refreshV2TabContent === 'function' && typeof $ === 'function' && $('settingsPane')?.dataset.tab === 'agents') {
                refreshV2TabContent('agents');
              }
            } catch (error) { showToast('切换失败：' + (error?.message || '未知错误')); }
            finally { toggle.disabled = false; }
          });
          toggle.dataset.cliAction = 'toggle';
          toggle.dataset.cliId = String(c.id || c.name || '');
          actions.appendChild(toggle);
        }
        if (isCustom) {
          const remove = btn('删除', 'soft-btn is-sm small is-danger danger', async () => {
            if (!confirm('确认删除自定义项？')) return;
            try {
              await apiFetch(`/api/cli-discovery/custom/${encodeURIComponent(c.id || c.name)}`, { method: 'DELETE' });
              await refresh();
              await refreshExtensionState();
            } catch (error) { showToast('删除失败：' + (error?.message || '未知错误')); }
          });
          remove.dataset.cliAction = 'delete';
          remove.dataset.cliId = String(c.id || c.name || '');
          actions.appendChild(remove);
        }
        // 可执行路径作为名称下方的副行，让右侧操作标签始终水平右对齐。
        if (c.binary_path) info.appendChild(el('div', 'cli-path mono', c.binary_path));
        row.append(info, actions);
        if (!isLegacyMock && c.installed === false && c.install_hint) {
          const hint = String(c.install_hint);
          const install = el('div', 'cli-install-hint');
          const installLabel = el('span', 'cli-install-label', '终端手动安装');
          const code = el('code', 'cli-install-command mono', hint);
          code.title = hint;
          const copy = btn('复制', 'soft-btn is-sm small cli-copy-hint', async () => {
            const ok = await copyTextSafe(hint);
            copy.classList.toggle('is-copied', ok);
            copy.textContent = ok ? '✓ 已复制' : '复制失败';
            showToast(ok ? '安装命令已复制，请在终端手动执行' : '复制失败，请检查剪贴板权限');
            clearTimeout(copy.copyTimer);
            copy.copyTimer = setTimeout(() => { copy.classList.remove('is-copied'); copy.textContent = '复制'; }, 1600);
          });
          copy.type = 'button';
          copy.setAttribute('aria-label', '复制安装命令');
          install.append(installLabel, code, copy);
          row.appendChild(install);
        }
        return row;
      };

      const renderFiltered = () => {
        const query = search.value.trim().toLowerCase();
        const filtered = allItems.filter((c) => {
          if (activeFilter === 'installed' && c.installed === false) return false;
          if (activeFilter === 'acp' && c.source !== 'acp_registry') return false;
          if (activeFilter === 'custom' && !(c.custom || c.tier === 'custom' || c.source === 'custom')) return false;
          if (!query) return true;
          return [c.name, c.id, c.vendor, c.registry_id, c.install_hint, c.description]
            .some((value) => String(value || '').toLowerCase().includes(query));
        });
        list.replaceChildren();
        // 有搜索或主动筛选时直接展示全部匹配项，避免关键结果藏在折叠组中。
        const installedRows = filtered.filter((c) => c.installed !== false);
        const missingRows = filtered.filter((c) => c.installed === false);
        const showAll = Boolean(query) || activeFilter !== 'all';
        const visibleRows = showAll ? filtered : installedRows;
        visibleRows.forEach((c) => list.appendChild(renderCliRow(c, !hasRealSchema)));
        if (!filtered.length) list.appendChild(el('div', 'empty-tip', '没有匹配的 CLI，请更换搜索词或筛选条件。'));
        else if (!visibleRows.length) list.appendChild(el('div', 'empty-tip', '当前未在本机 PATH 扫描到已安装的 CLI。'));
        qsa('.cli-missing-fold', discCard).forEach((fold) => fold.remove());
        if (!showAll && missingRows.length) {
          const fold = document.createElement('details');
          fold.className = 'setting-fold cli-missing-fold';
          const sum = document.createElement('summary');
          sum.innerHTML = `未安装的可发现目录 <span class="gen-count">${missingRows.length}</span>`;
          const missingList = el('div', 'cli-list');
          missingRows.forEach((c) => missingList.appendChild(renderCliRow(c, false)));
          fold.append(sum, missingList);
          discCard.appendChild(fold);
        }
      };

      const filterButtons = filterDefs.map(([key, label]) => {
        const filter = btn(label, 'soft-btn cli-filter-pill', () => {
          activeFilter = key;
          filterButtons.forEach((item) => {
            const active = item.dataset.filter === key;
            item.classList.toggle('is-active', active);
            item.setAttribute('aria-pressed', String(active));
          });
          renderFiltered();
        });
        filter.type = 'button';
        filter.dataset.filter = key;
        filter.classList.toggle('is-active', key === 'all');
        filter.setAttribute('aria-pressed', String(key === 'all'));
        filters.appendChild(filter);
        return filter;
      });
      search.addEventListener('input', renderFiltered);
      renderFiltered();
      body.appendChild(discCard);
      restoreSheetView(body, view);

      const showCustomForm = () => {
        // 重复点击时先移除旧表单，避免叠出多份
        const stale = qs('#cliCustomForm', body);
        if (stale) stale.remove();

        const wrap = el('div', 'form-wrap');
        wrap.id = 'cliCustomForm';

        const idI = el('input', 'soft-input');
        idI.placeholder = '唯一标识（小写字母、数字或连字符）';
        idI.style.fontSize = '16px';
        const nameI = el('input', 'soft-input');
        nameI.placeholder = 'CLI 名称';
        nameI.style.fontSize = '16px';
        const pathI = el('input', 'soft-input');
        pathI.placeholder = '输入可执行文件绝对路径';
        pathI.style.fontSize = '16px';

        const customGrid = makeFormGrid('mcp-form-grid');
        customGrid.append(
          makeField('标识', idI),
          makeField('名称', nameI),
          makeField('可执行路径', pathI, true)
        );

        const acpCb = el('input', '');
        acpCb.type = 'checkbox';
        const acpLabel = el('label', 'chip-label cli-custom-acp');
        acpLabel.append(acpCb, ' 标记为 ACP');

        const addBtn = btn('登记', 'solid-btn', async () => {
          const rawName = nameI.value.trim();
          const rawId = (idI.value.trim() || rawName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, ''));
          const binary = pathI.value.trim();
          await apiFetch('/api/cli-discovery/custom', {
            method: 'POST',
            body: JSON.stringify({
              id: rawId,
              name: rawName || rawId,
              binary,
              path: binary,
              protocol: acpCb.checked ? 'acp' : 'headless',
              acp: acpCb.checked
            })
          });
          showToast('已登记');
          await refresh();
          await refreshExtensionState();
        });
        const cancelBtn = btn('取消', 'soft-btn', () => wrap.remove());

        const customActions = el('div', 'cli-custom-actions');
        customActions.append(addBtn, cancelBtn);

        wrap.append(el('h4', '', '登记自定义 CLI'), customGrid, acpLabel, customActions);
        body.appendChild(wrap);
        // 平滑滚动到新表单，避免用户还要手动查找
        if (typeof wrap.scrollIntoView === 'function') {
          wrap.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      };
    };

    await refresh();
  }

  // ===== 3. Cron 速填助手 =====
  async function openCronHelperSheet() {
    ensureSkeletonStyles();
    openSheet('Cron 速填助手', skeletonBoxHtml('加载中…'), true);
    const body = qs('#sheetBody');

    const data = (await apiFetch('/api/cron/presets')) || {};
    const presets = Array.isArray(data.presets) ? data.presets.filter(Boolean) : [];

    body.innerHTML = '';
    body.appendChild(makeBackBar('自然语言转 Cron 表达式并试算触发时间'));

    // 三个输入控件保持固定创建顺序：自然语言、Cron 表达式、任务目标
    const nlInput = el('input', 'soft-input');
    nlInput.placeholder = '用自然语言描述执行频率';
    nlInput.style.fontSize = '16px';

    const cronInput = el('input', 'soft-input');
    cronInput.placeholder = 'Cron 表达式（分 时 日 月 周）';
    cronInput.style.fontSize = '16px';

    const goalInput = el('input', 'soft-input');
    goalInput.placeholder = '输入任务目标';
    goalInput.style.fontSize = '16px';

    const previewBox = el('div', 'preview-box');
    previewBox.hidden = true;

    // 当前调度类型：手动输入或预设默认按 cron，自然语言解析后可切换为 daily/interval/once。
    let currentScheduleKind = 'cron';

    // 手动编辑表达式时回到 Cron 调度类型
    cronInput.addEventListener('input', () => {
      currentScheduleKind = 'cron';
    });

    async function previewCron() {
      const expr = cronInput.value.trim();
      if (!expr) {
        previewBox.innerHTML = '';
        previewBox.hidden = true;
        return;
      }
      // 按后端 /api/cron/preview 真实契约构造对应调度类型的字段
      const kind = currentScheduleKind || 'cron';
      const reqBody = { schedule_kind: kind };
      if (kind === 'cron') reqBody.cron_expr = expr;
      else if (kind === 'daily') reqBody.daily_time = expr;
      else if (kind === 'interval') reqBody.interval_minutes = parseInt(expr, 10) || expr;
      else if (kind === 'once') reqBody.run_at = expr;

      previewBox.innerHTML = '';
      try {
        const res = (await apiFetch('/api/cron/preview', {
          method: 'POST',
          body: JSON.stringify(reqBody)
        })) || {};
        const desc = res.human_desc || res.description || '';
        // 兼容新结构 next_runs（对象数组）与旧结构 next_times（字符串数组）
        const nextList = Array.isArray(res.next_runs)
          ? res.next_runs.map(item => (item && typeof item === 'object') ? (item.local_text || item.iso || '') : String(item || '')).filter(Boolean)
          : (Array.isArray(res.next_times) ? res.next_times : []);
        if (desc) {
          previewBox.appendChild(el('div', 'desc', '语义：' + desc));
        }
        if (nextList.length) {
          const ul = el('ul', 'next-list');
          nextList.forEach((t) => {
            ul.appendChild(el('li', '', String(t)));
          });
          previewBox.appendChild(ul);
        }
        previewBox.hidden = false;
      } catch (err) {
        // 后端对非法表达式返回 400，这里温和展示校验提示而不抛出未处理异常
        previewBox.innerHTML = '';
        previewBox.appendChild(el('div', 'desc', '表达式校验提示：' + (err?.message || '格式无效')));
        previewBox.hidden = false;
      }
    }

    const parseBtn = btn('智能解析', 'soft-btn', async () => {
      const text = nlInput.value.trim();
      if (!text) {
        showToast('请先输入自然语言时间描述');
        return;
      }
      try {
        const parsed = (await apiFetch('/api/cron/parse-natural', {
          method: 'POST',
          body: JSON.stringify({ text })
        })) || {};
        // 对齐后端真实返回：schedule_kind / schedule_expr / human_desc
        const expr = parsed.schedule_expr || parsed.expr || '';
        if (parsed.ok !== false && expr) {
          currentScheduleKind = parsed.schedule_kind || 'cron';
          cronInput.value = expr;
          await previewCron();
          showToast('已解析：' + (parsed.human_desc || expr));
        } else {
          showToast('解析失败：' + (parsed.error || '未能识别该时间描述'));
        }
      } catch (err) {
        showToast('解析失败：' + (err?.message || '未能识别该时间描述'));
      }
    });

    // 在自然语言输入框按 Enter 直接触发智能解析
    nlInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        parseBtn.click();
      }
    });

    const previewBtn = btn('试算', 'soft-btn', previewCron);

    const createBtn = btn('创建定时任务', 'solid-btn', async () => {
      const scheduleExpr = cronInput.value.trim();
      const goalPrompt = goalInput.value.trim();
      if (!scheduleExpr || !goalPrompt) {
        showToast(!scheduleExpr ? '请先填写或解析定时表达式' : '请填写任务目标');
        return;
      }
      // 从任务目标自动提取 1~80 字标题
      const cleanTitle = goalPrompt.replace(/\s+/g, ' ').trim().slice(0, 40) || '定时任务';
      // 默认跟随当前原生 CLI 引擎与账号
      const cli = typeof restoreCliChoice === 'function' ? restoreCliChoice(state.selectedEngine || 'agy') : { engine: 'agy' };
      const eng = cli?.engine || 'agy';
      const acc = (typeof engineGroup === 'function' && engineGroup(eng)?.active) || 'default';
      // 对齐后端 POST /api/dots 真实字段契约
      const payload = {
        title: cleanTitle,
        goal_prompt: goalPrompt,
        schedule_kind: currentScheduleKind || 'cron',
        schedule_expr: scheduleExpr,
        workspace_dir: state.workspaceDir || (state.selectedWorkspace && state.selectedWorkspace.path) || (state.workspaces && state.workspaces[0] && state.workspaces[0].path) || '',
        engine: eng,
        account_id: acc,
        enabled: true
      };
      try {
        const res = (await apiFetch('/api/dots', { method: 'POST', body: JSON.stringify(payload) })) || {};
        const createdId = res?.task?.id || res?.id || '';
        if (createdId) {
          showToast('定时任务已创建');
          if (typeof window.refreshV2CronTasks === 'function') void window.refreshV2CronTasks();
          if (typeof loadDotsTasks === 'function') void loadDotsTasks(true);
          // 当前行内已存在管理按钮时不重复插入
          const row = createBtn.parentElement;
          const hasManageBtn = Boolean(row && Array.from(row.querySelectorAll('button')).some(item => item.textContent === '管理全部定时任务'));
          if (!hasManageBtn) {
            createBtn.insertAdjacentElement('afterend', btn('管理全部定时任务', 'soft-btn', () => openDotsSheet()));
          }
        } else {
          showToast('创建失败：' + (res.error || '未知'));
        }
      } catch (err) {
        showToast('创建失败：' + (err?.message || '未知'));
      }
    });

    const makeCard = () => el('div', 'cron-card');

    const makeInlineRow = (control, action) => {
      const row = el('div', 'cron-inline-row');
      row.append(control, action);
      return row;
    };

    const panel = el('div', 'cron-panel');

    // 卡一：常用周期预设
    const presetCard = makeCard();
    const presetTitle = el('div', 'cron-section-title', '常用周期预设');
    const presetWrap = el('div', 'chip-group');
    presets.forEach((p) => {
      const chip = btn(p.label, 'soft-btn chip', () => {
        qsa('.chip', presetWrap).forEach((c) => c.className = 'soft-btn chip');
        chip.className = 'solid-btn chip';
        nlInput.value = p.label;
        cronInput.value = p.expr;
        currentScheduleKind = 'cron';
        previewCron();
      });
      presetWrap.appendChild(chip);
    });
    presetCard.append(presetTitle, presetWrap);

    // 卡二：自然语言 + Cron 表达式 + 试算结果
    const scheduleCard = makeCard();
    const nlBlock = el('div', 'cron-field-block');
    nlBlock.append(el('label', 'field-label', '自然语言'), makeInlineRow(nlInput, parseBtn));
    const cronBlock = el('div', 'cron-field-block');
    cronBlock.append(el('label', 'field-label', 'Cron 表达式'), makeInlineRow(cronInput, previewBtn));
    scheduleCard.append(nlBlock, cronBlock, previewBox);

    // 卡三：任务目标 + 创建
    const goalCard = makeCard();
    const goalBlock = el('div', 'cron-field-block');
    goalBlock.append(el('label', 'field-label', '任务目标'), makeInlineRow(goalInput, createBtn));
    goalCard.appendChild(goalBlock);

    panel.append(presetCard, scheduleCard, goalCard);
    body.appendChild(panel);
  }

  // ===== 导出 =====
  window.openMcpCenterSheet = openMcpCenterSheet;
  window.openCliDiscoverySheet = openCliDiscoverySheet;
  window.openCronHelperSheet = openCronHelperSheet;
})();
