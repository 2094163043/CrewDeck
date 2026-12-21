/**
 * 扩展中心：统一技能市场与 MCP 市场的独立入口。
 * 本模块不依赖其他前端模块，可单独加载；缺少宿主方法时安全降级。
 */
(function () {
  'use strict';

  const qs = (selector, root) => (root || document).querySelector(selector);
  const qsa = (selector, root) => Array.from((root || document).querySelectorAll(selector));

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

  function globalValue(name) {
    try {
      let value;
      switch (name) {
        case 'openSheet': value = typeof openSheet === 'function' ? openSheet : undefined; break;
        case 'closeSheet': value = typeof closeSheet === 'function' ? closeSheet : undefined; break;
        case 'openSettingsSheet': value = typeof openSettingsSheet === 'function' ? openSettingsSheet : undefined; break;
        case 'showToast': value = typeof showToast === 'function' ? showToast : undefined; break;
        case 'renderMarkdown': value = typeof renderMarkdown === 'function' ? renderMarkdown : undefined; break;
        case 'apiFetch': value = typeof apiFetch === 'function' ? apiFetch : undefined; break;
        case 'state': value = typeof state !== 'undefined' ? state : undefined; break;
        case 'openCoworkSkillsSheet': value = typeof openCoworkSkillsSheet === 'function' ? openCoworkSkillsSheet : undefined; break;
        case 'openMcpCenterSheet': value = typeof openMcpCenterSheet === 'function' ? openMcpCenterSheet : undefined; break;
        case 'openPluginsCenterSheet': value = typeof openPluginsCenterSheet === 'function' ? openPluginsCenterSheet : undefined; break;
      }
      if (typeof value !== 'undefined') return value;
    } catch (_) { /* fall through to window lookup */ }
    try { return typeof window[name] === 'undefined' ? undefined : window[name]; }
    catch (_) { return undefined; }
  }

  function callGlobal(name, args) {
    const fn = globalValue(name);
    if (typeof fn !== 'function') return undefined;
    try { return fn.apply(window, args || []); }
    catch (error) {
      if (name === 'showToast') console.warn(error);
      return undefined;
    }
  }

  function toast(message) { callGlobal('showToast', [message]); }

  function api(path, options) {
    let fn;
    try { fn = typeof apiFetch === 'function' ? apiFetch : window.apiFetch; }
    catch (_) { fn = window.apiFetch; }
    if (typeof fn !== 'function') return Promise.reject(new Error('apiFetch 不可用'));
    return Promise.resolve(fn(path, options || {}));
  }

  async function post(path, payload) {
    const result = await api(path, { method: 'POST', body: JSON.stringify(payload || {}) });
    if (result && result.ok === false) throw new Error(result.error || result.message || '操作失败');
    return result || {};
  }

  function errorText(error) {
    if (!error) return '未知错误';
    return String(error.message || error.detail || error);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, char => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
  }

  function setBusy(button, busy, pendingText) {
    if (!button) return;
    if (busy) {
      if (!button.dataset.extIdleText) button.dataset.extIdleText = button.textContent;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      button.textContent = pendingText || '处理中…';
    } else {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      button.textContent = button.dataset.extIdleText || button.textContent;
      delete button.dataset.extIdleText;
    }
  }

  function safeHttpsUrl(value) {
    if (!value || typeof value !== 'string') return '';
    try {
      const url = new URL(value);
      return url.protocol === 'https:' ? url.href : '';
    } catch (_) { return ''; }
  }

  function formatCount(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return '0';
    if (number >= 100000000) return (number / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
    if (number >= 10000) return (number / 10000).toFixed(1).replace(/\.0$/, '') + '万';
    if (number >= 1000) return (number / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(Math.round(number));
  }

  function slugify(value) {
    return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/g, '');
  }

  function asArray(value) {
    if (Array.isArray(value)) return value.filter(item => item != null);
    return value == null || value === '' ? [] : [value];
  }

  // 单色线性放大镜图标：技能市场与 MCP 市场搜索框共用。
  function searchIconSvg() {
    return '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><circle cx="6" cy="6" r="4"/><path d="m9.2 9.2 3.3 3.3"/></svg>';
  }

  function normalizeTargets(payload) {
    const list = Array.isArray(payload) ? payload : payload && payload.targets;
    return asArray(list).filter(item => item && typeof item === 'object').map(item => ({
      ...item,
      id: String(item.id || '').toLowerCase(),
      label: item.label || item.id || ''
    })).filter(item => item.id);
  }

  function installedTargets(targets) {
    return targets.filter(target => target.installed).map(target => target.id);
  }

  function targetFallback() {
    const current = globalValue('state') || {};
    const engines = Array.isArray(current.engines) ? current.engines : [];
    return engines.filter(engine => engine && engine.id).map(engine => ({
      id: String(engine.id).toLowerCase(), label: engine.name || engine.id, installed: engine.installed !== false
    }));
  }

  function ensureStyles() {
    if (qs('#extensionsHubStyles') || !document.head) return;
    const style = el('style', '', `
#sheetBody .ext-hub-head{margin-bottom:10px}
// 紧凑顶栏默认单行横向布局（>640px），窄屏 ≤640px 才允许折行；与 app.css 的 min-width:641px 强制规则配套
#sheetBody .ext-hub-head.is-compact-bar{display:flex;flex-direction:row;flex-wrap:nowrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;padding:6px 10px;border:1px solid var(--line);border-radius:12px;background:var(--surface-soft)}
@media(max-width:640px){#sheetBody .ext-hub-head.is-compact-bar{flex-wrap:wrap}}
#sheetBody .ext-hub-tabs{display:flex;gap:6px;overflow-x:auto;padding:4px 0 10px;scrollbar-width:thin}
#sheetBody .is-compact-bar .ext-hub-tabs{flex:1 1 auto;min-width:0;padding:0}
#sheetBody .is-compact-bar .ext-hub-tabs button{min-height:32px;padding:5px 12px}
#sheetBody .is-compact-bar .cowork-back-btn{flex:0 0 auto;min-height:32px;padding:5px 12px;border-color:transparent;background:transparent;color:var(--ink-2);font-size:12.5px;cursor:pointer}
#sheetBody .ext-search-wrap{position:relative;display:inline-flex;align-items:center;min-width:0}
#sheetBody .ext-search-wrap .ext-search-icon{position:absolute;left:10px;display:inline-flex;align-items:center;color:var(--ink-3);pointer-events:none}
#sheetBody .ext-search-wrap input{width:100%;padding-left:30px}
#sheetBody .skill-filter .ext-search-wrap{flex:1 1 160px;max-width:280px}
#sheetBody .ext-market-toolbar .ext-search-wrap{flex:1 1 220px}
#sheetBody .ext-repo-import-bar.is-secondary-bar{margin:0 0 10px;padding:7px 9px;border:1px solid var(--line);border-radius:10px;background:var(--surface-soft)}
#sheetBody .ext-repo-label{display:inline-flex;flex:0 0 auto;align-items:center;gap:6px;color:var(--ink-2);font-size:12.5px}
#sheetBody .ext-repo-label svg{color:var(--ink-3)}
#sheetBody .is-secondary-bar .soft-input{flex:1 1 160px;min-width:0}
#sheetBody .ext-market-card-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:auto;padding-top:8px;border-top:1px solid color-mix(in srgb,var(--line) 60%,transparent)}
#sheetBody .ext-market-card-foot .ext-foot-link{color:var(--ink-3);font-size:12.5px}
#sheetBody .ext-hub-tabs button{flex:0 0 auto;min-height:36px;padding:7px 13px;border:1px solid var(--line);border-radius:999px;background:var(--surface-soft);color:var(--ink-2);font-size:13px;cursor:pointer}
#sheetBody .ext-hub-tabs button.is-active{border-color:color-mix(in srgb,var(--accent) 40%,var(--line));background:var(--accent-soft);color:var(--accent)}
#sheetBody .ext-market-toolbar,#sheetBody .ext-repo-import-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;margin:10px 0}
#sheetBody .ext-market-search{flex:1 1 220px;min-width:0;max-width:100%}
#sheetBody .ext-market-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,280px),1fr));gap:12px;min-width:0}
#sheetBody .ext-market-card{display:flex;flex-direction:column;gap:9px;min-width:0;padding:14px;border:1px solid var(--line);border-radius:14px;background:var(--surface)}
#sheetBody .ext-market-card-head,#sheetBody .ext-market-card-meta,#sheetBody .ext-market-card-actions{display:flex;flex-wrap:wrap;align-items:center;gap:7px;min-width:0}
#sheetBody .ext-market-card-head strong{flex:1 1 150px;min-width:0;overflow-wrap:anywhere}
#sheetBody .ext-market-desc{min-width:0;color:var(--ink-3);font-size:12.5px;line-height:1.6;overflow-wrap:anywhere}
#sheetBody .ext-market-card a{overflow-wrap:anywhere}
#sheetBody .ext-warning,#sheetBody .ext-prefill-hint{padding:9px 11px;border:1px solid color-mix(in srgb,var(--warn) 32%,var(--line));border-radius:10px;background:color-mix(in srgb,var(--warn) 8%,var(--surface));color:var(--ink-2);font-size:12.5px;line-height:1.6;overflow-wrap:anywhere}
#sheetBody .ext-inline-panel{display:grid;gap:10px;width:100%;min-width:0;padding:11px;border:1px solid var(--line);border-radius:10px;background:var(--surface-soft)}
#sheetBody .ext-inline-panel pre{max-width:100%;max-height:320px;overflow:auto;margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.6}
#sheetBody .ext-file-list{display:flex;flex-wrap:wrap;gap:5px;min-width:0}
#sheetBody .ext-file-list code{max-width:100%;padding:3px 6px;border-radius:6px;background:var(--surface);font-size:11px;overflow-wrap:anywhere}
#sheetBody .ext-target-list{display:flex;flex-wrap:wrap;gap:7px;min-width:0}
#sheetBody .ext-target-list label{display:inline-flex;align-items:center;gap:5px;padding:5px 8px;border:1px solid var(--line);border-radius:9px;background:var(--surface);font-size:13px}
#sheetBody .ext-install-fields{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:end}
#sheetBody .ext-install-fields label{display:grid;gap:4px;min-width:0;color:var(--ink-2);font-size:12px}
#sheetBody .ext-repo-section{margin:14px 0;padding-top:12px;border-top:1px solid var(--line)}
#sheetBody .ext-mcp-market{display:grid;gap:10px;min-width:0}
#sheetBody .ext-mcp-market .ext-market-grid{grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr))}
#sheetBody .ext-market-card :is(input,textarea,select),#sheetBody .ext-repo-import-bar :is(input,textarea,select),#sheetBody .ext-hub-tabs input{font-size:13px}
@media (pointer:coarse){:root:not(.is-apple-touch) #sheetBody :is(.ext-market-card,.ext-repo-import-bar,.ext-hub-tabs) :is(input:not([type="checkbox"]):not([type="radio"]),textarea){font-size:13.5px}}
:root.is-apple-touch #sheetBody :is(.ext-market-card,.ext-repo-import-bar,.ext-hub-tabs) :is(input:not([type="checkbox"]):not([type="radio"]),textarea){font-size:16px !important}
@media(max-width:560px){#sheetBody .ext-install-fields{grid-template-columns:minmax(0,1fr)}#sheetBody .ext-hub-tabs button{padding-inline:11px}}
`);
    style.id = 'extensionsHubStyles';
    document.head.appendChild(style);
  }

  // 返回统一扩展中心导航节点：单行紧凑顶栏（左侧 4 页签分段条 + 右侧轻量返回按钮）。
  function renderExtensionsHubNav(activeTab, hintText, backBtnId) {
    ensureStyles();
    // 说明文案降级为悬浮提示，不再单独占一行，直接减少一整行高度堆叠。
    const head = el('div', 'ext-hub-head is-compact-bar');
    if (hintText) head.title = hintText;
    head.setAttribute('role', 'toolbar');
    head.setAttribute('aria-label', '扩展中心导航');

    const tabs = el('div', 'ext-hub-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '扩展中心页签');
    const definitions = [
      ['skills', '我的技能', 'openCoworkSkillsSheet'],
      ['skill-market', '技能市场', null],
      ['mcp', 'MCP 中心', 'openMcpCenterSheet'],
      ['plugins', '原生插件', 'openPluginsCenterSheet']
    ];
    definitions.forEach(([id, label, handler]) => {
      const tab = btn(label, id === activeTab ? 'is-active' : '', () => {
        if (id === 'skill-market') callGlobal('openExtensionsHubSheet', ['skill-market']);
        else if (typeof handler === 'string') callGlobal(handler, []);
      });
      tab.dataset.extTab = id;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', id === activeTab ? 'true' : 'false');
      tab.classList.toggle('is-active', id === activeTab);
      tabs.appendChild(tab);
    });
    // 右侧轻量化返回按钮，保留 backBtnId 传参支持（如 coworkSkillsBackBtn）。
    const back = btn('← 返回扩展与自动化', 'cowork-back-btn', () => callGlobal('openSettingsSheet', ['cowork']));
    if (backBtnId) back.id = backBtnId;
    head.append(tabs, back);
    return head;
  }

  function makeSourceFilter(options, current, onChange) {
    const wrap = el('div', 'ext-source-filter');
    wrap.style.display = 'flex';
    wrap.style.flexWrap = 'wrap';
    wrap.style.gap = '7px';
    options.forEach(([value, label]) => {
      const active = value === current;
      const button = btn(label, 'caps' + (active ? ' is-active' : ''), () => onChange(value));
      button.dataset.extSource = value;
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
      wrap.appendChild(button);
    });
    return wrap;
  }

  function bindSearch(input, onChange) {
    let timer = null;
    const run = () => {
      clearTimeout(timer);
      timer = setTimeout(() => onChange(input.value.trim()), 300);
    };
    input.addEventListener('input', run);
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      clearTimeout(timer);
      onChange(input.value.trim());
    });
  }

  function renderMarkdownBlock(markdown) {
    const block = el('div', 'ext-markdown');
    const render = globalValue('renderMarkdown');
    if (typeof render === 'function') {
      try {
        const rendered = render(String(markdown || ''), 'ext-preview-' + Date.now());
        if (rendered && typeof rendered === 'object' && rendered.html !== undefined) block.innerHTML = String(rendered.html);
        else block.innerHTML = String(rendered || '');
        return block;
      } catch (_) { /* 渲染器不可用时回退纯文本 */ }
    }
    const pre = el('pre', '', markdown || '暂无正文');
    block.appendChild(pre);
    return block;
  }

  function renderFiles(files) {
    const list = asArray(files);
    if (!list.length) return null;
    const wrap = el('div', 'ext-file-list');
    list.forEach(file => {
      const name = typeof file === 'string' ? file : (file.path || file.name || file.rel || '');
      if (name) wrap.appendChild(el('code', '', name));
    });
    return wrap;
  }

  function appendWarnings(container, warnings) {
    const list = asArray(warnings).filter(Boolean);
    if (!list.length) return;
    const box = el('div', 'ext-warning');
    box.setAttribute('role', 'status');
    box.textContent = '上游提示：' + list.map(item => typeof item === 'string' ? item : (item.message || item.warning || JSON.stringify(item))).join('；');
    container.appendChild(box);
  }

  function appendTargetChooser(container, targets, selected) {
    const installed = targets.filter(target => target.installed);
    const missing = targets.filter(target => !target.installed);
    const chosen = new Set(asArray(selected));
    const makeGroup = (items, wrapper) => {
      items.forEach(target => {
        const label = el('label');
        const checkbox = el('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'ext-install-target';
        checkbox.value = target.id;
        checkbox.checked = chosen.has(target.id);
        label.append(checkbox, ' ' + (target.label || target.id));
        wrapper.appendChild(label);
      });
    };
    const primary = el('div', 'ext-target-list');
    makeGroup(installed, primary);
    container.appendChild(primary);
    if (missing.length) {
      const details = el('details', 'mcp-missing-targets');
      details.appendChild(el('summary', '', '未安装 CLI（' + missing.length + '）'));
      const fold = el('div', 'ext-target-list');
      makeGroup(missing, fold);
      details.appendChild(fold);
      container.appendChild(details);
    }
    return () => qsa('.ext-install-target', container).filter(input => input.checked).map(input => input.value);
  }

  function syncResultText(result) {
    const links = result && result.links;
    if (!links || typeof links !== 'object') return '';
    const names = Object.keys(links).filter(key => links[key]);
    return names.length ? '，已同步：' + names.join('、') : '';
  }

  async function openSkillMarketSheet() {
    callGlobal('openSheet', ['扩展中心 · 技能市场', '<div class="cowork-skills-loading">正在加载技能市场…</div>', true]);
    const body = qs('#sheetBody');
    if (!body) return;
    body.innerHTML = '';
    const nav = renderExtensionsHubNav('skill-market', '浏览 skills.sh、ClawHub 与 GitHub 技能仓，一键安装并同步多端 CLI');
    const panel = el('section', 'ext-skill-market');
    body.append(nav, panel);

    const ui = { q: '', source: 'all', items: [], repoItems: [], repo: null, targets: [], warnings: [], cached: false, requestSeq: 0 };
    const filter = makeSourceFilter([
      ['all', '全部'], ['curated', '精选官方'], ['skills_sh', 'skills.sh'], ['clawhub', 'ClawHub']
    ], ui.source, value => { ui.source = value; updateSourceButtons(); void loadMarket(); });
    const search = el('input', 'soft-input ext-market-search');
    search.type = 'search';
    search.placeholder = '搜索技能名称、描述或标签…';
    bindSearch(search, value => { ui.q = value; void loadMarket(); });
    // 主搜索框外包放大镜图标容器，与插件中心搜索样式保持一致。
    const searchWrap = el('div', 'ext-search-wrap');
    searchWrap.innerHTML = '<span class="ext-search-icon" aria-hidden="true">' + searchIconSvg() + '</span>';
    searchWrap.appendChild(search);
    const refresh = btn('刷新', 'soft-btn', () => { clearTimeout(refreshTimer); void loadMarket(true); });
    let refreshTimer = null;
    const toolbar = el('div', 'ext-market-toolbar');
    toolbar.append(filter, searchWrap, refresh);
    panel.appendChild(toolbar);

    // 仓库导入降级为紧凑次级附属条：GitHub 图标 + 短标签，输入框保持常显供测试与快捷导入。
    const repoBar = el('div', 'ext-repo-import-bar is-secondary-bar');
    const repoLabel = el('span', 'ext-repo-label');
    repoLabel.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg><span>从仓库导入</span>';
    const repoInput = el('input', 'soft-input');
    repoInput.type = 'text';
    repoInput.placeholder = '输入 GitHub 仓库路径或链接';
    const scanBtn = btn('扫描仓库', 'soft-btn', () => void scanRepo());
    const clearRepoBtn = btn('清空扫描结果', 'soft-btn', () => {
      ui.repo = null; ui.repoItems = []; repoSection.hidden = true; repoInput.value = '';
      clearRepoBtn.hidden = true;
      marketSection.hidden = false;
    });
    clearRepoBtn.hidden = true;
    repoBar.append(repoLabel, repoInput, scanBtn, clearRepoBtn);
    panel.appendChild(repoBar);

    const warningBox = el('div');
    const marketSection = el('section');
    marketSection.appendChild(el('div', 'mcp-section-title', '技能市场'));
    const marketMeta = el('div', 'ext-market-meta');
    const marketGrid = el('div', 'ext-market-grid');
    marketSection.append(marketMeta, marketGrid);
    panel.append(warningBox, marketSection);

    const repoSection = el('section', 'ext-repo-section');
    repoSection.hidden = true;
    repoSection.appendChild(el('div', 'mcp-section-title', '仓库扫描结果'));
    const repoMeta = el('div', 'ext-market-meta');
    const repoGrid = el('div', 'ext-market-grid');
    repoSection.append(repoMeta, repoGrid);
    panel.appendChild(repoSection);

    function updateSourceButtons() {
      qsa('[data-ext-source]', filter).forEach(button => {
        const active = button.dataset.extSource === ui.source;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }

    async function loadTargets() {
      try {
        const result = await api('/api/skills/targets');
        const loaded = normalizeTargets(result);
        ui.targets = loaded.length ? loaded : targetFallback();
      } catch (_) { ui.targets = targetFallback(); }
    }

    function renderWarnings(warnings) {
      warningBox.innerHTML = '';
      appendWarnings(warningBox, warnings);
    }

    function renderMeta(container, total, cached) {
      container.textContent = '共 ' + (total == null ? 0 : total) + ' 个技能' + (cached ? ' · 当前为缓存结果' : '');
    }

    function cardSourceLabel(item) {
      return item.source_label || item.market || item.source || '技能市场';
    }

    function addMarketBadges(card, item) {
      const meta = el('div', 'ext-market-card-meta');
      meta.appendChild(el('span', 'badge', cardSourceLabel(item)));
      if (item.version) meta.appendChild(el('span', 'badge', 'v' + item.version));
      // 统计徽章仅在数值大于 0 时渲染，彻底清除「安装 0 / 下载 0 / 星标 0」垃圾胶囊。
      const metrics = [
        ['installs', '安装'], ['downloads', '下载'], ['stars', '星标']
      ];
      metrics.forEach(([key, label]) => {
        if (Number(item[key]) > 0) meta.appendChild(el('span', 'badge', label + ' ' + formatCount(item[key])));
      });
      if (item.installed || item.installed_slug) meta.appendChild(el('span', 'badge is-imported', '已安装'));
      card.appendChild(meta);
      // 紧凑标签行：最多展示 4 个，避免标签海撑爆卡片。
      const tags = asArray(item.tags);
      if (tags.length) {
        const tagRow = el('div', 'ext-market-card-meta');
        tags.slice(0, 4).forEach(tag => tagRow.appendChild(el('span', 'badge', typeof tag === 'string' ? tag : (tag.name || tag))));
        card.appendChild(tagRow);
      }
    }

    function addPreview(card, item) {
      const holder = el('div', 'ext-inline-panel');
      holder.hidden = true;
      holder.appendChild(el('div', '', '正文预览加载中…'));
      card.appendChild(holder);
      return async () => {
        if (!holder.hidden) { holder.hidden = true; return; }
        holder.hidden = false;
        holder.innerHTML = '';
        holder.appendChild(el('div', '', '正文预览加载中…'));
        try {
          const payload = {
            market: item.market, repo: item.repo, owner: item.owner, slug: item.slug,
            skill_id: item.skill_id, subpath: item.subpath, url: item.url
          };
          const result = await post('/api/market/skills/preview', payload);
          holder.innerHTML = '';
          holder.appendChild(renderMarkdownBlock(result.body || result.content || ''));
          const files = renderFiles(result.files || item.files);
          if (files) {
            holder.appendChild(el('div', 'field-label', '附带文件'));
            holder.appendChild(files);
          }
        } catch (error) {
          holder.innerHTML = '';
          holder.appendChild(el('div', 'ext-warning', '预览失败：' + errorText(error)));
        }
      };
    }

    // 安装面板构造：不再直接挂卡，由 renderCard 收拢进结构化页脚右侧。
    function addInstaller(item) {
      const holder = el('div', 'ext-inline-panel');
      holder.hidden = true;
      const open = btn(item.installed ? '重新安装' : '安装', 'soft-btn is-sm', () => {
        if (!holder.hidden) { holder.hidden = true; return; }
        holder.hidden = false;
      });

      const fields = el('div', 'ext-install-fields');
      const slugLabel = el('label');
      slugLabel.appendChild(el('span', '', '安装标识 Slug'));
      const slugInput = el('input', 'soft-input');
      slugInput.value = item.installed_slug || item.slug || slugify(item.name) || ('skill-' + Date.now().toString(36));
      slugInput.placeholder = '自定义安装标识';
      slugLabel.appendChild(slugInput);
      const overwriteLabel = el('label');
      const overwrite = el('input');
      overwrite.type = 'checkbox';
      overwrite.checked = Boolean(item.installed);
      overwriteLabel.append(overwrite, ' 覆盖更新');
      fields.append(slugLabel, overwriteLabel);
      holder.appendChild(fields);
      const targetWrap = el('div');
      holder.appendChild(targetWrap);
      const getTargets = appendTargetChooser(targetWrap, ui.targets, ui.targets.filter(target => target.installed).map(target => target.id));
      const confirm = btn('确认安装', 'solid-btn is-sm', async () => {
        const slug = slugInput.value.trim();
        if (!slug) { toast('请填写安装标识'); slugInput.focus(); return; }
        setBusy(confirm, true, '安装中…');
        try {
          const result = await post('/api/market/skills/install', {
            market: item.market, repo: item.repo, owner: item.owner, slug,
            skill_id: item.skill_id, subpath: item.subpath, url: item.url,
            overwrite: overwrite.checked, sync_targets: getTargets()
          });
          item.installed = true;
          item.installed_slug = result.slug || slug;
          holder.hidden = true;
          toast('安装完成' + (result.name ? '：' + result.name : '') + syncResultText(result));
          renderMarketGrid();
          renderRepoGrid();
        } catch (error) { toast('安装失败：' + errorText(error)); }
        finally { setBusy(confirm, false); }
      });
      const actions = el('div', 'ext-market-card-actions');
      actions.appendChild(confirm);
      const toSkills = btn('前往我的技能', 'soft-btn is-sm', () => callGlobal('openCoworkSkillsSheet', []));
      actions.appendChild(toSkills);
      holder.appendChild(actions);
      return { open, holder };
    }

    function renderCard(item) {
      const card = el('article', 'ext-market-card');
      card.dataset.extMarketItem = item.id || item.slug || item.name || '';
      const head = el('div', 'ext-market-card-head');
      head.appendChild(el('strong', '', item.name || item.slug || '未命名技能'));
      const preview = btn('预览', 'soft-btn is-sm', () => { void togglePreview(); });
      head.appendChild(preview);
      card.appendChild(head);
      addMarketBadges(card, item);
      if (item.description || item.summary) card.appendChild(el('div', 'ext-market-desc', item.description || item.summary));
      const togglePreview = addPreview(card, item);
      // 卡片底部收拢为结构化页脚：左侧「查看上游」轻链接，右侧紧凑「安装」按钮，替代通栏大灰条。
      const foot = el('div', 'ext-market-card-foot');
      const link = safeHttpsUrl(item.url || item.homepage);
      if (link) {
        const anchor = el('a', 'ext-foot-link', '查看上游');
        anchor.href = link;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        foot.appendChild(anchor);
      } else {
        foot.appendChild(el('span', 'ext-foot-spacer'));
      }
      const installer = addInstaller(item);
      foot.appendChild(installer.open);
      card.appendChild(foot);
      card.appendChild(installer.holder);
      return card;
    }

    function renderMarketGrid() {
      marketGrid.innerHTML = '';
      if (!ui.items.length) {
        marketGrid.appendChild(el('div', 'empty', '暂无匹配技能，可尝试其他关键词或扫描 GitHub 仓库。'));
        return;
      }
      ui.items.forEach(item => marketGrid.appendChild(renderCard(item)));
    }

    function renderRepoGrid() {
      repoGrid.innerHTML = '';
      if (!ui.repoItems.length) {
        repoGrid.appendChild(el('div', 'empty', '该仓库暂未发现可安装技能。'));
        return;
      }
      ui.repoItems.forEach(item => repoGrid.appendChild(renderCard(item)));
    }

    async function loadMarket(force) {
      const seq = ++ui.requestSeq;
      setBusy(refresh, true, '刷新中…');
      renderWarnings([]);
      try {
        const params = new URLSearchParams({ q: ui.q, source: ui.source, limit: '24', refresh: force ? 'true' : 'false' });
        const result = await api('/api/market/skills?' + params.toString());
        if (seq !== ui.requestSeq) return;
        ui.items = asArray(result.items);
        ui.warnings = asArray(result.warnings);
        ui.cached = Boolean(result.cached);
        renderWarnings(ui.warnings);
        renderMeta(marketMeta, result.total == null ? ui.items.length : result.total, ui.cached);
        renderMarketGrid();
      } catch (error) {
        if (seq !== ui.requestSeq) return;
        ui.items = [];
        renderMarketGrid();
        renderWarnings(['市场加载失败：' + errorText(error)]);
      } finally { if (seq === ui.requestSeq) setBusy(refresh, false); }
    }

    async function scanRepo() {
      const repo = repoInput.value.trim();
      if (!repo) { toast('请输入 GitHub 仓库或目录'); repoInput.focus(); return; }
      setBusy(scanBtn, true, '扫描中…');
      renderWarnings([]);
      try {
        const result = await post('/api/market/skills/inspect-repo', { repo, refresh: false });
        ui.repo = result.repo || repo;
        ui.repoItems = asArray(result.items);
        ui.warnings = asArray(result.warnings);
        renderWarnings(ui.warnings);
        repoSection.hidden = false;
        marketSection.hidden = true;
        clearRepoBtn.hidden = false;
        repoMeta.textContent = '仓库 ' + ui.repo + ' · 共 ' + (result.total == null ? ui.repoItems.length : result.total) + ' 个技能';
        renderRepoGrid();
        toast('仓库扫描完成：发现 ' + ui.repoItems.length + ' 个技能');
      } catch (error) {
        renderWarnings(['仓库扫描失败：' + errorText(error)]);
      } finally { setBusy(scanBtn, false); }
    }

    repoInput.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); void scanRepo(); }
    });
    await loadTargets();
    await loadMarket(false);
  }

  function requiredFields(list) {
    return asArray(list).filter(field => field && field.required !== false);
  }

  function fieldDescriptions(list, kind) {
    return asArray(list).map(field => {
      const name = typeof field === 'string' ? field : (field.name || field.key || '');
      const description = typeof field === 'string' ? '' : (field.description || '');
      return name + (description ? '（' + description + '）' : '') + (kind === '请求头' ? ' 请求头' : '');
    }).filter(Boolean).join('、');
  }

  function serverPrefill(item, targets) {
    const env = {}, headers = {};
    asArray(item.required_env).forEach(field => {
      const name = typeof field === 'string' ? field : (field.name || field.key || '');
      if (name) env[name] = typeof field === 'string' ? '' : (field.value || '');
    });
    asArray(item.required_headers).forEach(field => {
      const name = typeof field === 'string' ? field : (field.name || field.key || '');
      if (name) headers[name] = typeof field === 'string' ? '' : (field.value || '');
    });
    return {
      id: item.id, name: item.name, description: item.description || '',
      transport: item.transport || 'stdio', command: item.command || '', args: asArray(item.args), url: item.url || '',
      env, headers, targets: asArray(item.targets).length ? asArray(item.targets) : installedTargets(targets),
      required_env: requiredFields(item.required_env), required_headers: requiredFields(item.required_headers),
      market: item.market, source_label: item.source_label
    };
  }

  // 供 MCP 中心直接挂载的市场子面板。
  async function renderMcpMarketPanel(container, options) {
    if (!container) return;
    const opts = options || {};
    ensureStyles();
    container.innerHTML = '';
    container.classList.add('ext-mcp-market');
    const ui = { q: '', source: 'all', items: [], targets: [], warnings: [], cached: false, requestSeq: 0 };
    const filter = makeSourceFilter([
      ['all', '全部'], ['curated', '精选模板'], ['registry', '官方 Registry']
    ], ui.source, value => { ui.source = value; updateSources(); void load(false); });
    const search = el('input', 'soft-input ext-market-search');
    search.type = 'search';
    search.placeholder = '搜索 MCP 名称、分类或描述…';
    bindSearch(search, value => { ui.q = value; void load(false); });
    // 主搜索框外包放大镜图标容器，与技能市场保持一致。
    const searchWrap = el('div', 'ext-search-wrap');
    searchWrap.innerHTML = '<span class="ext-search-icon" aria-hidden="true">' + searchIconSvg() + '</span>';
    searchWrap.appendChild(search);
    const refresh = btn('刷新', 'soft-btn', () => void load(true));
    const toolbar = el('div', 'ext-market-toolbar');
    toolbar.append(filter, searchWrap, refresh);
    const warnings = el('div');
    const meta = el('div', 'ext-market-meta');
    const grid = el('div', 'ext-market-grid');
    container.append(toolbar, warnings, meta, grid);

    function updateSources() {
      qsa('[data-ext-source]', filter).forEach(button => {
        const active = button.dataset.extSource === ui.source;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }

    function importToForm(item) {
      if (typeof opts.onInstallToForm !== 'function') { toast('MCP 编辑表单暂不可用'); return; }
      opts.onInstallToForm(serverPrefill(item, ui.targets));
    }

    function renderCard(item) {
      const card = el('article', 'ext-market-card');
      const head = el('div', 'ext-market-card-head');
      head.appendChild(el('strong', '', item.name || item.id));
      card.appendChild(head);
      const badges = el('div', 'ext-market-card-meta');
      if (item.category) badges.appendChild(el('span', 'badge', item.category));
      badges.appendChild(el('span', 'badge', item.source_label || item.market || 'MCP 市场'));
      if (item.transport) badges.appendChild(el('span', 'badge', item.transport));
      if (item.version) badges.appendChild(el('span', 'badge', 'v' + item.version));
      if (item.installed) badges.appendChild(el('span', 'badge is-imported', '已托管'));
      card.appendChild(badges);
      if (item.description) card.appendChild(el('div', 'ext-market-desc', item.description));
      const summary = item.transport === 'stdio'
        ? [item.command || '', ...asArray(item.args)].filter(Boolean).join(' ')
        : (item.url || '');
      if (summary) card.appendChild(el('div', 'card-sub mono', summary));
      const needsEnv = requiredFields(item.required_env);
      const needsHeaders = requiredFields(item.required_headers);
      const requiredBadges = el('div', 'ext-market-card-meta');
      needsEnv.forEach(field => requiredBadges.appendChild(el('span', 'badge', 'ENV · ' + (typeof field === 'string' ? field : (field.name || field.key || '')))));
      needsHeaders.forEach(field => requiredBadges.appendChild(el('span', 'badge', 'HEADER · ' + (typeof field === 'string' ? field : (field.name || field.key || '')))));
      if (requiredBadges.children.length) card.appendChild(requiredBadges);
      if (needsEnv.length || needsHeaders.length) {
        const hint = el('div', 'ext-prefill-hint');
        hint.textContent = '需要填写：' + [fieldDescriptions(needsEnv, '环境变量'), fieldDescriptions(needsHeaders, '请求头')].filter(Boolean).join('；');
        card.appendChild(hint);
      }
      const homepage = safeHttpsUrl(item.homepage || item.url);
      if (homepage && item.transport !== 'stdio') {
        const anchor = el('a', '', '查看上游');
        anchor.href = homepage;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        card.appendChild(anchor);
      }
      const actions = el('div', 'ext-market-card-actions');
      if (!needsEnv.length && !needsHeaders.length) {
        const quick = btn('一键导入并同步', 'solid-btn is-sm', async () => {
          setBusy(quick, true, '导入中…');
          try {
            const prefill = serverPrefill(item, ui.targets);
            const result = await post('/api/market/mcp/install', {
              id: prefill.id, name: prefill.name, transport: prefill.transport,
              command: prefill.command, args: prefill.args, url: prefill.url,
              env: prefill.env, headers: prefill.headers, targets: prefill.targets,
              description: prefill.description, sync_now: true
            });
            item.installed = true;
            toast('已导入并同步「' + (item.name || item.id) + '」');
            if (typeof opts.onInstalled === 'function') opts.onInstalled(result, item);
            render();
          } catch (error) { toast('导入失败：' + errorText(error)); }
          finally { setBusy(quick, false); }
        });
        actions.appendChild(quick);
      }
      actions.appendChild(btn(needsEnv.length || needsHeaders.length ? '填写配置并导入' : '配置后导入', 'soft-btn is-sm', () => importToForm(item)));
      card.appendChild(actions);
      return card;
    }

    function render() {
      grid.innerHTML = '';
      if (!ui.items.length) grid.appendChild(el('div', 'empty', '暂无匹配的 MCP 模板。'));
      else ui.items.forEach(item => grid.appendChild(renderCard(item)));
    }

    async function loadTargets() {
      try {
        const result = await api('/api/mcp/targets');
        const loaded = normalizeTargets(result);
        ui.targets = loaded.length ? loaded : targetFallback();
      } catch (_) { ui.targets = targetFallback(); }
    }

    async function load(force) {
      const seq = ++ui.requestSeq;
      setBusy(refresh, true, '刷新中…');
      warnings.innerHTML = '';
      try {
        const params = new URLSearchParams({ q: ui.q, source: ui.source, limit: '24', refresh: force ? 'true' : 'false' });
        const result = await api('/api/market/mcp?' + params.toString());
        if (seq !== ui.requestSeq) return;
        ui.items = asArray(result.items);
        ui.warnings = asArray(result.warnings);
        ui.cached = Boolean(result.cached);
        appendWarnings(warnings, ui.warnings);
        meta.textContent = '共 ' + (result.total == null ? ui.items.length : result.total) + ' 个模板' + (ui.cached ? ' · 当前为缓存结果' : '');
        render();
      } catch (error) {
        if (seq !== ui.requestSeq) return;
        ui.items = [];
        render();
        appendWarnings(warnings, ['MCP 市场加载失败：' + errorText(error)]);
      } finally { if (seq === ui.requestSeq) setBusy(refresh, false); }
    }

    await Promise.all([loadTargets(), load(false)]);
  }

  function openExtensionsHubSheet(initialTab = 'skills', opts = {}) {
    const options = opts && typeof opts === 'object' ? opts : {};
    if (initialTab === 'mcp-market') return callGlobal('openMcpCenterSheet', [{ ...options, subTab: 'market' }]);
    if (initialTab === 'mcp') return callGlobal('openMcpCenterSheet', [options]);
    if (initialTab === 'plugins') return callGlobal('openPluginsCenterSheet', [options]);
    if (initialTab === 'skills') return callGlobal('openCoworkSkillsSheet', [options]);
    if (initialTab === 'skill-market') return openSkillMarketSheet();
    return openSkillMarketSheet();
  }

  // 侧栏入口共用移动端收起能力，避免不同宿主版本遗漏全局桥接函数。
  window.closeMobileSidebar = function closeMobileSidebar() {
    const sidebar = qs('#sidebar');
    if (!sidebar || !sidebar.classList.contains('is-mobile-open')) return;
    const backdrop = qs('#sidebarBackdrop');
    if (backdrop && typeof backdrop.click === 'function') backdrop.click();
    else sidebar.classList.remove('is-mobile-open');
  };

  window.renderExtensionsHubNav = renderExtensionsHubNav;
  window.openExtensionsHubSheet = openExtensionsHubSheet;
  window.ExtensionsHub = {
    renderMcpMarketPanel,
    openSkillMarketSheet,
    renderExtensionsHubNav,
    openExtensionsHubSheet
  };
})();
