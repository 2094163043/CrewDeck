/**
 * 87_plugins_center.js
 * 原生插件中心：集中管理 AGY / Codex / Pi 的安装、启停、校验与多账号同步。
 * 模块保持独立，仅通过 window.openPluginsCenterSheet 暴露入口。
 */
(function () {
  'use strict';

  // ===== 通用小工具 =====
  const qs = (selector, root) => (root || document).querySelector(selector);
  const qsa = (selector, root) => Array.from((root || document).querySelectorAll(selector));
  const ENGINE_IDS = ['agy', 'codex', 'pi'];
  const ENGINE_LABELS = { agy: 'Antigravity', codex: 'Codex', pi: 'Pi' };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function btn(text, className, onClick) {
    const node = el('button', className || 'soft-btn', text);
    node.type = 'button';
    if (onClick) node.addEventListener('click', onClick);
    return node;
  }

  // 聚焦优先使用 preventScroll，旧内核不支持时安全降级。
  function focusWithoutScroll(node) {
    if (!node || typeof node.focus !== 'function') return;
    try { node.focus({ preventScroll: true }); } catch (_) {
      try { node.focus(); } catch (_) {}
    }
  }

  // 使用控件语义与所属插件 key 定位新节点，避免依赖重建前引用。
  function renderFocusKey(node) {
    const data = Object.keys(node.dataset || {}).sort().map(key => [key, node.dataset[key]]);
    const card = node.closest('[data-plugin-key]');
    return JSON.stringify([
      node.tagName, node.id || '', node.name || '', node.type || '', node.placeholder || '',
      node.getAttribute('aria-label') || '', data, card ? card.dataset.pluginKey : '',
      data.length || card ? '' : node.textContent.trim()
    ]);
  }

  function captureSheetView(body, samePage) {
    if (!body || !samePage || typeof document === 'undefined') return null;
    const active = document.activeElement;
    return { scrollTop: body.scrollTop, focus: active && body.contains(active) ? renderFocusKey(active) : null };
  }

  function restoreSheetView(body, view) {
    if (!body || !view) return;
    body.scrollTop = view.scrollTop;
    if (view.focus) {
      const candidates = qsa('button, input, select, textarea, summary, a[href], [tabindex]', body);
      const matches = candidates.filter(node => renderFocusKey(node) === view.focus);
      focusWithoutScroll(matches[0]);
    }
    body.scrollTop = view.scrollTop;
  }

  // 引擎图标仅承担视觉识别，不写入任何文本，避免污染内容断言与读屏。
  function makeEngineAvatar(engine) {
    const id = stringValue(engine).toLowerCase();
    const avatar = el('span', 'plugin-avatar is-' + id);
    avatar.setAttribute('aria-hidden', 'true');
    const icons = {
      agy: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.5 9.6 6.4 14.5 8 9.6 9.6 8 14.5 6.4 9.6 1.5 8 6.4 6.4Z"/></svg>',
      codex: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/><path d="m4.5 6 2 2-2 2m4 0h3"/></svg>',
      pi: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 1.75h4v4.25H10v1.5h2.25v4.25H10V14H6v-2.25H3.75V7.5H6V6H4.25V1.75Z"/><path d="M6 6h4M10 11.5h-4"/></svg>'
    };
    avatar.innerHTML = icons[id] || icons.agy;
    return avatar;
  }

  function asArray(value) {
    if (Array.isArray(value)) return value.filter((item) => item != null);
    if (value == null || value === '') return [];
    return [value];
  }

  function stringValue(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return '';
  }

  function errorText(error) {
    if (!error) return '未知错误';
    if (typeof error === 'string') return error;
    if (error.message) return String(error.message);
    if (error.detail) return stringValue(error.detail) || JSON.stringify(error.detail);
    try { return JSON.stringify(error); } catch (_) { return '未知错误'; }
  }

  function callGlobal(name, args) {
    const values = args || [];
    try {
      if (name === 'showToast' && typeof showToast === 'function') return showToast.apply(window, values);
      if (name === 'openSheet' && typeof openSheet === 'function') return openSheet.apply(window, values);
      if (name === 'closeSheet' && typeof closeSheet === 'function') return closeSheet.apply(window, values);
      if (name === 'openSettingsSheet' && typeof openSettingsSheet === 'function') return openSettingsSheet.apply(window, values);
    } catch (_) { /* 继续尝试 window 上的同名入口 */ }
    try {
      if (typeof window[name] === 'function') return window[name].apply(window, values);
    } catch (_) { /* 依赖缺失时保持面板可用 */ }
    return undefined;
  }

  function toast(message) {
    callGlobal('showToast', [message]);
  }

  function openSheetSafely(title, html, wide) {
    callGlobal('openSheet', [title, html, wide]);
  }

  // 插件加载态骨架样式：模块内注入一次，固定最小高度防止首屏与渲染后高度猛跳。
  function ensurePluginLoadingStyles() {
    if (qs('#pluginLoadingStyles') || !document.head) return;
    const style = el('style', '', `
.plugin-loading{display:grid;gap:10px;min-height:200px;align-content:start;padding:16px;border:1px solid var(--line);border-radius:12px;background:var(--surface-soft)}
.plugin-skeleton-line{display:block;height:14px;border-radius:7px;background:color-mix(in srgb,var(--ink-3) 18%,transparent)}
.plugin-loading-text{color:var(--ink-3);font-size:12.5px}
`);
    style.id = 'pluginLoadingStyles';
    document.head.appendChild(style);
  }

  function closeSheetSafely() {
    callGlobal('closeSheet', []);
  }

  function api(path, options) {
    let fn = null;
    try { fn = typeof apiFetch === 'function' ? apiFetch : window.apiFetch; } catch (_) { /* 独立加载兜底 */ }
    if (typeof fn !== 'function') return Promise.reject(new Error('apiFetch 不可用'));
    return Promise.resolve(fn(path, options || {}));
  }

  async function post(path, payload) {
    const result = await api(path, { method: 'POST', body: JSON.stringify(payload) });
    if (result && result.ok === false) throw new Error(result.error || result.message || '操作失败');
    return result || {};
  }

  function setBusy(button, busy, pendingText) {
    if (!button) return;
    if (busy) {
      if (!button.dataset.pluginsIdleText) button.dataset.pluginsIdleText = button.textContent;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      button.textContent = pendingText || '处理中…';
    } else {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      button.textContent = button.dataset.pluginsIdleText || button.textContent;
      delete button.dataset.pluginsIdleText;
    }
  }

  async function runAction(button, pendingText, startMessage, task, successMessage) {
    if (!button || button.disabled) return null;
    setBusy(button, true, pendingText);
    if (startMessage) toast(startMessage);
    try {
      const result = await task();
      const message = result && (result.message || result.detail);
      toast(successMessage || stringValue(message) || '操作完成');
      return result;
    } catch (error) {
      toast('操作失败：' + errorText(error));
      return null;
    } finally {
      setBusy(button, false);
    }
  }

  // ===== 数据归一化 =====
  function currentWorkspace() {
    let current = null;
    try { current = typeof state !== 'undefined' ? state : window.state; } catch (_) { /* 忽略 */ }
    if (!current) return '';
    const candidates = [
      current.workspaceDir,
      current.selectedWorkspace && (current.selectedWorkspace.path || current.selectedWorkspace.dir),
      current.activeWorkspace && (current.activeWorkspace.path || current.activeWorkspace.dir),
      current.activeThread && (current.activeThread.workspace_dir || current.activeThread.workspace),
      current.workspace
    ];
    const selected = candidates.find((item) => typeof item === 'string' && item.trim());
    return selected ? selected.trim() : '';
  }

  function engineLabel(engine) {
    const id = stringValue(engine).toLowerCase();
    return ENGINE_LABELS[id] || stringValue(engine) || '未知引擎';
  }

  const SOURCE_LEVELS = new Set(['builtin', 'global', 'workspace', 'market', 'marketplace', 'curated']);

  function sourceLabel(source) {
    const id = stringValue(source).toLowerCase();
    return ({ builtin: '内置', global: '全局', workspace: '工作区', market: '市场', marketplace: '市场', curated: '精选' })[id] || stringValue(source) || '未知来源';
  }

  function itemName(item) {
    if (typeof item === 'string' || typeof item === 'number') return String(item);
    if (!item || typeof item !== 'object') return '';
    return stringValue(item.name || item.title || item.id || item.slug || item.command || item.path || item.label);
  }

  function itemDetail(item) {
    if (!item || typeof item !== 'object') return '';
    return stringValue(item.description || item.detail || item.path || item.command || item.url || item.location);
  }

  function componentEntry(raw, fallbackType) {
    const type = stringValue(raw && raw.type || raw && raw.kind || fallbackType).toLowerCase();
    const normalizedType = ({
      skill: 'skills', skills: 'skills', rule: 'rules', rules: 'rules',
      mcp: 'mcp', mcps: 'mcp', mcp_server: 'mcp', mcp_servers: 'mcp',
      hook: 'hooks', hooks: 'hooks', agent: 'agents', agents: 'agents',
      subagent: 'agents', subagents: 'agents'
    })[type] || type || fallbackType || 'other';
    return { type: normalizedType, name: itemName(raw), detail: itemDetail(raw), raw };
  }

  function normalizeComponents(raw, plugin) {
    const groups = {};
    const add = (type, value) => {
      const list = groups[type] || (groups[type] = []);
      asArray(value).forEach((item) => {
        const entry = componentEntry(item, type);
        if (entry.name || entry.detail) list.push(entry);
      });
    };

    if (Array.isArray(raw)) {
      raw.forEach((item) => add(componentEntry(item, 'other').type, [item]));
    } else if (raw && typeof raw === 'object') {
      Object.entries(raw).forEach(([key, value]) => add(key, value));
    }

    // 兼容后端把组件平铺在插件对象上的返回形式。
    add('skills', plugin.skills);
    add('rules', plugin.rules);
    add('mcp', plugin.mcp || plugin.mcp_servers);
    add('hooks', plugin.hooks);
    add('agents', plugin.subagents || plugin.agents);

    // 布尔 hooks 需单独补录，避免被 asArray(true) 当成无名称组件吞掉。
    if (raw?.hooks === true || plugin.hooks === true) {
      const hooks = groups.hooks || (groups.hooks = []);
      if (!hooks.some((item) => item.name === 'hooks.json')) {
        hooks.push({ type: 'hooks', name: 'hooks.json', detail: '', raw: true });
      }
    }

    return Object.entries(groups).filter(([, items]) => items.length).map(([type, items]) => ({ type, items }));
  }

  function normalizePlugin(raw, index) {
    const plugin = raw && typeof raw === 'object' ? raw : { name: stringValue(raw) };
    const engine = stringValue(plugin.engine || plugin.engine_id || plugin.target_engine).toLowerCase() || 'agy';
    const id = stringValue(plugin.dir_name || plugin.id || plugin.plugin_id || plugin.slug || ('plugin-' + index));
    // 来源层级只认可专用字段，或已知层级词；绝不放行本机路径与包名 slug。
    const declaredSource = stringValue(plugin.scope || plugin.layer || plugin.origin || plugin.kind).trim();
    const legacySource = stringValue(plugin.source).trim();
    const sourceValue = (declaredSource || (SOURCE_LEVELS.has(legacySource.toLowerCase()) ? legacySource : '')).toLowerCase();
    const normalizedSource = sourceValue === 'marketplace' ? 'market' : sourceValue;
    const status = stringValue(plugin.status || plugin.state).toLowerCase();
    const installed = plugin.installed != null ? Boolean(plugin.installed)
      : plugin.is_installed != null ? Boolean(plugin.is_installed)
        : !['not_installed', 'uninstalled', 'market', 'available'].includes(status);
    const enabled = plugin.enabled != null ? Boolean(plugin.enabled)
      : plugin.is_enabled != null ? Boolean(plugin.is_enabled) : status === 'enabled';
    const builtin = plugin.builtin != null ? Boolean(plugin.builtin)
      : plugin.is_builtin != null ? Boolean(plugin.is_builtin) : normalizedSource === 'builtin';
    // 明确声明的内置插件即便后端漏传来源，也补齐稳定徽标。
    const source = builtin && !normalizedSource ? 'builtin' : normalizedSource;
    const prompts = asArray(plugin.suggested_prompts || plugin.suggestedPrompts).map((item) => {
      if (typeof item === 'string') return item;
      return stringValue(item && (item.prompt || item.text || item.content || item.title));
    }).filter(Boolean);

    return {
      key: engine + ':' + id,
      engine,
      id,
      name: stringValue(plugin.display_name || plugin.name || plugin.title || id),
      description: stringValue(plugin.description || plugin.summary || plugin.desc),
      source,
      installed,
      enabled,
      builtin,
      status,
      version: stringValue(plugin.version),
      installTarget: stringValue(plugin.install_target || plugin.target || plugin.package || plugin.package_name || plugin.repo || plugin.repository || plugin.homepage)
        || (legacySource && !SOURCE_LEVELS.has(legacySource.toLowerCase()) && !legacySource.startsWith('/') ? legacySource : ''),
      repository: stringValue(plugin.repository || plugin.repo || plugin.repository_url),
      homepage: stringValue(plugin.homepage || plugin.homepage_url || plugin.url),
      components: normalizeComponents(plugin.components, plugin),
      suggestedPrompts: prompts,
      raw: plugin
    };
  }

  function safeHttpsUrl(value) {
    const text = stringValue(value).trim();
    return /^https:\/\/[^\s<>"']+$/i.test(text) ? text : '';
  }

  function countValue(value) {
    if (Array.isArray(value)) return value.length;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (value && typeof value === 'object') {
      if (Array.isArray(value.items)) return value.items.length;
      if (Array.isArray(value.accounts)) return value.accounts.length;
      const numeric = value.count || value.total || value.size;
      if (typeof numeric === 'number') return numeric;
      return Object.keys(value).length;
    }
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : 0;
  }

  function engineInfo(raw, engine, plugins) {
    const fallbackCount = plugins.filter((plugin) => plugin.engine === engine).length;
    if (typeof raw === 'boolean') return { available: raw, count: fallbackCount };
    if (typeof raw === 'number') return { available: raw > 0, count: raw };
    const info = raw && typeof raw === 'object' ? raw : {};
    const status = stringValue(info.status).toLowerCase();
    const available = info.available != null ? Boolean(info.available)
      : info.installed != null ? Boolean(info.installed)
        : info.ok != null ? Boolean(info.ok)
          : !['unavailable', 'missing', 'not_installed', 'disabled', 'offline'].includes(status);
    const count = info.count ?? info.total ?? info.plugin_count ?? info.installed_count ?? fallbackCount;
    return { available, count: countValue(count) };
  }

  function normalizeCurated(raw) {
    return asArray(raw).map((item, index) => {
      if (item && item.plugin && typeof item.plugin === 'object') return normalizePlugin(item.plugin, index);
      return normalizePlugin(item, index);
    }).filter((plugin) => plugin.name);
  }

  function pluginTarget(plugin) {
    return plugin.installTarget || safeHttpsUrl(plugin.repository) || safeHttpsUrl(plugin.homepage);
  }

  // ===== 面板状态 =====
  let plugins = [];
  let curated = [];
  let engines = {};
  let syncStatus = {};
  let activeEngine = 'all';
  let searchQuery = '';
  let installOpen = false;
  let installEngine = 'agy';
  let installTarget = '';
  let validation = null;
  let expandedDetails = new Set();
  let loadError = '';
  let syncResult = '';
  let requestSeq = 0;

  function visiblePlugins() {
    const query = searchQuery.trim().toLowerCase();
    return plugins.filter((plugin) => {
      if (activeEngine !== 'all' && plugin.engine !== activeEngine) return false;
      if (!query) return true;
      const haystack = [
        plugin.name, plugin.id, plugin.description, engineLabel(plugin.engine), sourceLabel(plugin.source),
        ...plugin.components.flatMap((group) => group.items.flatMap((item) => [item.name, item.detail]))
      ].join(' ').toLowerCase();
      return haystack.includes(query);
    });
  }

  function makeBackBar(hintText) {
    if (typeof window.renderExtensionsHubNav === 'function') {
      return window.renderExtensionsHubNav('plugins', hintText);
    }
    const bar = el('nav', 'cowork-subhead');
    bar.setAttribute('aria-label', '插件中心导航');
    const back = btn('← 返回扩展与自动化', 'cowork-back-btn', () => {
      toast('返回扩展与自动化');
      callGlobal('openSettingsSheet', ['cowork']);
    });
    bar.append(back, el('span', 'cowork-subhead-hint', hintText));
    return bar;
  }

  function engineCount(engine) {
    return engine === 'all' ? plugins.length : engines[engine].count;
  }

  function renderTabs() {
    const tabs = qs('.plugin-tabs');
    if (!tabs) return;
    tabs.innerHTML = '';
    const entries = [['all', '全部'], ...ENGINE_IDS.map((id) => [id, engineLabel(id)])];
    entries.forEach(([id, label]) => {
      const info = id === 'all' ? null : engines[id] || { available: false, count: 0 };
      const tab = btn('', 'plugin-tab' + (activeEngine === id ? ' is-active' : ''), () => {
        if (activeEngine === id) return;
        activeEngine = id;
        renderTabs();
        renderLists();
      });
      tab.type = 'button';
      tab.dataset.engine = id;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', activeEngine === id ? 'true' : 'false');
      tab.append(el('span', 'plugin-tab-label', label));
      if (info && info.available === true) tab.classList.add('is-available');
      if (info && !info.available) {
        tab.classList.add('is-unavailable');
        tab.appendChild(el('span', 'plugin-tab-state is-unavailable', '不可用'));
      }
      const count = el('span', 'plugin-tab-count', String(engineCount(id)));
      if (engineCount(id) === 0) count.classList.add('is-zero');
      tab.appendChild(count);
      tabs.appendChild(tab);
    });
  }

  function renderSyncBar() {
    const bar = qs('.plugin-sync-bar');
    if (!bar) return;
    bar.innerHTML = '';
    const accounts = countValue(syncStatus.agy_accounts);
    const missing = countValue(syncStatus.missing_map);
    const inSync = syncStatus.in_sync != null ? Boolean(syncStatus.in_sync) : missing === 0;
    const dot = el('span', 'plugin-sync-dot ' + (inSync ? 'is-ok' : 'is-warn'));
    dot.setAttribute('aria-hidden', 'true');
    const status = el('div', 'plugin-sync-status');
    status.append(
      el('strong', 'plugin-sync-title', 'Antigravity 多账号'),
      el('span', 'plugin-sync-meta', `${accounts} 个账号 · ${inSync ? '已同步' : '待同步'}`)
    );
    if (missing) status.appendChild(el('span', 'plugin-sync-missing', `缺少映射 ${missing} 项`));
    if (syncResult) status.appendChild(el('span', 'plugin-sync-result', syncResult));
    const syncButton = btn('同步账号', inSync ? 'soft-btn is-sm' : 'soft-btn is-sm is-accent', async () => {
      await runAction(syncButton, '同步中…', '正在同步 Antigravity 多账号…', async () => {
        const result = await post('/api/plugins/sync-accounts', { engine: 'agy' });
        syncResult = stringValue(result.message || result.detail) || (result.ok === false ? '同步未完成' : 'Antigravity 多账号同步完成');
        await refreshPlugins(false);
        // 返回本次结果中的提示，避免把点击前已求值的默认文案传给 runAction。
        return { ...result, message: syncResult };
      });
    });
    syncButton.dataset.action = 'sync-accounts';
    bar.append(dot, status, syncButton);
  }

  const TARGET_PLACEHOLDERS = {
    agy: 'GitHub 仓库 / 本地目录 / zip，例如 owner/repo 或 /path/to/plugin.zip',
    codex: 'npm 包或精选标识，例如 superpowers@openai-api-curated',
    pi: 'npm 包，例如 @scope/plugin-name'
  };

  function validationText(item) {
    if (typeof item === 'string') return item;
    if (!item || typeof item !== 'object') return stringValue(item);
    return stringValue(item.message || item.error || item.warning || item.note || item.path || item.title) || JSON.stringify(item);
  }

  function renderValidation() {
    const box = qs('.plugin-validate-box');
    if (!box) return;
    box.innerHTML = '';
    box.hidden = !validation;
    if (!validation) return;
    const errors = asArray(validation.errors);
    const warnings = asArray(validation.warnings);
    const notes = asArray(validation.notes);
    const valid = validation.valid != null ? Boolean(validation.valid)
      : validation.ok != null ? Boolean(validation.ok) : errors.length === 0;
    box.classList.toggle('is-ok', valid && !errors.length);
    box.classList.toggle('is-error', !valid || errors.length > 0);
    box.appendChild(el('strong', 'plugin-validation-title', valid && !errors.length ? '校验通过' : '校验未通过'));
    [
      ['错误', errors, 'plugin-validation-errors'],
      ['警告', warnings, 'plugin-validation-warnings'],
      ['说明', notes, 'plugin-validation-notes']
    ].forEach(([label, items, className]) => {
      if (!items.length) return;
      const group = el('div', 'plugin-validation-group ' + className);
      group.appendChild(el('span', 'plugin-validation-label', label));
      const list = el('ul', 'plugin-validation-list');
      items.forEach((item) => list.appendChild(el('li', '', validationText(item))));
      group.appendChild(list);
      box.appendChild(group);
    });
  }

  function updateInstallPanelState() {
    const panel = qs('.plugin-install-panel');
    const toggle = qs('[data-action="toggle-install"]');
    const select = qs('.plugin-engine-select');
    const target = qs('.plugin-target-input');
    const validate = qs('[data-action="validate"]');
    const imports = qs('.plugin-import-row');
    if (toggle) {
      toggle.className = installOpen ? 'soft-btn is-active plugin-install-toggle' : 'solid-btn plugin-install-toggle';
      toggle.textContent = installOpen ? '收起安装 / 导入' : '安装 / 导入插件';
      toggle.setAttribute('aria-expanded', installOpen ? 'true' : 'false');
    }
    if (panel) panel.hidden = !installOpen;
    if (select) select.value = installEngine;
    if (target) {
      target.placeholder = TARGET_PLACEHOLDERS[installEngine] || '插件来源';
      target.value = installTarget;
    }
    if (validate) validate.disabled = installEngine !== 'agy';
    if (imports) imports.hidden = installEngine !== 'agy';
    renderValidation();
  }

  function renderInstallPanel(root) {
    const panel = el('section', 'plugin-install-panel');
    panel.hidden = !installOpen;
    panel.appendChild(el('h3', 'plugin-section-title', '安装 / 导入与校验'));

    const form = el('div', 'plugin-install-form');
    const engineField = el('label', 'plugin-field');
    engineField.append(el('span', 'plugin-field-label', '目标服务'));
    const select = el('select', 'soft-input plugin-engine-select');
    select.style.fontSize = '16px';
    ENGINE_IDS.forEach((id) => {
      const option = el('option', '', engineLabel(id));
      option.value = id;
      select.appendChild(option);
    });
    select.value = installEngine;
    select.addEventListener('change', () => {
      installEngine = stringValue(select.value).toLowerCase() || 'agy';
      validation = null;
      updateInstallPanelState();
    });
    engineField.appendChild(select);

    const targetField = el('label', 'plugin-field plugin-target-field');
    targetField.append(el('span', 'plugin-field-label', '插件目标'));
    const target = el('input', 'soft-input plugin-target-input');
    target.type = 'text';
    target.style.fontSize = '16px';
    target.placeholder = TARGET_PLACEHOLDERS[installEngine];
    target.value = installTarget;
    target.addEventListener('input', () => { installTarget = target.value; });
    targetField.appendChild(target);
    form.append(engineField, targetField);

    const actions = el('div', 'plugin-install-actions');
    const validateButton = btn('校验', 'soft-btn', async () => {
      const value = installTarget.trim();
      if (!value) return toast('请先填写 Antigravity 插件目标');
      await runAction(validateButton, '校验中…', '正在校验 Antigravity 插件…', async () => {
        validation = await post('/api/plugins/validate', { target: value, strict: false });
        renderValidation();
        return validation;
      }, validation && (validation.valid === false || validation.ok === false || asArray(validation.errors).length)
        ? '校验完成，请查看结果' : '插件校验通过');
    });
    validateButton.dataset.action = 'validate';
    validateButton.disabled = installEngine !== 'agy';

    const installButton = btn('安装', 'solid-btn', async () => {
      const value = installTarget.trim();
      if (!value) return toast('请先填写插件目标');
      await runAction(installButton, '安装中…', `正在安装到 ${engineLabel(installEngine)}…`, async () => {
        const result = await post('/api/plugins/install', { engine: installEngine, target: value, sync_accounts: true });
        installTarget = '';
        validation = null;
        await refreshPlugins(false);
        return result;
      }, '插件安装完成');
      const targetInput = qs('.plugin-target-input');
      if (targetInput) targetInput.value = '';
    });
    installButton.dataset.action = 'install';
    actions.append(validateButton, installButton);
    form.appendChild(actions);
    panel.appendChild(form);

    const imports = el('div', 'plugin-import-row');
    imports.hidden = installEngine !== 'agy';
    imports.appendChild(el('span', 'plugin-import-label', '从其他客户端快捷导入'));
    [['claude', '从 Claude 导入'], ['gemini', '从 Gemini 导入']].forEach(([source, label]) => {
      const importButton = btn(label, 'soft-btn', async () => {
        await runAction(importButton, '导入中…', `正在从 ${source === 'claude' ? 'Claude' : 'Gemini'} 导入…`, async () => {
          const result = await post('/api/plugins/import', { engine: 'agy', source, sync_accounts: true });
          await refreshPlugins(false);
          return result;
        }, '插件导入完成');
      });
      importButton.dataset.source = source;
      imports.appendChild(importButton);
    });
    panel.appendChild(imports);

    const validationBox = el('div', 'plugin-validate-box');
    validationBox.hidden = true;
    panel.appendChild(validationBox);
    root.appendChild(panel);
    renderValidation();
  }

  const COMPONENT_LABELS = {
    skills: '技能', rules: '规则', mcp: 'MCP', hooks: 'Hooks', agents: '子代理', other: '组件'
  };

  function componentLabel(type) {
    return COMPONENT_LABELS[type] || stringValue(type) || '组件';
  }

  function renderComponentChips(plugin) {
    const wrap = el('div', 'plugin-components');
    const allItems = plugin.components.flatMap((group) => group.items.map((item) => ({ group, item })));
    // 封面只保留快速操作，无组件时整组隐藏，完整空状态仅放在详情内。
    if (!allItems.length) {
      wrap.hidden = true;
      return wrap;
    }
    allItems.slice(0, 3).forEach(({ group, item }) => {
      const chip = btn('', 'plugin-comp-chip', async () => {
        if (group.type !== 'skills') return toast(`${componentLabel(group.type)}：${item.name}`);
        await usePrompt('/' + item.name.replace(/^\/+/, ''));
      });
      chip.type = 'button';
      chip.dataset.component = group.type;
      chip.setAttribute('data-component', group.type);
      chip.dataset.skill = group.type === 'skills' ? item.name : '';
      if (group.type === 'skills') chip.setAttribute('data-skill', item.name);
      chip.title = item.detail || item.name;
      chip.textContent = `${componentLabel(group.type)} · ${item.name}`;
      wrap.appendChild(chip);
    });
    if (allItems.length > 3) {
      const more = btn(`+${allItems.length - 3} 项`, 'plugin-comp-more', () => {
        expandedDetails.add(plugin.key);
        renderLists();
      });
      more.type = 'button';
      more.dataset.action = 'more-components';
      wrap.appendChild(more);
    }
    return wrap;
  }

  function renderDetails(plugin) {
    const details = el('div', 'plugin-details');
    details.appendChild(el('h4', 'plugin-details-title', '组件明细'));
    if (!plugin.components.length) details.appendChild(el('p', 'plugin-details-empty', '暂无组件明细'));
    plugin.components.forEach((group) => {
      const block = el('div', 'plugin-component-group');
      block.appendChild(el('strong', 'plugin-component-type', componentLabel(group.type)));
      const list = el('ul', 'plugin-component-list');
      group.items.forEach((item) => {
        const row = el('li', 'plugin-component-detail');
        const name = el('span', 'plugin-component-name', item.name);
        row.appendChild(name);
        if (item.detail) row.appendChild(el('span', 'plugin-component-path', item.detail));
        if (group.type === 'skills') {
          const use = btn('使用', 'soft-btn is-sm', async () => usePrompt('/' + item.name.replace(/^\/+/, '')));
          row.appendChild(use);
        }
        list.appendChild(row);
      });
      block.appendChild(list);
      details.appendChild(block);
    });

    const links = [];
    [['仓库', plugin.repository], ['主页', plugin.homepage]].forEach(([label, value]) => {
      const href = safeHttpsUrl(value);
      if (!href || links.some((item) => item.href === href)) return;
      const link = el('a', 'plugin-external-link', label);
      link.href = href;
      link.setAttribute('href', href);
      link.target = '_blank';
      link.setAttribute('target', '_blank');
      link.rel = 'noopener noreferrer';
      link.setAttribute('rel', 'noopener noreferrer');
      links.push({ label, href, node: link });
    });
    if (links.length) {
      const linkRow = el('div', 'plugin-links');
      links.forEach((item) => linkRow.appendChild(item.node));
      details.appendChild(linkRow);
    }

    if (plugin.suggestedPrompts.length) {
      const prompts = el('div', 'plugin-prompts');
      prompts.appendChild(el('strong', 'plugin-prompts-title', '快捷提示词'));
      plugin.suggestedPrompts.forEach((prompt) => {
        const promptButton = btn(prompt, 'soft-btn is-sm', async () => usePrompt(prompt));
        promptButton.dataset.prompt = prompt;
        prompts.appendChild(promptButton);
      });
      details.appendChild(prompts);
    }
    return details;
  }

  function renderPluginCard(plugin) {
    const card = el('article', 'plugin-card' + (expandedDetails.has(plugin.key) ? ' is-expanded' : ''));
    card.dataset.pluginKey = plugin.key;
    const head = el('div', 'plugin-card-head');
    const ident = el('div', 'plugin-card-ident');
    const title = el('div', 'plugin-card-title');
    title.appendChild(el('h3', 'plugin-name', plugin.name));
    if (plugin.version) title.appendChild(el('span', 'plugin-version', 'v' + plugin.version));
    ident.append(makeEngineAvatar(plugin.engine), title);
    head.appendChild(ident);

    const badges = el('div', 'plugin-badges');
    badges.appendChild(el('span', 'plugin-badge plugin-badge-engine', engineLabel(plugin.engine)));
    if (plugin.source) badges.appendChild(el('span', 'plugin-badge plugin-badge-source', sourceLabel(plugin.source)));
    const status = !plugin.installed ? '未安装' : plugin.enabled ? '已启用' : '已停用';
    const statusClass = !plugin.installed ? ' is-uninstalled' : plugin.enabled ? ' is-enabled' : ' is-disabled';
    badges.appendChild(el('span', 'plugin-badge plugin-badge-status' + statusClass, status));
    head.appendChild(badges);
    card.appendChild(head);
    if (plugin.description) card.appendChild(el('p', 'plugin-description', plugin.description));
    card.appendChild(renderComponentChips(plugin));

    const actions = el('div', 'plugin-card-actions');
    // 主状态动作始终排在详情之前，保护或危险动作固定在末尾。
    if (plugin.installed && plugin.engine === 'agy') {
      const toggle = btn(plugin.enabled ? '停用' : '启用', plugin.enabled ? 'soft-btn' : 'solid-btn', async () => {
        const nextEnabled = !plugin.enabled;
        await runAction(toggle, nextEnabled ? '启用中…' : '停用中…', nextEnabled ? '正在启用插件…' : '正在停用插件…', async () => {
          const result = await post('/api/plugins/toggle', { engine: plugin.engine, plugin_id: plugin.id, enabled: nextEnabled, workspace: currentWorkspace(), sync_accounts: true });
          await refreshPlugins(false);
          return result;
        }, nextEnabled ? '插件已启用' : '插件已停用');
      });
      toggle.dataset.action = 'toggle';
      actions.appendChild(toggle);
    } else if (!plugin.installed && plugin.engine === 'codex' && (plugin.source === 'market' || plugin.source === 'marketplace')) {
      const install = btn('安装', 'solid-btn', async () => {
        const target = pluginTarget(plugin);
        if (!target) return toast('该插件缺少可安装目标');
        await runAction(install, '安装中…', '正在安装市场插件…', async () => {
          const result = await post('/api/plugins/install', { engine: plugin.engine, target, sync_accounts: true });
          await refreshPlugins(false);
          return result;
        }, '插件安装完成');
      });
      install.dataset.action = 'install-plugin';
      actions.appendChild(install);
    }

    const detailButton = btn(expandedDetails.has(plugin.key) ? '收起详情' : '详情', 'soft-btn', () => {
      if (expandedDetails.has(plugin.key)) expandedDetails.delete(plugin.key);
      else expandedDetails.add(plugin.key);
      renderLists();
    });
    detailButton.dataset.action = 'details';
    detailButton.setAttribute('aria-expanded', expandedDetails.has(plugin.key) ? 'true' : 'false');
    actions.appendChild(detailButton);

    if (plugin.builtin) {
      const builtin = btn('内置', 'soft-btn plugin-builtin-tag');
      builtin.type = 'button';
      builtin.disabled = true;
      builtin.title = '内置插件不可卸载';
      builtin.dataset.action = 'builtin';
      actions.appendChild(builtin);
    } else if (plugin.installed) {
      const uninstall = btn('卸载', 'soft-btn is-danger danger', async () => {
        await runAction(uninstall, '卸载中…', '正在卸载插件…', async () => {
          const result = await post('/api/plugins/uninstall', { engine: plugin.engine, plugin_id: plugin.id, workspace: currentWorkspace(), sync_accounts: true });
          expandedDetails.delete(plugin.key);
          await refreshPlugins(false);
          return result;
        }, '插件已卸载');
      });
      uninstall.dataset.action = 'uninstall';
      actions.appendChild(uninstall);
    }
    card.appendChild(actions);

    if (expandedDetails.has(plugin.key)) card.appendChild(renderDetails(plugin));
    return card;
  }

  // 与 renderCuratedCard 的已安装匹配规则保持一致：key 命中或 engine+id 命中，且 installed 为真。
  function isCuratedInstalled(plugin) {
    return plugins.some((item) => item && item.installed
      && (item.key === plugin.key || (item.engine === plugin.engine && item.id === plugin.id)));
  }

  function renderCuratedCard(plugin) {
    const card = el('article', 'plugin-card plugin-curated-card');
    card.dataset.pluginKey = plugin.key;
    const head = el('div', 'plugin-card-head');
    const ident = el('div', 'plugin-card-ident');
    const title = el('div', 'plugin-card-title');
    title.appendChild(el('h3', 'plugin-name', plugin.name));
    ident.append(makeEngineAvatar(plugin.engine), title);
    head.appendChild(ident);
    const badges = el('div', 'plugin-badges');
    badges.appendChild(el('span', 'plugin-badge plugin-badge-engine', engineLabel(plugin.engine)));
    // 精选徽标使用推荐标签，避免把仅用于安装的包名 slug 当作来源展示。
    const curatedLabel = asArray(plugin.raw.tags).map(stringValue).filter(Boolean).join(' · ') || '精选';
    badges.appendChild(el('span', 'plugin-badge plugin-badge-source', curatedLabel));
    head.appendChild(badges);
    card.appendChild(head);
    if (plugin.description) card.appendChild(el('p', 'plugin-description', plugin.description));

    const actions = el('div', 'plugin-card-actions');
    const installedEntry = plugins.find((item) => item.key === plugin.key)
      || plugins.find((item) => item.engine === plugin.engine && item.id === plugin.id);
    if (installedEntry && installedEntry.installed) {
      const installed = btn('已安装', 'soft-btn');
      installed.type = 'button';
      installed.disabled = true;
      actions.appendChild(installed);
    } else {
      const install = btn('安装', 'solid-btn', async () => {
        const target = pluginTarget(plugin);
        if (!target) return toast('该推荐插件缺少可安装目标');
        await runAction(install, '安装中…', '正在安装推荐插件…', async () => {
          const result = await post('/api/plugins/install', { engine: plugin.engine, target, sync_accounts: true });
          await refreshPlugins(false);
          return result;
        }, '推荐插件安装完成');
      });
      install.dataset.action = 'install-curated';
      actions.appendChild(install);
    }
    card.appendChild(actions);
    return card;
  }

  function renderLists(options = {}) {
    const body = qs('#sheetBody');
    // 列表重建会改变文档高度，同页刷新时保留滚动位置与当前操作焦点。
    const view = options.preserveView !== false ? captureSheetView(body, Boolean(qs('.plugins-center', body))) : null;
    const grid = qs('.plugin-grid');
    const empty = qs('.plugin-empty');
    const list = visiblePlugins();
    if (grid) {
      grid.innerHTML = '';
      list.forEach((plugin) => grid.appendChild(renderPluginCard(plugin)));
      grid.hidden = list.length === 0;
    }
    if (empty) {
      empty.hidden = list.length > 0;
      empty.textContent = loadError || (searchQuery.trim() ? '没有匹配的插件' : '当前引擎暂无插件');
    }

    // 过滤掉已安装的精选插件，避免与已安装列表同屏重复成卡。
    const visibleCurated = curated.filter((plugin) => !isCuratedInstalled(plugin));
    const curatedGrid = qs('.plugin-curated-grid');
    if (curatedGrid) {
      curatedGrid.innerHTML = '';
      visibleCurated.forEach((plugin) => curatedGrid.appendChild(renderCuratedCard(plugin)));
      curatedGrid.hidden = visibleCurated.length === 0;
    }
    const curatedEmpty = qs('.plugin-curated-empty');
    if (curatedEmpty) {
      curatedEmpty.hidden = visibleCurated.length > 0;
      curatedEmpty.textContent = curated.length > 0 ? '全部精选插件均已安装' : '暂无精选推荐';
    }
    const listSection = qs('.plugin-list-section');
    const listCount = listSection && qs('.plugin-section-count', listSection);
    if (listCount) listCount.textContent = `${list.length} 项`;
    const curatedSection = qs('.plugin-curated');
    const curatedCount = curatedSection && qs('.plugin-section-count', curatedSection);
    if (curatedCount) curatedCount.textContent = `${visibleCurated.length} 项`;
    restoreSheetView(body, view);
  }

  function renderAll() {
    const body = qs('#sheetBody');
    if (!body) return;
    // 根容器存在表示已在本页；首次打开没有快照，仍从顶部开始。
    const view = captureSheetView(body, Boolean(qs('.plugins-center', body)));
    body.innerHTML = '';
    body.appendChild(makeBackBar('管理 Antigravity / Codex / Pi 原生插件，启用后可在对话中输入 / 直接调用'));

    if (loadError) {
      const error = el('div', 'plugin-load-error');
      error.appendChild(el('strong', '', '插件列表加载失败'));
      error.appendChild(el('p', '', loadError));
      const retry = btn('重试', 'solid-btn', async () => {
        await runAction(retry, '加载中…', '正在重新加载插件…', () => refreshPlugins(true), '插件列表已刷新');
      });
      error.appendChild(retry);
      body.appendChild(error);
      restoreSheetView(body, view);
      return;
    }

    const root = el('main', 'plugins-center');
    const top = el('div', 'plugin-topbar');
    const tabs = el('div', 'plugin-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '插件引擎');
    const search = el('input', 'soft-input plugin-search');
    search.id = 'pluginSearch';
    search.type = 'search';
    search.style.fontSize = '16px';
    search.placeholder = '搜索插件或组件';
    search.value = searchQuery;
    search.setAttribute('aria-label', '搜索插件');
    const searchWrap = el('div', 'plugin-search-wrap');
    const searchIcon = el('span', 'plugin-search-icon');
    searchIcon.setAttribute('aria-hidden', 'true');
    searchIcon.innerHTML = '<svg width="15" height="15" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="6.5" cy="6.5" r="4.25"/><path d="m9.75 9.75 3 3"/></svg>';
    const clearBtn = btn('×', 'plugin-search-clear', () => {
      search.value = '';
      searchQuery = '';
      clearBtn.hidden = true;
      renderLists();
      search.focus();
    });
    clearBtn.setAttribute('aria-label', '清空搜索');
    clearBtn.dataset.action = 'clear-search';
    clearBtn.hidden = !searchQuery;
    search.addEventListener('input', () => {
      searchQuery = search.value;
      clearBtn.hidden = !searchQuery;
      renderLists();
    });
    searchWrap.append(searchIcon, search, clearBtn);
    top.append(tabs, searchWrap);
    root.appendChild(top);

    const toolbar = el('div', 'plugin-toolbar');
    const refreshButton = btn('刷新', 'soft-btn', async () => {
      await runAction(refreshButton, '刷新中…', '正在刷新插件列表…', () => refreshPlugins(true), '插件列表已刷新');
    });
    refreshButton.dataset.action = 'refresh';
    const installToggle = btn(installOpen ? '收起安装 / 导入' : '安装 / 导入插件', installOpen ? 'soft-btn is-active plugin-install-toggle' : 'solid-btn plugin-install-toggle', () => {
      installOpen = !installOpen;
      updateInstallPanelState();
      toast(installOpen ? '已展开安装面板' : '已收起安装面板');
    });
    installToggle.dataset.action = 'toggle-install';
    installToggle.setAttribute('aria-expanded', installOpen ? 'true' : 'false');
    const toolbarActions = el('div', 'plugin-toolbar-actions');
    toolbarActions.append(refreshButton, installToggle);
    const syncBar = el('div', 'plugin-sync-bar');
    toolbar.append(syncBar, toolbarActions);
    root.appendChild(toolbar);

    renderInstallPanel(root);

    const listSection = el('section', 'plugin-list-section');
    const listHead = el('div', 'plugin-section-head');
    listHead.append(el('h2', 'plugin-section-title', '已发现插件'), el('span', 'plugin-section-count', ''));
    listSection.appendChild(listHead);
    const grid = el('div', 'plugin-grid is-top-aligned');
    const empty = el('div', 'plugin-empty');
    empty.hidden = true;
    listSection.append(grid, empty);
    root.appendChild(listSection);

    const curatedSection = el('section', 'plugin-curated');
    const curatedHead = el('div', 'plugin-section-head');
    curatedHead.append(el('h2', 'plugin-section-title', '精选推荐'), el('span', 'plugin-section-count', ''));
    curatedSection.appendChild(curatedHead);
    const curatedGrid = el('div', 'plugin-grid plugin-curated-grid is-top-aligned');
    const curatedEmpty = el('div', 'plugin-curated-empty', '暂无精选推荐');
    curatedSection.append(curatedGrid, curatedEmpty);
    root.appendChild(curatedSection);
    body.appendChild(root);

    renderTabs();
    renderSyncBar();
    updateInstallPanelState();
    // 外层已保存完整视图，列表内部不再覆盖首次打开或完整重绘的快照。
    renderLists({ preserveView: false });
    restoreSheetView(body, view);
  }

  async function refreshPlugins(force) {
    const seq = ++requestSeq;
    const workspace = currentWorkspace();
    const query = '?engine=all&workspace=' + encodeURIComponent(workspace) + '&refresh=' + (force ? '1' : '0');
    try {
      const data = await api('/api/plugins' + query);
      if (seq !== requestSeq) return data;
      plugins = asArray(data.plugins).map(normalizePlugin);
      curated = normalizeCurated(data.curated);
      engines = {};
      ENGINE_IDS.forEach((id) => { engines[id] = engineInfo(data.engines && data.engines[id], id, plugins); });
      syncStatus = data.sync_status && typeof data.sync_status === 'object' ? data.sync_status : {};
      loadError = '';
      renderAll();
      return data;
    } catch (error) {
      if (seq !== requestSeq) return null;
      loadError = errorText(error);
      renderAll();
      throw error;
    }
  }

  function dispatchInput(input) {
    if (!input || typeof input.dispatchEvent !== 'function') return;
    try {
      const EventCtor = window.Event || (document.defaultView && document.defaultView.Event);
      const event = EventCtor ? new EventCtor('input', { bubbles: true }) : { type: 'input', bubbles: true };
      input.dispatchEvent(event);
    } catch (_) { /* 老页面无需额外事件也能更新草稿 */ }
  }

  async function copyText(value) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch (_) { /* 降级为提示展示 */ }
    return false;
  }

  async function usePrompt(value) {
    const text = stringValue(value).trim();
    if (!text) return;
    const prompt = qs('#promptInput') || document.getElementById('promptInput');
    if (prompt) {
      prompt.value = text;
      dispatchInput(prompt);
      if (typeof prompt.focus === 'function') prompt.focus();
      closeSheetSafely();
      toast('提示词已填入输入框');
      return;
    }
    if (await copyText(text)) toast('提示词已复制');
    else toast('提示词：' + text);
  }

  async function openPluginsCenterSheet() {
    openSheetSafely('原生插件中心', '<div class="plugin-loading">正在加载插件…</div>', true);
    // 加载期间立即前置扩展中心导航与骨架占位：切换页签时顶部导航不再闪断消失。
    ensurePluginLoadingStyles();
    const body = qs('#sheetBody');
    if (body) {
      body.appendChild(makeBackBar('管理 Antigravity / Codex / Pi 原生插件'));
      const loading = qs('.plugin-loading', body);
      if (loading) {
        loading.innerHTML = '<span class="plugin-skeleton-line"></span>' +
          '<span class="plugin-skeleton-line is-wide"></span>' +
          '<span class="plugin-skeleton-line"></span>' +
          '<span class="plugin-loading-text">正在加载插件…</span>';
      }
    }
    try { await refreshPlugins(false); } catch (_) { /* 失败状态已在面板内展示 */ }
  }

  window.openPluginsCenterSheet = openPluginsCenterSheet;
})();
