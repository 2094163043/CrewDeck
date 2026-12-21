/**
 * 86_multi_chat_board.js
 * 多对话并排看板：在一个浮层内同时观察 / 操作最多 6 个会话。
 * 设计要点：
 *  - 只依赖宿主已注入的全局（state / apiFetch / renderMarkdown 等），全部做 typeof 防御；
 *  - 状态（已选会话、列数偏好）持久化到 localStorage，刷新页面可恢复；
 *  - 列数随视口自适应，手机端降级为「顶部标签条 + 单面板」，避免横向溢出；
 *  - 已选会话不足一屏列数时补一个「快捷空槽位」，避免单卡留白、矮卡片；
 *  - WebSocket 增量事件只定向刷新命中的面板，且 180ms 防抖；关闭或页面不可见时零定时器。
 */
(() => {
  'use strict';

  /* ==================== 常量与宿主防御 ==================== */

  const STORE_KEY = 'tailai_multichat_v1';
  const MAX_PANELS = 6;
  const DEBOUNCE_MS = 180;

  // 宿主可能尚未注入某个全局，所有访问都走 typeof 判断，绝不抛 ReferenceError
  const getHostState = () => (typeof state !== 'undefined' && state ? state : null);
  const getHostThreads = () => {
    const s = getHostState();
    return s && Array.isArray(s.threads) ? s.threads : [];
  };
  const hostEscape = (value) => {
    if (typeof escapeHtml === 'function') return escapeHtml(String(value == null ? '' : value));
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  };
  const hostRenderMd = (text, threadId, cacheKey) => {
    if (typeof renderMarkdown === 'function') {
      try {
        const key = cacheKey || (threadId ? "mcb_" + threadId : undefined);
        return threadId ? renderMarkdown(text, key, { threadId: String(threadId) }) : renderMarkdown(text);
      } catch (err) { return hostEscape(text); }
    }
    return hostEscape(text);
  };
  const hostStreamProjection = () => {
    if (typeof window !== 'undefined' && window.TailAIStreamProjection) return window.TailAIStreamProjection;
    if (typeof TailAIStreamProjection !== 'undefined' && TailAIStreamProjection) return TailAIStreamProjection;
    return null;
  };
  // streamParts 与宿主同作用域时可直接复用；独立脚本加载时函数声明也会成为全局。
  const hostStreamParts = (body, cacheKey, previous) => {
    if (typeof streamParts !== 'function') return null;
    try {
      const parts = streamParts(body, cacheKey, previous);
      return parts && typeof parts.stable === 'string' && typeof parts.added === 'string' && typeof parts.tail === 'string' ? parts : null;
    } catch (err) { return null; }
  };
  const hostToast = (msg) => { if (typeof showToast === 'function') { try { showToast(msg); } catch (err) {} } };
  // 流式尾段清洗：仅在 streaming/live 态调用，终态整篇渲染不经过，避免半截链接/列表撑高回跳。
  const hostTrimStreamTail = (text) => {
    if (typeof trimStreamTail !== 'function') return String(text == null ? '' : text);
    try { return trimStreamTail(String(text == null ? '' : text)); } catch (err) { return String(text == null ? '' : text); }
  };
  // 标题清洗：与主对话共用 cleanSessionTitle，剥离冗余品牌前缀；宿主未注入时原样返回。
  const hostCleanTitle = (title, thread) => {
    const raw = title == null ? '' : String(title);
    if (typeof cleanSessionTitle !== 'function') return raw;
    try {
      const input = raw.trim() ? raw : '未命名会话';
      const options = thread && typeof thread === 'object' && thread.title_source
        ? { titleSource: thread.title_source } : null;
      const cleaned = cleanSessionTitle(
        input,
        '未命名会话',
        options || (thread && typeof thread === 'object' ? { titleSource: thread.title_source } : {})
      );
      return cleaned == null ? raw : String(cleaned);
    } catch (err) { return raw; }
  };
  const hostPreviewBridge = () => {
    if (typeof window !== 'undefined' && window.TailAIPreviewBridge) return window.TailAIPreviewBridge;
    if (typeof TailAIPreviewBridge !== 'undefined' && TailAIPreviewBridge) return TailAIPreviewBridge;
    return null;
  };
  const hostCopyText = async (text) => {
    if (typeof copyTextSafe === 'function') {
      try { return Boolean(await copyTextSafe(text)); } catch (err) { /* 继续尝试降级复制 */ }
    }
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(String(text || ''));
        return true;
      }
    } catch (err) { /* 无剪贴板权限时返回失败 */ }
    return false;
  };
  const hostOpenPreviewNewTab = (filePath, workspaceDir) => {
    const bridge = hostPreviewBridge();
    if (bridge && typeof bridge.openPreviewInNewTab === 'function') {
      try { bridge.openPreviewInNewTab(filePath, workspaceDir); return; } catch (err) { /* 降级直开 URL */ }
    }
    const url = '/file-preview?raw=' + encodeURIComponent(String(filePath || '')) +
      '&workspace=' + encodeURIComponent(String(workspaceDir || ''));
    try {
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    } catch (err) { /* 弹窗被拦截时静默 */ }
  };
  const hostJump = (id) => { if (typeof selectThread === 'function') { try { selectThread(id); } catch (err) {} } };
  const hostIcon = (engine) => {
    if (typeof iconForEngine !== 'function') return '';
    try { return iconForEngine(engine) || ''; } catch (err) { return ''; }
  };
  const hostIconButtonFeedback = () => {
    if (typeof globalThis !== 'undefined' && globalThis.IconButtonFeedback) return globalThis.IconButtonFeedback;
    if (typeof window !== 'undefined' && window.IconButtonFeedback) return window.IconButtonFeedback;
    return null;
  };

  /* ==================== 图标（内联 SVG，零依赖） ==================== */

  const ICON_PATHS = {
    columns: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M9.5 4.5v15M14.5 4.5v15"/>',
    plus: '<path d="M12 5.5v13M5.5 12h13"/>',
    activity: '<path d="M3.5 12h3.2l2.6 6.2 4.1-12.4 2.4 6.2h4.7"/>',
    x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    search: '<circle cx="11" cy="11" r="6.2"/><path d="M19.8 19.8l-3.9-3.9"/>',
    expand: '<path d="M4.5 9.5v-5h5M19.5 14.5v5h-5M19.5 9.5v-5h-5M4.5 14.5v5h5"/>',
    refresh: '<path d="M19.5 11a7.5 7.5 0 1 0-2.2 5.6"/><path d="M19.5 5.5v5.5H14"/>',
    send: '<path d="M12 19V5.5M6.5 11L12 5.5 17.5 11"/>',
    stop: '<rect x="7.5" y="7.5" width="9" height="9" rx="2"/>'
  };

  function svgIcon(name, size) {
    const body = ICON_PATHS[name] || '';
    const s = Number(size) || 16;
    return '<svg viewBox="0 0 24 24" width="' + s + '" height="' + s + '" fill="none" stroke="currentColor" ' +
      'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>';
  }

  /* ==================== 看板内部状态 ==================== */

  const board = {
    mounted: false,
    open: false,
    loaded: false,
    columns: 'auto',
    threadIds: [],
    mobileActiveId: null,
    addOpen: false,
    el: null,          // <section id="multiChatBoard">
    grid: null,        // .mcb-grid
    tabs: null,        // 手机标签条
    addMenu: null,     // 添加会话下拉
    quick: null,       // 快捷空槽位 / 空状态节点（每轮渲染重建）
    panels: new Map(), // threadId -> { id, card, thread, messages, loading, sending, error, painted }
    drafts: new Map(), // threadId -> 输入框草稿
    timers: new Map()  // threadId -> 防抖定时器
  };

  /* ==================== 持久化 ==================== */

  // 安全读取 localStorage（隐私模式下会抛异常）
  function readStore() {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORE_KEY) : null;
      if (!raw) return null;
      const data = JSON.parse(raw);
      return data && typeof data === 'object' ? data : null;
    } catch (err) { return null; }
  }

  function writeStore() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ threadIds: board.threadIds.slice(), columns: board.columns }));
    } catch (err) { /* 存储不可用时静默降级为内存态 */ }
  }

  function normalizeIds(list) {
    const out = [];
    if (!Array.isArray(list)) return out;
    for (const item of list) {
      const id = String(item == null ? '' : item).trim();
      if (id && !out.includes(id) && out.length < MAX_PANELS) out.push(id);
    }
    return out;
  }

  function normalizeColumns(pref) {
    if (pref === 'auto') return 'auto';
    const n = Number(pref);
    return n === 2 || n === 3 || n === 4 ? n : 'auto';
  }

  // 首次打开时从本地恢复；只执行一次，避免覆盖用户本次操作
  function loadPersisted() {
    if (board.loaded) return;
    board.loaded = true;
    const data = readStore();
    if (!data) return;
    board.threadIds = normalizeIds(data.threadIds);
    board.columns = normalizeColumns(data.columns);
    board.mobileActiveId = board.threadIds[0] || null;
  }

  /* ==================== 列数计算（纯函数） ==================== */

  // pref: 'auto' | 2 | 3 | 4；width: 视口像素宽度；返回实际列数
  function computeEffectiveColumns(pref, width) {
    const w = Number(width) || 0;
    const count = board.threadIds.length;
    // 手机：强制单列，配合顶部标签条切屏
    if (w < 768) return 1;
    // 平板：最多两列，避免卡片过窄
    if (w < 1180) {
      const wanted = pref === 'auto' ? 2 : Number(pref) || 2;
      return Math.min(wanted, 2);
    }
    // 桌面：自动模式跟随已选数量（2~3 列），手动模式限制在 2~4 列
    if (pref === 'auto') return Math.min(Math.max(count, 2), 3);
    return Math.min(Math.max(Number(pref) || 2, 2), 4);
  }

  const viewportWidth = () => (typeof window !== 'undefined' ? Number(window.innerWidth) || 0 : 0);
  const isMobile = () => viewportWidth() < 768;

  /* ==================== 视图骨架 ==================== */

  // 视觉样式统一由 static/app.css 提供；这里仅补充并排输入框的智能分端字号，
  // 桌面 13px、非苹果触屏 13.5px、仅苹果触屏 16px 防 Safari 自动放大。
  const INPUT_STYLE_ID = 'mcb-input-adaptive-style';
  function ensureInputStyle() {
    if (typeof document === 'undefined' || !document) return;
    if (document.getElementById(INPUT_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = INPUT_STYLE_ID;
    style.textContent = `
#multiChatBoard .mcb-input,.mcb-input{font-size:13px}
@media (pointer:coarse){:root:not(.is-apple-touch) #multiChatBoard .mcb-input,:root:not(.is-apple-touch) .mcb-input{font-size:13.5px}}
:root.is-apple-touch #multiChatBoard .mcb-input,:root.is-apple-touch .mcb-input{font-size:16px}
`;
    (document.head || document.documentElement).appendChild(style);
  }
  const TOOLBAR = [
    '<header class="mcb-bar">',
    '<div class="mcb-bar-left">',
    '<span class="mcb-brand-ic">' + svgIcon('columns', 18) + '</span>',
    '<h2>多对话并排</h2>',
    '<span class="mcb-count" id="mcbCount">0 / ' + MAX_PANELS + '</span>',
    '</div>',
    '<div class="mcb-bar-tools">',
    '<button type="button" class="mcb-btn" id="mcbAddBtn">' + svgIcon('plus') + '<span>添加对话</span></button>',
    '<button type="button" class="mcb-btn" id="mcbRunningBtn">' + svgIcon('activity') + '<span>载入运行中</span>' +
      '<span class="mcb-badge" id="mcbRunningBadge" hidden></span></button>',
    '<div class="mcb-cols" id="mcbCols" role="group" aria-label="列数切换">',
    '<button type="button" data-cols="auto">自动</button>',
    '<button type="button" data-cols="2">2列</button>',
    '<button type="button" data-cols="3">3列</button>',
    '<button type="button" data-cols="4">4列</button>',
    '</div>',
    '</div>',
    '<button type="button" class="mcb-btn mcb-exit-btn" id="mcbExitBtn">' + svgIcon('x') + '<span>退出并排</span></button>',
    '</header>',
    '<div class="mcb-menu" id="mcbAddMenu" hidden>',
    '<div class="mcb-search-wrap">' + svgIcon('search') + '<input type="text" id="mcbSearch" placeholder="搜索会话标题…"></div>',
    '<div class="mcb-search-list" id="mcbSearchList"></div>',
    '</div>',
    '<div class="mcb-tabs" id="mcbTabs" hidden></div>',
    '<div class="mcb-grid" id="mcbGrid"></div>'
  ].join('');

  function mount() {
    if (typeof document === 'undefined' || !document) return null;
    if (board.el && board.mounted) return board.el;
    ensureInputStyle();
    let el = document.getElementById('multiChatBoard');
    if (!el) {
      const stage = document.getElementById('mainStage') || document.body || document.documentElement;
      el = document.createElement('section');
      el.id = 'multiChatBoard';
      el.className = 'mcb-overlay';
      el.hidden = true;
      el.innerHTML = TOOLBAR;
      if (stage && stage.appendChild) stage.appendChild(el);
    }
    board.el = el;
    board.grid = el.querySelector('#mcbGrid');
    board.tabs = el.querySelector('#mcbTabs');
    board.addMenu = el.querySelector('#mcbAddMenu');
    bindShell(el);
    board.mounted = true;
    return el;
  }

  // 只绑定一次的外壳事件（按钮 + 事件委托）
  function bindShell(el) {
    const addBtn = el.querySelector('#mcbAddBtn');
    if (addBtn) addBtn.addEventListener('click', () => toggleAddMenu());
    const runBtn = el.querySelector('#mcbRunningBtn');
    if (runBtn) runBtn.addEventListener('click', () => loadRunningThreads());
    const exitBtn = el.querySelector('#mcbExitBtn');
    if (exitBtn) exitBtn.addEventListener('click', () => close());

    const colsBox = el.querySelector('#mcbCols');
    if (colsBox) {
      colsBox.addEventListener('click', (ev) => {
        const hit = ev.target && ev.target.closest ? ev.target.closest('[data-cols]') : null;
        if (hit) setColumns(hit.dataset.cols);
      });
    }

    const menu = el.querySelector('#mcbAddMenu');
    if (menu) {
      menu.addEventListener('click', (ev) => {
        const row = ev.target && ev.target.closest ? ev.target.closest('[data-add]') : null;
        if (row) { addThread(row.dataset.add); toggleAddMenu(false); }
      });
    }

    const search = el.querySelector('#mcbSearch');
    if (search) search.addEventListener('input', () => renderAddMenu(search.value));

    if (board.tabs) {
      board.tabs.addEventListener('click', (ev) => {
        const tab = ev.target && ev.target.closest ? ev.target.closest('[data-tab]') : null;
        if (tab) setMobileActive(tab.dataset.tab);
      });
    }

    // 视口变化时重算列数与手机标签条
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('resize', () => { if (board.open) render(); });
    }
    // 页面隐藏时立即清空全部防抖定时器，避免后台空转
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', () => { if (document.hidden) clearTimers(); });
      // 点击菜单外部区域自动收起添加菜单
      document.addEventListener('click', (ev) => {
        if (!board.addOpen) return;
        const target = ev && ev.target;
        const insideMenu = board.addMenu && target && board.addMenu.contains ? board.addMenu.contains(target) : false;
        const insideBtn = addBtn && target && addBtn.contains ? addBtn.contains(target) : false;
        if (!insideMenu && !insideBtn) toggleAddMenu(false);
      });
      // 全局 Esc：先收菜单，菜单未开时退出并排
      document.addEventListener('keydown', onKeydown);
    }
    // 看板自身也监听 Esc，方便焦点落在面板内时直接响应
    if (el.addEventListener) el.addEventListener('keydown', onKeydown);
  }

  // Esc 逐级退出；输入法组合态下的 Esc 属于候选词操作，不处理
  function onKeydown(ev) {
    if (!ev || ev.key !== 'Escape') return;
    if (ev.isComposing || ev.keyCode === 229) return;
    if (board.addOpen) {
      if (ev.preventDefault) ev.preventDefault();
      toggleAddMenu(false);
      return;
    }
    if (board.open) {
      if (ev.preventDefault) ev.preventDefault();
      close();
    }
  }

  /* ==================== 主渲染 ==================== */

  function render() {
    if (!board.el) return;
    const mobile = isMobile();
    const cols = computeEffectiveColumns(board.columns, viewportWidth() || 1440);
    const count = board.threadIds.length;

    if (board.grid) {
      board.grid.dataset.cols = String(cols);
      // 供 app.css 的 [data-count="0"] 规则切换单列 / 居中空状态布局
      board.grid.dataset.count = String(count);
      if (board.grid.style && board.grid.style.setProperty) board.grid.style.setProperty('--mcb-cols', String(cols));
    }

    syncToolbar();
    renderTabs(mobile);
    ensureCards();
    const hasGhost = renderQuick(cols, mobile);

    // 行数：手机恒为 1；桌面 / 平板按「卡片 + 空槽位」估算，最多两行，避免卡片被压矮
    if (board.grid) {
      const totalItems = count + (hasGhost ? 1 : 0);
      const rows = !mobile && count > 0 ? Math.max(1, Math.min(2, Math.ceil(totalItems / cols))) : 1;
      board.grid.dataset.rows = String(rows);
    }

    applyMobileVisibility();

    if (board.tabs) board.tabs.hidden = !mobile;
    const colsBox = board.el.querySelector('#mcbCols');
    if (colsBox) colsBox.hidden = mobile;
    if (board.addMenu) board.addMenu.hidden = !board.addOpen;
  }

  function syncToolbar() {
    if (!board.el) return;
    const box = board.el.querySelector('#mcbCols');
    if (box) {
      for (const btn of box.querySelectorAll ? box.querySelectorAll('[data-cols]') : []) {
        const on = String(btn.dataset.cols) === String(board.columns);
        if (btn.classList) btn.classList.toggle('is-active', on);
      }
    }
    const countEl = board.el.querySelector('#mcbCount');
    if (countEl) countEl.textContent = board.threadIds.length + ' / ' + MAX_PANELS;

    const badge = board.el.querySelector('#mcbRunningBadge');
    if (badge) {
      const waiting = getHostThreads().filter((th) => {
        if (!th || !th.id) return false;
        return isThreadRunning(th) && !board.threadIds.includes(String(th.id));
      }).length;
      badge.textContent = String(waiting);
      badge.hidden = waiting === 0;
    }
  }

  function renderTabs(mobile) {
    if (!board.tabs) return;
    if (!mobile || !board.threadIds.length) { board.tabs.innerHTML = ''; return; }
    board.tabs.innerHTML = board.threadIds.map((id) => {
      const th = threadOf(id);
      const title = hostCleanTitle(th.title || id, th) || id;
      const on = id === board.mobileActiveId;
      const running = isThreadRunning(th) || Boolean(board.panels.get(id) && board.panels.get(id).sending);
      return '<button type="button" class="mcb-tab' + (on ? ' is-active' : '') + '" data-tab="' +
        hostEscape(id) + '">' +
        '<span class="mcb-tab-dot' + (running ? ' is-running' : '') + '"></span>' +
        '<span class="mcb-tab-label">' + hostEscape(title) + '</span>' +
        '</button>';
    }).join('');
  }

  // 已有面板复用，新增的创建，删除的销毁
  function ensureCards() {
    if (!board.grid) return;
    for (const id of Array.from(board.panels.keys())) {
      if (!board.threadIds.includes(id)) destroyPanel(id);
    }
    for (const id of board.threadIds) {
      if (!board.panels.has(id)) createPanel(id);
      else syncHead(id);
    }
  }

  function createPanel(id) {
    const card = document.createElement('article');
    card.className = 'mcb-card';
    card.dataset.threadId = id;
    card.innerHTML = cardMarkup(id);
    board.grid.appendChild(card);

    const messageBody = card.querySelector('.mcb-body');
    if (messageBody && messageBody.addEventListener) {
      messageBody.addEventListener('click', (ev) => { handleFileChipActivation(ev, id); });
      messageBody.addEventListener('auxclick', (ev) => { handleFileChipActivation(ev, id); });
    }

    const panel = { id, card, thread: threadOf(id), messages: [], failedDrafts: [], loading: false, sending: false, error: '', painted: false, messageStates: new Map() };
    board.panels.set(id, panel);

    const input = card.querySelector('.mcb-input');
    if (input) {
      input.value = board.drafts.get(id) || '';
      // 中文输入法：composition 期间的 Enter 是候选词确认，绝不能触发发送
      input.addEventListener('compositionstart', () => { card.__ime = true; });
      input.addEventListener('compositionend', () => { card.__ime = false; });
      input.addEventListener('input', () => {
        board.drafts.set(id, input.value);
        autosizeInput(input);
      });
      input.addEventListener('keydown', (ev) => {
        if (ev.isComposing || ev.keyCode === 229 || card.__ime) return;
        if (ev.key === 'Enter' && !ev.shiftKey) {
          if (ev.preventDefault) ev.preventDefault();
          sendMessage(id);
        }
      });
      autosizeInput(input);
    }

    const sendBtn = card.querySelector('.mcb-send');
    if (sendBtn) sendBtn.addEventListener('click', () => sendMessage(id));
    const stopBtn = card.querySelector('.mcb-stop');
    if (stopBtn) stopBtn.addEventListener('click', () => stopThread(id));
    const refreshBtn = card.querySelector('.mcb-refresh');
    if (refreshBtn) refreshBtn.addEventListener('click', () => refreshPanel(id));
    const removeBtn = card.querySelector('.mcb-remove');
    if (removeBtn) removeBtn.addEventListener('click', () => removeThread(id));
    const fullBtn = card.querySelector('.mcb-full');
    if (fullBtn) fullBtn.addEventListener('click', () => {
      close();
      hostJump(id);
    });

    syncHead(id);
  }

  // 看板文件胶囊事件委托：与主对话 90_events_init.js 行为一致（预览直达 / 修饰键新标签 / 复制降级）。
  async function handleFileChipActivation(ev, id) {
    if (!ev) return;
    const isAux = ev.type === 'auxclick';
    if (isAux && ev.button !== 1) return;
    const target = ev.target;
    const chip = target && target.closest ? target.closest('.md-file-chip, .file-badge') : null;
    if (!chip) return;
    const data = chip.dataset || {};
    const badgePath = data.copyPath || '';
    // conversation:// 等非文件胶囊没有 copy-path，保持原有行为不拦截。
    if (!badgePath) return;
    // 阻断冒泡，避免主工作台 document.body 上的全局 [data-copy-path] 委托重复处理。
    if (ev.stopPropagation) ev.stopPropagation();
    if (ev.preventDefault) ev.preventDefault();
    const cls = chip.classList;
    const hasClass = (name) => Boolean(cls && typeof cls.contains === 'function' && cls.contains(name));
    // 目录胶囊直接复制并明确提示目录路径，不进入预览。
    if (hasClass('is-dir') || data.fileKind === 'dir') {
      hostToast(await hostCopyText(badgePath) ? '已复制目录路径' : '复制失败');
      return;
    }
    // 本地未同步 Windows 图片不可预览：保持复制并提示。
    if (hasClass('is-local-win-img')) {
      hostToast(await hostCopyText(badgePath) ? '已复制文件路径' : '复制失败');
      return;
    }
    // Shift/Alt 强复制修饰键：直接复制文件路径。
    if (ev.shiftKey || ev.altKey) {
      hostToast(await hostCopyText(badgePath) ? '已复制文件路径' : '复制失败');
      return;
    }
    const panel = board.panels.get(id);
    const thread = (panel && panel.thread) || threadOf(id);
    const fallbackThread = threadOf(id);
    const workspaceDir = String((thread && thread.workspace_dir) || (fallbackThread && fallbackThread.workspace_dir) || '');
    // Ctrl/Cmd+点击或中键：在浏览器新标签页打开独立 /file-preview?raw=...
    if (ev.ctrlKey || ev.metaKey || isAux) {
      hostOpenPreviewNewTab(badgePath, workspaceDir);
      return;
    }
    // 普通左键：预览面板直达该文件，失败时降级复制并给出具体原因。
    const bridge = hostPreviewBridge();
    if (bridge && typeof bridge.openPreviewByPath === 'function') {
      try {
        const res = await bridge.openPreviewByPath(badgePath, workspaceDir);
        if (res && res.ok === true) return;
        const copied = await hostCopyText(badgePath);
        const reason = res && res.reason ? String(res.reason) : '';
        if (copied) hostToast(reason ? reason + '，已复制路径' : '无法预览，已复制文件路径');
        else hostToast(reason ? reason + '，复制失败' : '无法预览，复制失败');
        return;
      } catch (err) { /* 预览异常时走下方降级复制 */ }
    }
    const copiedFallback = await hostCopyText(badgePath);
    hostToast(copiedFallback
      ? (bridge && typeof bridge.openPreviewByPath === 'function' ? '无法预览，已复制文件路径' : '已复制文件路径')
      : '复制失败');
  }

  function cardMarkup(id) {
    const th = threadOf(id);
    const title = hostCleanTitle(th.title || id, th) || id;
    return [
      '<div class="mcb-head">',
      '<span class="mcb-engine">' + hostIcon(th.engine) + '</span>',
      // 行首单槽位：运行态由 syncHead 切换为高对比转圈独占，空闲态不再叠加蓝色小圆点，避免双蓝点贴脸。
      '<span class="mcb-run-slot" hidden title="正在运行"><i class="spin-ring"></i></span>',
      '<span class="mcb-title" title="' + hostEscape(title) + '">' + hostEscape(title) + '</span>',
      '<span class="mcb-live-pill" hidden>运行中</span>',
      '<div class="mcb-head-acts">',
      '<button type="button" class="mcb-icon-btn mcb-full" title="全屏查看" aria-label="全屏查看">' + svgIcon('expand') + '</button>',
      '<button type="button" class="mcb-icon-btn mcb-refresh" title="刷新消息" aria-label="刷新消息">' + svgIcon('refresh') + '</button>',
      '<button type="button" class="mcb-icon-btn mcb-remove" title="移出并排" aria-label="移出并排">' + svgIcon('x') + '</button>',
      '</div>',
      '</div>',
      '<div class="mcb-body"><div class="mcb-wait">加载中…</div></div>',
      '<div class="mcb-foot"><div class="mcb-composer">',
      '<textarea class="mcb-input" rows="1" placeholder="输入消息…"></textarea>',
      '<div class="mcb-composer-acts">',
      '<button type="button" class="mcb-stop" title="停止生成" aria-label="停止生成" hidden>' + svgIcon('stop') + '</button>',
      '<button type="button" class="mcb-send" title="发送" aria-label="发送">' + svgIcon('send') + '</button>',
      '</div>',
      '</div></div>'
    ].join('');
  }

  function destroyPanel(id) {
    const panel = board.panels.get(id);
    if (!panel) return;
    const feedback = hostIconButtonFeedback();
    if (panel.card) {
      const refreshBtn = panel.card.querySelector('.mcb-refresh');
      if (refreshBtn && feedback) feedback.restore(refreshBtn, { restoring: false });
      if (panel.card.remove) panel.card.remove();
    }
    board.panels.delete(id);
  }

  // 输入框自适应高度：1~4 行，最高 112px；无 scrollHeight 的测试桩退化为单行
  function autosizeInput(input) {
    if (!input || !input.style) return;
    const max = 112;
    const min = 32;
    // 空输入框直接锁定单行高度，避免浏览器测量误差把同排卡片输入栏撑高
    if (!input.value) {
      input.style.height = min + 'px';
      input.style.overflowY = 'hidden';
      return;
    }
    // 有内容时先归零再量高，删除多行文字后才能缩回单行
    input.style.height = 'auto';
    const measured = Number(input.scrollHeight) || 0;
    const height = Math.max(min, Math.min(max, measured));
    input.style.height = height + 'px';
    input.style.overflowY = height >= max ? 'auto' : 'hidden';
  }

  function applyMobileVisibility() {
    const mobile = isMobile();
    if (mobile && board.threadIds.length && !board.threadIds.includes(board.mobileActiveId)) {
      board.mobileActiveId = board.threadIds[0];
    }
    if (board.tabs && mobile) {
      for (const btn of board.tabs.querySelectorAll ? board.tabs.querySelectorAll('[data-tab]') : []) {
        if (btn.classList) btn.classList.toggle('is-active', btn.dataset.tab === board.mobileActiveId);
      }
    }
    for (const [id, panel] of board.panels) {
      panel.card.hidden = mobile && id !== board.mobileActiveId;
    }
  }

  function setMobileActive(id) {
    if (!board.threadIds.includes(id)) return;
    board.mobileActiveId = id;
    applyMobileVisibility();
    renderTabs(true);
  }

  /* ==================== 面板数据 ==================== */

  function threadOf(id) {
    const list = getHostThreads();
    const found = list.find((t) => t && String(t.id) === String(id));
    const panel = board.panels.get(id);
    return found || (panel && panel.thread) || { id, title: '未命名会话', engine: '' };
  }

  function isThreadRunning(th) {
    if (!th) return false;
    return Boolean(th.running) || th.status === 'running' || th.status === 'streaming';
  }

  /* ==================== 后端轮次终态消费 ==================== */

  // turn_outcome 是后端 canonical 契约；仅在此做标准化到现有消息组件的兼容投影。
  function canonicalTurnOutcome(raw) {
    const value = typeof raw === 'string' ? { outcome: raw } : raw;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const name = String(value.outcome || (value.is_effective_done === true ? 'done' : '')).trim().toLowerCase();
    const states = {
      done: { outcome: 'completed', canonicalOutcome: 'done', reason: 'completed' },
      completed: { outcome: 'completed', canonicalOutcome: 'done', reason: 'completed' },
      waiting: { outcome: 'awaiting_input', canonicalOutcome: 'waiting', reason: 'awaiting_input' },
      awaiting_input: { outcome: 'awaiting_input', canonicalOutcome: 'waiting', reason: 'awaiting_input' },
      running: { outcome: 'pending', canonicalOutcome: 'running', reason: 'running' },
      interrupted: { outcome: 'interrupted', canonicalOutcome: 'interrupted', reason: 'status_interrupted' },
      error: { outcome: 'failed', canonicalOutcome: 'error', reason: 'status_failed' },
      failed: { outcome: 'failed', canonicalOutcome: 'error', reason: 'status_failed' },
      idle: { outcome: 'pending', canonicalOutcome: 'idle', reason: 'not_terminal' }
    };
    const state = states[name];
    if (!state) return null;
    return {
      outcome: state.outcome,
      canonicalOutcome: state.canonicalOutcome,
      source: 'turn_outcome',
      reason: String(value.reason || state.reason),
      isEffectiveDone: state.canonicalOutcome === 'done',
      isInterrupted: state.canonicalOutcome === 'interrupted',
      isFailed: state.canonicalOutcome === 'error',
      isAwaitingInput: state.canonicalOutcome === 'waiting',
      planTailExempt: value.plan_tail_exempt === true,
      inboxKind: String(value.inbox_kind || '')
    };
  }

  function threadOutcome(panel, th) {
    const canonical = canonicalTurnOutcome(th && th.turn_outcome)
      || canonicalTurnOutcome(panel && panel.thread && panel.thread.turn_outcome)
      || canonicalTurnOutcome(panel && panel.turn_outcome);
    if (canonical) return canonical;
    return fallbackTurnOutcome(null, th);
  }

  function panelIsRunning(panel, th) {
    const outcome = threadOutcome(panel, th);
    if (outcome.source === 'turn_outcome') return outcome.canonicalOutcome === 'running';
    return (isThreadRunning(th) || panel.sending) && !outcome.isInterrupted && !outcome.isFailed && !outcome.isAwaitingInput;
  }

  function syncHead(id, forceBottom = false) {
    const panel = board.panels.get(id);
    if (!panel) return;
    let th = threadOf(id);
    // 刷新接口带回的 canonical 终态优先于宿主列表中的旧基础字段。
    if (!th.turn_outcome && panel.thread && panel.thread.turn_outcome) {
      th = Object.assign({}, panel.thread, th, { turn_outcome: panel.thread.turn_outcome });
    }
    panel.thread = th;
    const outcome = threadOutcome(panel, th);
    const abnormal = outcome.isInterrupted || outcome.isFailed || outcome.isAwaitingInput;
    const card = panel.card;
    const title = hostCleanTitle(String(th.title || '').trim() || '未命名会话', th);
    const titleEl = card.querySelector('.mcb-title');
    if (titleEl) {
      titleEl.textContent = title;
      if (titleEl.setAttribute) titleEl.setAttribute('title', title);
    }
    const icEl = card.querySelector('.mcb-engine');
    if (icEl) icEl.innerHTML = hostIcon(th.engine);
    const running = outcome.source === 'turn_outcome' ? outcome.canonicalOutcome === 'running'
      : (isThreadRunning(th) || panel.sending) && !abnormal;
    if (card.classList) {
      card.classList.toggle('is-running', running);
      card.classList.toggle('is-interrupted', outcome.isInterrupted || outcome.isFailed);
    }
    // 运行态行首单槽位：转圈与引擎图标互斥展示，空闲时转圈隐藏、仅保留清晰引擎图标。
    const runSlot = card.querySelector('.mcb-run-slot');
    if (runSlot) runSlot.hidden = !running;
    const pill = card.querySelector('.mcb-live-pill');
    if (pill) {
      pill.hidden = !running && !abnormal && !outcome.isEffectiveDone;
      pill.textContent = running ? '运行中' : outcome.isEffectiveDone ? '完成'
        : outcome.isFailed ? '异常' : outcome.isAwaitingInput
          ? ((outcome.inboxKind || outcome.inbox_kind) === 'needs_confirm' ? '待确认' : '待回答')
          : abnormal ? '已中断' : '';
      pill.className = 'mcb-live-pill' + (abnormal && !outcome.isAwaitingInput ? ' mcb-err' : '');
      pill.dataset.mcbOutcome = outcome.canonicalOutcome || outcome.outcome;
      pill.dataset.mcbOutcomeReason = outcome.reason;
      if (outcome.planTailExempt) pill.dataset.mcbTurnOutcomePlanTailExempt = '1';
      else delete pill.dataset.mcbTurnOutcomePlanTailExempt;
    }
    const stopBtn = card.querySelector('.mcb-stop');
    if (stopBtn) stopBtn.hidden = !running;
    const sendBtn = card.querySelector('.mcb-send');
    if (sendBtn) sendBtn.disabled = Boolean(panel.sending);
    renderMessages(id, forceBottom);
  }

  // 缺少后端 canonical 终态时，只映射基础 status；规划、正文长度与问句等启发式全部留给后端。
  function fallbackTurnOutcome(msg, thread) {
    const source = msg && typeof msg === 'object' ? msg : {};
    const ctx = thread && typeof thread === 'object' ? thread : {};
    const text = (value) => String(value == null ? '' : value).trim().toLowerCase();
    const statuses = [source.status, ctx.status, source.last_status, ctx.last_status].map(text).filter(Boolean);
    const status = statuses[0] || '';
    const result = (outcome, canonicalOutcome, reason) => ({
      outcome, canonicalOutcome, reason, source: 'status',
      isEffectiveDone: canonicalOutcome === 'done',
      isInterrupted: canonicalOutcome === 'interrupted',
      isFailed: canonicalOutcome === 'error',
      isAwaitingInput: canonicalOutcome === 'waiting',
      planTailExempt: false,
      inboxKind: ''
    });
    if (statuses.some(value => ['interrupted', 'stopped', 'cancelled', 'canceled'].includes(value))) {
      return result('interrupted', 'interrupted', 'status_interrupted');
    }
    if (statuses.some(value => ['error', 'failed'].includes(value))) return result('failed', 'error', 'status_failed');
    if (['waiting', 'awaiting_input'].includes(status)) return result('awaiting_input', 'waiting', 'awaiting_input');
    if (['done', 'completed', 'success', 'succeeded'].includes(status)) return result('completed', 'done', 'completed');
    if (['running', 'streaming', 'pending', 'queued', 'starting'].includes(status) || ctx.running) {
      return result('pending', 'running', 'running');
    }
    return result('pending', 'idle', 'not_terminal');
  }

  function hostTurnOutcome(msg, thread) {
    const canonical = canonicalTurnOutcome(thread && thread.turn_outcome) || canonicalTurnOutcome(msg && msg.turn_outcome);
    if (canonical) return canonical;
    let outcome = null;
    if (typeof effectiveTurnOutcome === 'function') {
      try { outcome = effectiveTurnOutcome(msg, thread); } catch (err) { /* 继续尝试共享投影 */ }
    }
    if (!outcome) {
      const projection = hostStreamProjection();
      if (projection && typeof projection.effectiveTurnOutcome === 'function') {
        try { outcome = projection.effectiveTurnOutcome(msg, thread); } catch (err) { /* 继续尝试投影 */ }
      }
      if (!outcome && projection && typeof projection.projectStreamMessage === 'function') {
        try {
          const projected = projection.projectStreamMessage(msg || {}, { index: 0, thread });
          outcome = projected && projected.outcome;
        } catch (err) { /* 使用本地防御回退 */ }
      }
    }
    if (!outcome) outcome = fallbackTurnOutcome(msg, thread);
    return outcome;
  }

  function hostProjectMessage(msg, options) {
    const projection = hostStreamProjection();
    const canonical = canonicalTurnOutcome(options.thread && options.thread.turn_outcome) || canonicalTurnOutcome(msg && msg.turn_outcome);
    if (projection && typeof projection.projectStreamMessage === 'function') {
      try {
        const projected = projection.projectStreamMessage(msg, options);
        if (projected && projected.parsed) {
          if (canonical) projected.outcome = canonical;
          return projected;
        }
      } catch (err) { /* 未加载 / 旧版共享模块时保留原看板解析 */ }
    }
    const parsed = parseMessage(msg);
    return {
      parsed: { content: parsed.text, thinking: parsed.thinking },
      sm: {}, bodyState: { body: parsed.text, provisionalBody: '', promoted: true },
      body: parsed.text, provisionalBody: '', isPromoted: true, thinking: parsed.thinking,
      outcome: hostTurnOutcome(msg, options.thread), isStreaming: msg && msg.status === 'streaming',
      hasThinking: Boolean(parsed.thinking)
    };
  }

  function outcomeStatusPart(outcome) {
    if (outcome.isFailed) return { kind: 'status', tone: 'error', text: '执行失败', outcome: outcome.outcome, reason: outcome.reason };
    if (outcome.isAwaitingInput) return { kind: 'status', tone: 'wait', text: '等待输入', outcome: outcome.outcome, reason: outcome.reason };
    const labels = {
      watchdog_auto_ended: '已中断：看门狗自动结束',
      plan_failed: '已中断：执行计划失败',
      plan_unfinished: '已中断：执行计划未完成',
      inbox_kind: '已中断',
      interruption_error: '已中断'
    };
    return { kind: 'status', tone: 'error', text: labels[outcome.reason] || '已中断', outcome: outcome.outcome, reason: outcome.reason };
  }

  // 解析消息正文与思考内容：优先宿主 extractInlineThink，再兼容 reasoning / thought / thinking
  function parseMessage(msg) {
    let text = typeof msg.content === 'string' ? msg.content : (msg.content == null ? '' : String(msg.content));
    let thinking = typeof msg.thinking === 'string' ? msg.thinking : '';
    if (typeof extractInlineThink === 'function') {
      try {
        const parsed = extractInlineThink(text, thinking);
        if (parsed && typeof parsed === 'object') {
          text = parsed.content == null ? '' : String(parsed.content);
          thinking = parsed.thinking == null ? '' : String(parsed.thinking);
        }
      } catch (err) { /* 宿主解析异常时退回原始字段 */ }
    }
    if (!thinking) {
      const alt = msg.reasoning || msg.thought || msg.thinking || '';
      if (typeof alt === 'string') thinking = alt;
    }
    return { text: text, thinking: thinking };
  }

  // 工具步骤摘要：运行中显示当前工具名，空闲时显示累计步数
  function toolChipMarkup(msg) {
    const events = Array.isArray(msg.tool_events) ? msg.tool_events.filter(Boolean) : [];
    if (!events.length) return '';
    const active = events.find((ev) => /running|pending|started/i.test(String((ev && ev.status) || '')));
    const label = active
      ? '正在运行 ' + (active.title || active.name || '工具') + '…'
      : '已执行 ' + events.length + ' 步工具';
    return svgIcon('activity', 13) + '<span>' + hostEscape(label) + '</span>';
  }

  function typingMarkup() {
    return '<div class="mcb-typing"><span class="mcb-typing-dots"><i></i><i></i><i></i></span><span>正在生成回复…</span></div>';
  }

  function nearBottom(body) {
    const sh = Number(body.scrollHeight) || 0;
    const st = Number(body.scrollTop) || 0;
    const ch = Number(body.clientHeight) || 0;
    if (!sh || !ch) return true;
    return sh - st - ch < 48;
  }

  // 生成稳定的消息节点标识：优先用服务端 / 客户端消息 ID，同角色同索引仅作兜底。
  function messageModels(id, messages, running) {
    const models = [];
    const seen = new Map();
    const panel = board.panels.get(id);
    const thread = panel && panel.thread ? panel.thread : threadOf(id);
    let lastRole = '';
    let lastText = '';
    messages.forEach((msg, index) => {
      const item = msg || {};
      const role = item.role || item.sender || 'assistant';
      const baseKey = String(item.id != null ? item.id : (item.message_id != null ? item.message_id :
        (item.client_id != null ? item.client_id : role + ':' + index)));
      const seenCount = seen.get(baseKey) || 0;
      seen.set(baseKey, seenCount + 1);
      const key = baseKey + ':' + seenCount;
      const projected = role === 'user' ? null : hostProjectMessage(item, { index, thread });
      const parsed = projected ? projected.parsed : parseMessage(item);
      const parsedText = projected ? parsed.content : parsed.text;
      const text = String(parsedText == null ? '' : parsedText);
      const thinking = String(parsed.thinking || '');
      const body = projected ? String(projected.body || '') : text;
      const provisionalBody = projected ? String(projected.provisionalBody || '') : '';
      const streaming = role !== 'user' && Boolean((projected && projected.isStreaming) || item.status === 'streaming');
      const thoughtText = streaming ? hostTrimStreamTail(thinking) : thinking;
      const bodyText = streaming ? hostTrimStreamTail(body) : body;
      const provisionalText = provisionalBody ? hostTrimStreamTail(provisionalBody) : '';
      lastRole = role;
      lastText = role === 'assistant' ? bodyText : '';
      const parts = [];
      if (role === 'user') {
        if (text) parts.push({ kind: 'user', html: hostRenderMd(text, id, 'mcb_' + key) });
      } else {
        if (thoughtText) parts.push({ kind: 'thought', html: hostRenderMd(thoughtText, id, 'mcb_' + key) });
        const chip = toolChipMarkup(item);
        if (chip) parts.push({ kind: 'chip', html: chip });
        // 未晋升的过程文本只进入过程区，绝不占用正式 .mcb-md 正文节点。
        if (provisionalText) parts.push({ kind: 'provisional', html: hostRenderMd(provisionalText, id, 'mcb_' + key), body: provisionalText, cacheKey: 'mcb_' + key, stream: true });
        if (bodyText) parts.push({ kind: 'md', html: hostRenderMd(bodyText, id, 'mcb_' + key), body: bodyText, cacheKey: 'mcb_' + key, stream: streaming });
        if (projected && (projected.outcome.isInterrupted || projected.outcome.isFailed || projected.outcome.isAwaitingInput)) {
          parts.push(outcomeStatusPart(projected.outcome));
        }
        if (item.error_text) parts.push({ kind: 'error', text: String(item.error_text) });
      }
      if (!parts.length) return;
      // 运行中（streaming）始终展开，整轮结束（非 streaming）才默认收起；与正文是否已出现无关，避免中途折叠再回弹。
      const defaultThoughtOpen = role !== 'user' && item.status === 'streaming';
      models.push({
        key,
        role,
        signature: JSON.stringify([role, item.status || '', defaultThoughtOpen, parts]),
        parts,
        defaultThoughtOpen
      });
    });
    return { models, showTyping: running && (lastRole === 'user' || !(lastRole === 'assistant' && lastText)) };
  }

  // 仅用 DOM 桩已有的基础接口组装消息节点，思考 details 由工厂单独创建以便跨刷新复用。
  function createMessagePart(part, rememberToggle) {
    const node = document.createElement(part.kind === 'thought' ? 'details' : 'div');
    let content = null;
    if (part.kind === 'user') {
      node.className = 'mcb-bubble-user';
      content = document.createElement('div');
      content.className = 'mcb-md';
      content.innerHTML = part.html;
      node.appendChild(content);
    } else if (part.kind === 'thought') {
      node.className = 'mcb-thought';
      const summary = document.createElement('summary');
      summary.className = 'mcb-thought-sum';
      summary.textContent = '思考过程';
      content = document.createElement('div');
      content.className = 'mcb-thought-body mcb-md';
      content.innerHTML = part.html;
      node.appendChild(summary);
      node.appendChild(content);
      // toggle 也会由程序设置 open 异步触发，只有摘要点击意图才代表用户手动操作。
      summary.addEventListener('click', () => { rememberToggle.userTogglePending = true; });
      node.addEventListener('toggle', () => {
        if (!rememberToggle.userTogglePending) return;
        rememberToggle.userTogglePending = false;
        rememberToggle.open = Boolean(node.open);
        rememberToggle.touched = true;
      });
    } else if (part.kind === 'provisional') {
      node.className = 'mcb-thought mcb-provisional';
      node.dataset.mcbProvisionalBody = '1';
      const label = document.createElement('div');
      label.className = 'mcb-thought-sum';
      label.textContent = '过程';
      content = document.createElement('div');
      content.className = 'mcb-thought-body mcb-md';
      content.innerHTML = part.html;
      node.appendChild(label);
      node.appendChild(content);
    } else if (part.kind === 'status') {
      node.className = part.tone === 'wait' ? 'mcb-wait' : 'mcb-err';
      node.dataset.mcbOutcome = part.outcome;
      node.dataset.mcbOutcomeReason = part.reason;
      node.textContent = part.text;
    } else {
      if (part.kind === 'md') {
        node.className = 'mcb-md';
        content = node;
      }
      if (part.kind === 'chip') {
        node.className = 'mcb-tool-chip';
        node.innerHTML = part.html;
      }
      if (part.kind === 'error') {
        node.className = 'mcb-err';
        node.textContent = part.text;
      }
    }
    const rendered = { node, content, kind: part.kind };
    if (part.kind === 'md') updateMarkdownContent(rendered, part);
    return rendered;
  }

  function htmlFragment(html) {
    if (typeof document === 'undefined' || !document.createElement) return null;
    try {
      const template = document.createElement('template');
      template.innerHTML = html;
      return template.content ? Array.from(template.content.childNodes) : null;
    } catch (err) { return null; }
  }

  function replaceContentHtml(node, html) {
    const nodes = htmlFragment(html);
    if (nodes) {
      for (const child of Array.from(node.childNodes)) child.remove();
      for (const child of nodes) node.appendChild(child);
    } else {
      node.innerHTML = html;
    }
    node.__mcbHtml = html;
  }

  // 无宿主 morph 时按相同标签原位差量；段落与行内 code/strong 节点不会因增字被销毁。
  function reconcileContentNodes(node, nextNodes) {
    while (node.childNodes.length > nextNodes.length) node.lastChild.remove();
    nextNodes.forEach((next, index) => {
      const current = node.childNodes[index];
      if (!current) { node.appendChild(next); return; }
      const sameType = current.nodeType === next.nodeType;
      const sameTag = (current.tagName || current.nodeName) === (next.tagName || next.nodeName);
      if (!sameType || !sameTag) {
        if (current.replaceWith) current.replaceWith(next);
        else { current.remove(); node.appendChild(next); }
        return;
      }
      if (current.nodeType === 3) {
        if (current.textContent !== next.textContent) current.textContent = next.textContent;
        return;
      }
      if (current.attributes && next.attributes) {
        for (const attr of Array.from(current.attributes)) {
          if (!next.hasAttribute(attr.name)) current.removeAttribute(attr.name);
        }
        for (const attr of Array.from(next.attributes)) {
          if (current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value);
        }
      }
      reconcileContentNodes(current, Array.from(next.childNodes));
    });
  }

  function updateThoughtContent(rendered, part) {
    const content = rendered.content;
    if (!content || content.__mcbHtml === part.html) return;
    const nodes = htmlFragment(part.html);
    if (nodes) {
      if (typeof morph === 'function') {
        const next = content.cloneNode ? content.cloneNode(false) : document.createElement(content.tagName.toLowerCase());
        for (const child of nodes) next.appendChild(child);
        try { morph(content, next); } catch (err) { reconcileContentNodes(content, nodes); }
      } else {
        reconcileContentNodes(content, nodes);
      }
    } else {
      // 极端宿主无法解析 HTML 时保留旧降级行为，正常 Markdown 输出不会走到这里。
      content.innerHTML = part.html;
    }
    content.__mcbHtml = part.html;
  }

  // 仅在正文追加时推进 streamParts 的稳定前缀；旧稳定节点原样保留，只重建尾部。
  function updateMarkdownContent(rendered, part) {
    const content = rendered.content;
    const previous = content.__mcbProse;
    if (content.__mcbHtml === part.html && Boolean(previous) === Boolean(part.stream)) return;
    // 流式态交给 streamParts 前同样先清洗尾段，宿主未提供 streamParts 时也与 part.html 保持一致。
    const body = part.stream ? hostTrimStreamTail(part.body) : part.body;
    const reusable = part.stream && previous && body.startsWith(previous.body);
    const parts = part.stream ? hostStreamParts(body, part.cacheKey, reusable ? previous.parts : null) : null;
    if (parts && reusable && content.childNodes.length >= previous.stableNodes) {
      const added = htmlFragment(parts.added);
      const tail = htmlFragment(parts.tail);
      if (added && tail) {
        let offset = previous.stableNodes;
        while (content.childNodes.length > offset) content.lastChild.remove();
        for (const child of added) content.appendChild(child);
        for (const child of tail) content.appendChild(child);
        content.__mcbHtml = parts.stable + parts.tail;
        content.__mcbProse = { body, parts, stableNodes: offset + added.length };
        return;
      }
    }
    const html = parts ? parts.stable + parts.tail : part.html;
    replaceContentHtml(content, html);
    const stable = parts ? htmlFragment(parts.stable) : null;
    content.__mcbProse = parts ? { body, parts, stableNodes: stable ? stable.length : 0 } : null;
  }

  function updateMessagePart(rendered, part) {
    if (rendered.kind === 'md') {
      updateMarkdownContent(rendered, part);
    } else if (rendered.kind === 'user') {
      if (rendered.content && rendered.content.__mcbHtml !== part.html) {
        rendered.content.innerHTML = part.html;
        rendered.content.__mcbHtml = part.html;
      }
    } else if (rendered.kind === 'thought' || rendered.kind === 'provisional') {
      updateThoughtContent(rendered, part);
    } else if (rendered.kind === 'chip' && rendered.node.__mcbHtml !== part.html) {
      rendered.node.__mcbHtml = part.html;
      rendered.node.innerHTML = part.html;
    } else if ((rendered.kind === 'error' || rendered.kind === 'status') && rendered.node.textContent !== part.text) {
      rendered.node.textContent = part.text;
      if (rendered.kind === 'status') {
        rendered.node.dataset.mcbOutcome = part.outcome;
        rendered.node.dataset.mcbOutcomeReason = part.reason;
      }
    }
  }

  // 按顺序移动 / 新增节点，再移除多余节点；appendChild 移动已有节点不会销毁它。
  function reconcileChildren(parent, nodes) {
    const wanted = new Set(nodes);
    nodes.forEach((node, index) => {
      if (parent.children[index] !== node) parent.appendChild(node);
    });
    for (const child of Array.from(parent.children)) {
      if (!wanted.has(child) && child.remove) child.remove();
    }
  }

  function reconcileMessage(panel, model) {
    let state = panel.messageStates.get(model.key);
    if (!state) {
      const preference = {};
      state = { node: document.createElement('div'), preference, parts: [], signature: '' };
      state.node.className = 'mcb-msg ' + (model.role === 'user' ? 'is-user' : 'is-assistant');
      state.node.dataset.mcbMsgId = model.key;
      panel.messageStates.set(model.key, state);
    }
    if (state.signature !== model.signature) {
      const parts = [];
      model.parts.forEach((part) => {
        let rendered = state.parts[parts.length];
        if (!rendered || rendered.kind !== part.kind) {
          rendered = createMessagePart(part, state.preference);
          parts.push(rendered);
        } else {
          updateMessagePart(rendered, part);
          parts.push(rendered);
        }
      });
      for (const removed of state.parts.slice(parts.length)) {
        if (removed.node.remove) removed.node.remove();
      }
      state.parts = parts;
      reconcileChildren(state.node, parts.map((part) => part.node));
      const thought = parts.find((part) => part.kind === 'thought');
      if (thought) {
        const nextOpen = state.preference.touched ? state.preference.open : model.defaultThoughtOpen;
        // 仅在实际状态变化时写入 open，避免运行中正文/签名刷新重复赋值触发无意义的 toggle 往返。
        if (thought.node.open !== nextOpen) thought.node.open = nextOpen;
      }
      state.signature = model.signature;
    }
    return state.node;
  }

  function createMessageExtra(part) {
    const node = document.createElement(part.kind === 'failed' ? 'details' : 'div');
    if (part.kind === 'error') {
      node.className = 'mcb-err';
      node.textContent = part.text;
    } else if (part.kind === 'wait') {
      node.className = 'mcb-wait';
      node.textContent = part.text;
    } else if (part.kind === 'typing') {
      node.innerHTML = typingMarkup();
    } else {
      node.className = 'mcb-failed-draft';
      node.innerHTML = '<summary>发送失败原文（未覆盖当前输入）</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere">' +
        hostEscape(part.text) + '</pre><div class="mcb-err">' + hostEscape(part.reason || '') + '</div>';
    }
    return node;
  }

  // 正文优先用宿主的 Markdown 渲染，思考过程折叠展示；消息按稳定标识局部复用。
  function renderMessages(id, forceBottom = false) {
    const panel = board.panels.get(id);
    if (!panel) return;
    const body = panel.card.querySelector('.mcb-body');
    if (!body) return;
    const running = panelIsRunning(panel, panel.thread || threadOf(id));
    // 更新前记录滚动位置与是否贴底：首次渲染、主动发送或贴底时跟随最新，翻阅历史时保持原位。
    const prevScrollTop = body.scrollTop;
    const stick = forceBottom || panel.painted !== true || nearBottom(body);
    const { models, showTyping } = messageModels(id, panel.messages, running);
    const nodes = models.map((model) => reconcileMessage(panel, model));
    reconcileChildren(body, nodes);

    // 消息列表收缩时同步丢弃旧节点状态，避免下次同 ID 误用旧偏好。
    const liveKeys = new Set(models.map((model) => model.key));
    for (const key of Array.from(panel.messageStates.keys())) {
      if (!liveKeys.has(key)) panel.messageStates.delete(key);
    }

    const extras = [];
    if (panel.error) extras.push({ kind: 'error', text: panel.error });
    // 失败原文独立留存：即使用户已开始写新内容，也不会随乐观消息回滚而丢失。
    for (const failed of panel.failedDrafts || []) {
      extras.push({ kind: 'failed', text: failed.text, reason: failed.reason });
    }

    if (showTyping) extras.push({ kind: 'typing' });
    if (!models.length && !extras.length) extras.push({ kind: 'wait', text: panel.loading ? '加载中…' : '暂无消息' });
    for (const extra of extras) body.appendChild(createMessageExtra(extra));

    if (stick) {
      const bottom = Number(body.scrollHeight) || 0;
      if (bottom) body.scrollTop = bottom;
    } else {
      // 非贴底重绘（刷新 / WS 增量等）不改变用户当前阅读位置。
      body.scrollTop = prevScrollTop;
    }
    panel.painted = true;
  }

  async function refreshPanel(id) {
    const panel = board.panels.get(id);
    if (!panel || panel.loading) return;
    panel.loading = true;
    const refreshBtn = panel.card.querySelector('.mcb-refresh');
    const feedback = hostIconButtonFeedback();
    const feedbackKey = 'mcb-refresh:' + id;
    if (refreshBtn && feedback) feedback.setBusy(refreshBtn, { key: feedbackKey });
    try {
      if (typeof apiFetch !== 'function') throw new Error('apiFetch 不可用');
      const data = (await apiFetch('/api/threads/' + encodeURIComponent(id) + '?page=1')) || {};
      panel.thread = data.thread || panel.thread || threadOf(id);
      panel.messages = Array.isArray(data.messages) ? data.messages : [];
      panel.error = '';
    } catch (err) {
      panel.error = '加载失败：' + (err && err.message ? err.message : String(err));
    } finally {
      panel.loading = false;
      if (refreshBtn && feedback && refreshBtn.isConnected !== false) {
        if (!panel.error) feedback.setDone(refreshBtn, { key: feedbackKey, duration: 1200 });
        else feedback.setError(refreshBtn, { key: feedbackKey, title: panel.error });
      } else if (refreshBtn && feedback) {
        feedback.restore(refreshBtn, { restoring: false });
      }
      if (panel.error) hostToast(panel.error);
      const still = board.panels.get(id);
      if (still === panel) syncHead(id);
    }
  }

  // 组装真实发送载荷：后端只认 text，并复用该会话自身的引擎 / 模型 / 权限偏好
  function buildSendPayload(id, text) {
    const th = threadOf(id) || {};
    const payload = { text: text };
    const engine = th.preferred_engine || th.engine || '';
    if (engine) payload.engine = String(engine);
    const model = th.preferred_model || th.model || '';
    if (model) payload.model = String(model);
    const effort = th.preferred_effort || th.effort || '';
    if (effort) payload.effort = String(effort);
    const exitId = th.preferred_exit || th.exit_id || '';
    if (exitId) payload.exit_id = String(exitId);
    if (th.workspace_dir) payload.workspace_dir = String(th.workspace_dir);
    if (th.permission_mode) payload.permission_mode = String(th.permission_mode);
    // 会话正在跑时走排队，避免后端 409 / 覆盖当前轮
    if (isThreadRunning(th)) payload.mode = 'queue';
    return payload;
  }

  // 普通发送没有服务端幂等键：网络/5xx 失败只能恢复原文并阻止盲目重发。
  function isUncertainDelivery(err) {
    const status = Number(err && (err.status || err.statusCode));
    if (status >= 500) return true;
    if (status > 0 && status < 500) return false;
    const message = String(err && err.message || err || '');
    return /timeout|timed?\s*out|abort|network|failed to fetch|fetch failed|502|503|504|econn|offline|中断|超时|网络/i.test(message);
  }

  function restoreFailedDraft(panel, input, rawText) {
    if (!input) return false;
    const current = String(input.value || '');
    // 用户在请求失败前已开始写新内容时，不覆盖它，保留原文供用户复制。
    if (current.trim()) return false;
    input.value = rawText;
    autosizeInput(input);
    board.drafts.set(panel.id, rawText);
    return true;
  }

  function rememberFailedDraft(panel, rawText, reason, uncertain) {
    const failedDrafts = panel.failedDrafts || (panel.failedDrafts = []);
    const duplicate = failedDrafts.some(item => item.text === rawText && item.uncertain === uncertain);
    if (!duplicate) failedDrafts.push({text: rawText, reason, uncertain, ts: Date.now()});
  }

  const uncertainDeliveries = new Map(); // threadId -> 原始文本，刷新核对前不允许静默重发

  async function sendMessage(id) {
    const panel = board.panels.get(id);
    if (!panel || panel.sending) return;
    const input = panel.card.querySelector('.mcb-input');
    const text = input ? String(input.value || '').trim() : '';
    if (!text) return;
    if (uncertainDeliveries.get(id) === text) {
      const warning = '请求可能已送达，请先核对再重试。确认没有重复消息后再点一次发送。';
      panel.error = warning;
      hostToast(warning);
      syncHead(id);
      // 同一文本首次点击仅提示；用户明确确认后的下一次点击才允许重发。
      uncertainDeliveries.set(id, text + '\u0000confirmed');
      return;
    }
    const rawText = input ? String(input.value || '') : text;
    const payload = buildSendPayload(id, text);
    panel.sending = true;
    panel.error = '';
    if (input) { input.value = ''; autosizeInput(input); }
    board.drafts.set(id, '');
    // 乐观插入用户消息，让并排面板即时可见
    const optimistic = { role: 'user', content: rawText };
    panel.messages.push(optimistic);
    // 用户主动发送后期望看到新消息，显式跟随底部；后续非贴底重绘仍会恢复阅读位置。
    syncHead(id, true);
    if (payload.mode === 'queue') hostToast('已加入队列，当前轮结束后自动执行');
    try {
      if (typeof apiFetch !== 'function') throw new Error('apiFetch 不可用');
      await apiFetch('/api/threads/' + encodeURIComponent(id) + '/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      uncertainDeliveries.delete(id);
      panel.failedDrafts = (panel.failedDrafts || []).filter(item => item.text !== rawText);
    } catch (err) {
      const uncertain = isUncertainDelivery(err);
      const reason = err && err.message ? err.message : String(err);
      // 4xx 等明确未受理可移除占位；网络/5xx 保留明确失败态，避免误删已送达消息。
      if (!uncertain) {
        panel.messages = panel.messages.filter(msg => msg !== optimistic);
        uncertainDeliveries.delete(id);
      } else {
        optimistic.failed = true;
        uncertainDeliveries.set(id, text);
      }
      panel.error = '发送失败：' + reason + (uncertain ? '。请求可能已送达，请先核对再重试' : '');
      // 无论是否恢复输入框，都在面板内独立保留完整原文，确保任何失败路径都不丢文。
      rememberFailedDraft(panel, rawText, panel.error, uncertain);
      hostToast(panel.error);
      restoreFailedDraft(panel, input, rawText);
      renderMessages(id);
    } finally {
      panel.sending = false;
      const still = board.panels.get(id);
      if (still === panel) syncHead(id);
    }
  }

  async function stopThread(id) {
    const panel = board.panels.get(id);
    try {
      if (typeof apiFetch !== 'function') throw new Error('apiFetch 不可用');
      await apiFetch('/api/threads/' + encodeURIComponent(id) + '/stop', { method: 'POST' });
      if (panel) panel.sending = false;
      hostToast('已请求停止');
    } catch (err) {
      if (panel) { panel.error = '停止失败：' + (err && err.message ? err.message : String(err)); syncHead(id); }
    }
  }

  /* ==================== 行内快捷列表（空槽位 / 空状态共用） ==================== */

  function quickRows(limit) {
    const pool = getHostThreads().filter((th) => th && th.id && !board.threadIds.includes(String(th.id)));
    const running = pool.filter((th) => isThreadRunning(th));
    const idle = pool.filter((th) => !isThreadRunning(th));
    return running.concat(idle).slice(0, Math.max(0, limit));
  }

  function quickItemMarkup(th) {
    const running = isThreadRunning(th);
    // 行首单槽位：运行态由高对比转圈独占，不再与蓝色引擎图标/小蓝点叠加；引擎来源以小微标挂在右侧运行胶囊前。
    const lead = running
      ? '<span class="mcb-run-slot" title="正在运行"><i class="spin-ring"></i></span>'
      : '<span class="mcb-row-engine">' + hostIcon(th.engine) + '</span>';
    const engMini = running ? '<span class="mcb-row-engine is-mini">' + hostIcon(th.engine) + '</span>' : '';
    const title = hostCleanTitle(th.title || th.id, th) || th.id;
    return '<button type="button" class="mcb-ghost-item" data-ghost-add="' + hostEscape(th.id) + '">' +
      lead +
      '<span class="mcb-ghost-title">' + hostEscape(title) + '</span>' +
      engMini +
      '<span class="mcb-ghost-tag' + (running ? ' is-running' : '') + '">' + (running ? '运行中' : '加入') + '</span>' +
      '</button>';
  }

  function quickListMarkup(limit) {
    const rows = quickRows(limit);
    if (!rows.length) return '<div class="mcb-ghost-empty">暂无可添加的会话</div>';
    return rows.map(quickItemMarkup).join('');
  }

  function quickActionsMarkup() {
    return '<div class="mcb-ghost-foot">' +
      '<button type="button" class="mcb-btn" data-ghost-running>' + svgIcon('activity', 14) + '<span>载入运行中</span></button>' +
      '<button type="button" class="mcb-btn" data-ghost-search>' + svgIcon('search', 14) + '<span>搜索更多对话</span></button>' +
      '</div>';
  }

  // 快捷区事件委托：直接加入 / 载入运行中 / 打开搜索
  function bindQuick(node) {
    if (!node || !node.addEventListener) return;
    node.addEventListener('click', (ev) => {
      const target = ev && ev.target;
      const closest = target && target.closest ? target.closest.bind(target) : null;
      const add = closest ? closest('[data-ghost-add]') : null;
      if (add) { addThread(add.dataset.ghostAdd); return; }
      if (closest && closest('[data-ghost-running]')) { loadRunningThreads(); return; }
      if (closest && closest('[data-ghost-search]')) toggleAddMenu(true);
    });
  }

  // 返回是否挂载了「快捷空槽位」
  function renderQuick(cols, mobile) {
    if (!board.grid) return false;
    if (board.quick) { if (board.quick.remove) board.quick.remove(); board.quick = null; }
    const count = board.threadIds.length;
    let node = null;

    if (count === 0) {
      node = document.createElement('div');
      node.className = 'mcb-empty';
      node.dataset.mcbEmpty = '1';
      node.innerHTML = '<div class="mcb-empty-ic">' + svgIcon('columns', 26) + '</div>' +
        '<h3>尚未加入并排对话</h3>' +
        '<p>从下方挑一个会话，或一键载入运行中的任务</p>' +
        '<div class="mcb-ghost-list">' + quickListMarkup(5) + '</div>' +
        quickActionsMarkup();
      board.grid.appendChild(node);
      bindQuick(node);
      board.quick = node;
      return false;
    }

    // 非手机端对称补槽：整行整除（2 卡 2 列、3 卡 3 列、4 卡 2 列等）不补，
    // 未满列或跨行残缺（1 卡 2 列、3 卡 2 列、2 卡 3 列、5 卡 3 列）补 1 个空槽位
    const needsSlot = count > 0 && count < MAX_PANELS && (count < cols || count % cols !== 0);
    if (mobile || !needsSlot) return false;

    node = document.createElement('div');
    node.className = 'mcb-ghost-slot';
    node.dataset.mcbGhost = '1';
    node.innerHTML = '<div class="mcb-ghost-head">' +
      '<span class="mcb-ghost-ic">' + svgIcon('plus', 18) + '</span>' +
      '<h3>添加并排对话</h3>' +
      '<p>点击下方会话一键加入，最多同时观察 ' + MAX_PANELS + ' 路对话</p>' +
      '</div>' +
      '<div class="mcb-ghost-list">' + quickListMarkup(5) + '</div>' +
      quickActionsMarkup();
    board.grid.appendChild(node);
    bindQuick(node);
    board.quick = node;
    return true;
  }

  /* ==================== 添加会话下拉 ==================== */

  function toggleAddMenu(force) {
    board.addOpen = typeof force === 'boolean' ? force : !board.addOpen;
    if (board.addMenu) board.addMenu.hidden = !board.addOpen;
    if (board.addOpen) {
      renderAddMenu('');
      const search = board.el && board.el.querySelector('#mcbSearch');
      if (search) { search.value = ''; if (search.focus) search.focus(); }
    }
  }

  function renderAddMenu(keyword) {
    const listEl = board.el && board.el.querySelector('#mcbSearchList');
    if (!listEl) return;
    // 添加会话列表也可滚动，重建前保存位置，避免空结果与列表切换导致跳顶。
    const prevScrollTop = listEl.scrollTop;
    const kw = String(keyword || '').trim().toLowerCase();
    const rows = getHostThreads().filter((th) => {
      if (!th || !th.id) return false;
      if (board.threadIds.includes(String(th.id))) return false;
      if (!kw) return true;
      const displayTitle = hostCleanTitle(th.title || '', th);
      return String(th.title || '').toLowerCase().includes(kw) || String(displayTitle).toLowerCase().includes(kw);
    });
    if (!rows.length) {
      listEl.innerHTML = '<div class="mcb-wait">没有可添加的会话</div>';
      listEl.scrollTop = prevScrollTop;
      return;
    }
    listEl.innerHTML = rows.map((th) => {
      const running = isThreadRunning(th);
      const title = hostCleanTitle(th.title || th.id, th) || th.id;
      return '<button type="button" class="mcb-add-row" data-add="' + hostEscape(th.id) + '">' +
        '<span class="mcb-row-dot' + (running ? ' is-running' : '') + '"></span>' +
        '<span class="mcb-row-engine">' + hostIcon(th.engine) + '</span>' +
        '<span class="mcb-row-title">' + hostEscape(title) + '</span>' +
        (running ? '<span class="mcb-row-tag">运行中</span>' : '') +
        '</button>';
    }).join('');
    listEl.scrollTop = prevScrollTop;
  }

  /* ==================== 对外 API ==================== */

  function open() {
    loadPersisted();
    mount();
    if (!board.el) return false;
    board.open = true;
    board.el.hidden = false;
    if (!board.threadIds.length) {
      // 首次打开默认载入当前会话，避免空白看板
      const s = getHostState();
      const active = s && s.activeThreadId ? String(s.activeThreadId) : '';
      if (active) board.threadIds.push(active);
    }
    if (!board.mobileActiveId) board.mobileActiveId = board.threadIds[0] || null;
    render();
    for (const id of board.threadIds) refreshPanel(id);
    return true;
  }

  function close() {
    clearTimers();
    board.open = false;
    board.addOpen = false;
    if (board.el) {
      board.el.hidden = true;
      const menu = board.el.querySelector('#mcbAddMenu');
      if (menu) menu.hidden = true;
    }
    // 清空面板引用与卡片，保留 threadIds / 草稿以便下次恢复
    for (const id of Array.from(board.panels.keys())) destroyPanel(id);
    if (board.quick) { if (board.quick.remove) board.quick.remove(); board.quick = null; }
    writeStore();
    return true;
  }

  function toggle() {
    return board.open ? close() : open();
  }

  function addThread(id) {
    const tid = String(id == null ? '' : id).trim();
    if (!tid || board.threadIds.includes(tid) || board.threadIds.length >= MAX_PANELS) return false;
    board.threadIds.push(tid);
    if (!board.mobileActiveId) board.mobileActiveId = tid;
    writeStore();
    if (board.open) {
      render();
      refreshPanel(tid);
    }
    return true;
  }

  function removeThread(id) {
    const tid = String(id == null ? '' : id);
    if (!board.threadIds.includes(tid)) return false;
    board.threadIds = board.threadIds.filter((x) => x !== tid);
    destroyPanel(tid);
    board.drafts.delete(tid);
    clearTimer(tid);
    if (board.mobileActiveId === tid) board.mobileActiveId = board.threadIds[0] || null;
    writeStore();
    if (board.open) render();
    return true;
  }

  function setColumns(pref) {
    board.columns = normalizeColumns(pref);
    writeStore();
    if (board.open) render();
    return board.columns;
  }

  // 把宿主列表里所有 running / streaming 会话批量加入（受 6 个上限约束）
  function loadRunningThreads() {
    let added = 0;
    for (const th of getHostThreads()) {
      if (!th || !th.id) continue;
      if (!isThreadRunning(th)) continue;
      if (addThread(th.id)) added += 1;
      if (board.threadIds.length >= MAX_PANELS) break;
    }
    if (!added) hostToast('没有可载入的运行中会话');
    return added;
  }

  /* ==================== 实时增量 ==================== */

  function clearTimer(id) {
    const timer = board.timers.get(id);
    if (timer) { clearTimeout(timer); board.timers.delete(id); }
  }

  function clearTimers() {
    for (const timer of board.timers.values()) clearTimeout(timer);
    board.timers.clear();
  }

  // 从各种后端事件形态里提取会话 ID
  function eventThreadId(ev) {
    if (!ev) return '';
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {};
    const raw = ev.thread_id || ev.threadId || data.thread_id || data.threadId || ev.thread?.id || data.thread?.id || ev.id || '';
    return raw == null ? '' : String(raw);
  }

  function scheduleRefresh(id) {
    clearTimer(id);
    const timer = setTimeout(() => {
      board.timers.delete(id);
      if (!board.open || (typeof document !== 'undefined' && document.hidden)) return;
      refreshPanel(id);
    }, DEBOUNCE_MS);
    board.timers.set(id, timer);
  }

  // 只处理已打开面板的事件；关闭 / 页面隐藏 / 未命中时完全无副作用
  function handleWsEvent(ev) {
    if (!board.open || !board.el) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    const id = eventThreadId(ev);
    if (!id || !board.panels.has(id)) return false;
    scheduleRefresh(id);
    return true;
  }

  function getState() {
    return { threadIds: board.threadIds.slice(), columns: board.columns };
  }

  // 标题更新无需重拉消息，直接刷新已打开面板的头部。
  function refreshThreadTitle(id) {
    const panel = board.panels.get(String(id));
    if (!panel) return;
    panel.thread = threadOf(id);
    syncHead(id);
  }

  // 统一挂在 window 上，供 90_events_init.js 与外部调用
  const api = {
    open, close, toggle,
    isOpen: () => Boolean(board.open),
    addThread, removeThread, setColumns, loadRunningThreads,
    handleWsEvent, refreshThreadTitle, computeEffectiveColumns, getState,
    __test: { isUncertainDelivery, restoreFailedDraft, hostTurnOutcome, fallbackTurnOutcome, threadOutcome }
  };
  if (typeof window !== 'undefined') window.MultiChatBoard = api;
  else if (typeof globalThis !== 'undefined') globalThis.MultiChatBoard = api;
})();
