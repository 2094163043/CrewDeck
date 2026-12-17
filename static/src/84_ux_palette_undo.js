// 84 前端体验增强（独立模块）：全局命令面板、乐观更新 + 撤销、全窗口拖拽落区、
// 移动端底部抽屉手势与侧栏左滑快操作、搜索防抖（列表重排 FLIP 已统一收口至
// 88_motion_craft.js 的 TailMotion.captureFlip/playFlip，本模块不再劫持 renderThreads）。
// 所有辅助函数封装在 initUxEnhancements 内部，任何依赖缺失时静默降级，保证健壮独立。
function initUxEnhancements() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  if (window.__tailUxEnhancementsReady) return;
  window.__tailUxEnhancementsReady = true;

  // ---------- 通用小工具 ----------
  const $id = (id) => document.getElementById(id);
  const sel = (selector, root) => {
    try { return (root || document).querySelector(selector); } catch (_) { return null; }
  };
  const selAll = (selector, root) => {
    try { return Array.from((root || document).querySelectorAll(selector)); } catch (_) { return []; }
  };
  const isMobile = () => {
    try { return window.matchMedia('(max-width: 760px)').matches; } catch (_) { return window.innerWidth <= 760; }
  };
  const reducedMotion = () => {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_) { return false; }
  };
  const esc = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const raf = (fn) => (typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame(fn) : setTimeout(fn, 16));
  // 中文输入法合成期间一律放行，不拦截按键与手势判断。
  const composing = (event) => Boolean(event && (event.isComposing || event.keyCode === 229));

  // ---------- 一次性注入样式（不改 app.css，全部样式内联在 JS 中）----------
  const STYLE_ID = 'ux-enhance-style';
  function injectStyle() {
    if ($id(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
.ux-palette-mask{box-sizing:border-box;position:fixed;inset:var(--visual-top,0px) 0 auto;z-index:9998;height:var(--visual-height,100dvh);background:rgba(10,12,18,.48);display:flex;align-items:flex-start;justify-content:center;padding-top:min(12vh,calc(var(--visual-height,100dvh) * .12));padding-bottom:env(safe-area-inset-bottom)}
.ux-palette{box-sizing:border-box;width:min(620px,92vw);max-height:min(66vh,calc(var(--visual-height,100dvh) - min(12vh,calc(var(--visual-height,100dvh) * .12)) - 12px - env(safe-area-inset-bottom)));display:flex;flex-direction:column;min-height:0;background:var(--bg,#fff);color:var(--ink,#111);border:1px solid var(--line,#e5e7eb);border-radius:18px;box-shadow:0 24px 60px rgba(0,0,0,.28);overflow:hidden;transform-origin:50% 0;animation:uxPaletteIn .28s cubic-bezier(.22,1,.36,1) both}
@keyframes uxPaletteIn{from{opacity:0;transform:scale(.97) translateY(-8px)}to{opacity:1;transform:scale(1) translateY(0)}}
.ux-palette-inp{width:100%;border:0;outline:0;background:transparent;color:inherit;font-size:16px;padding:15px 16px;border-bottom:1px solid var(--line,#eee)}
.ux-palette-list{flex:1 1 auto;min-height:0;overflow:auto;padding:6px}
.ux-palette-group{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--ink-3,#8b8f96);padding:8px 10px 4px}
/* 基础 transition 不含 transform：触屏下完全不依赖缩放动画。 */
.ux-palette-item{display:flex;gap:10px;align-items:center;padding:9px 10px;border-radius:10px;cursor:pointer;font-size:13.5px;transition:background .18s ease,color .18s ease}
/* 悬停高亮与按压缩放仅在精确指针（鼠标）且非 Apple 触屏环境生效，
   避免 iPad 触摸滑动命令面板时误触发缩放或粘滞 hover。
   用 :where() 包裹 :root:not(.is-apple-touch) 排除条件，使整条选择器
   与 .ux-palette-item 保持同特异性，不覆盖末尾 prefers-reduced-motion
   下的 transition:none 降级（该规则在源码顺序上更靠后）。 */
@media (hover: hover) and (pointer: fine){
  :where(:root:not(.is-apple-touch)) .ux-palette-item{transition:background .18s ease,color .18s ease,transform .18s cubic-bezier(.22,1,.36,1)}
  :where(:root:not(.is-apple-touch)) .ux-palette-item:hover{background:var(--hover,rgba(127,127,127,.1))}
  :where(:root:not(.is-apple-touch)) .ux-palette-item:active{transform:scale(.985)}
}
.ux-palette-item.is-on{background:rgba(80,120,255,.14);color:var(--accent,#4169e1)}
.ux-palette-item .ux-palette-label{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
.ux-palette-item .ux-palette-hint{flex:0 1 auto;min-width:0;margin-left:auto;font-size:11px;color:var(--ink-3,#8b8f96);max-width:42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ux-palette-empty{padding:18px 12px;font-size:13px;color:var(--ink-3,#8b8f96)}
.ux-undo-toast{position:fixed;left:50%;bottom:max(26px,env(safe-area-inset-bottom));transform:translateX(-50%);z-index:9999;display:flex;align-items:center;gap:14px;padding:12px 12px 12px 18px;border:1px solid rgba(255,255,255,.14);border-radius:999px;background:#171a21;color:#f8fafc;font-size:13px;line-height:1.2;box-shadow:0 12px 36px rgba(0,0,0,.34);overflow:hidden;animation:uxToastIn .38s cubic-bezier(.34,1.45,.64,1) both}
.ux-undo-toast>span{white-space:nowrap}
.ux-undo-toast button{flex:none;border:1px solid rgba(255,255,255,.24);border-radius:999px;background:#f8fafc;color:#171a21;font:650 13px/1 inherit;cursor:pointer;padding:8px 14px;transition:transform .16s cubic-bezier(.34,1.45,.64,1),background .16s ease}
.ux-undo-toast button:hover{background:#dbeafe}
.ux-undo-toast button:active{transform:scale(.94)}
.ux-undo-progress{position:absolute;left:0;right:0;bottom:0;height:3px;background:rgba(255,255,255,.12);pointer-events:none}
.ux-undo-progress>i{display:block;width:100%;height:100%;background:#93c5fd;transform-origin:left center;animation:uxUndoCountdown 5s linear both}
@keyframes uxToastIn{from{opacity:0;transform:translate(-50%,10px) scale(.96)}to{opacity:1;transform:translate(-50%,0) scale(1)}}
@keyframes uxUndoCountdown{from{transform:scaleX(1)}to{transform:scaleX(0)}}
/* 乐观行只过渡有限的内联尺寸与合成属性，结束后恢复原样式。 */
.ux-row-motion{overflow:hidden;transition:height .2s cubic-bezier(.22,1,.36,1),opacity .2s ease,transform .2s cubic-bezier(.22,1,.36,1),margin .2s ease,padding .2s ease}
html.mc-paused .ux-undo-progress>i{animation-play-state:paused}
.tail-drop-veil{position:fixed;inset:10px;z-index:9997;border:2px dashed rgba(90,130,255,.75);border-radius:16px;background:rgba(90,130,255,.08);display:flex;align-items:center;justify-content:center;pointer-events:none;font-size:14px;color:#4b6ee0;}
.ux-sheet-handle{display:flex;justify-content:center;align-items:center;height:22px;flex:0 0 auto;cursor:grab;touch-action:none}
.ux-sheet-handle>span{display:block;width:42px;height:4px;border-radius:4px;background:rgba(120,125,135,.5)}
.ux-swipe-bar{position:fixed;z-index:9996;display:flex;align-items:stretch;gap:6px;padding:5px;border-radius:10px;background:var(--bg,#fff);border:1px solid var(--line,#e5e7eb);box-shadow:0 8px 24px rgba(0,0,0,.16)}
.ux-swipe-bar button{border:0;background:rgba(127,127,127,.1);color:inherit;font-size:12.5px;padding:8px 10px;border-radius:7px;cursor:pointer;white-space:nowrap}
@media (prefers-reduced-motion: reduce){.ux-palette,.ux-undo-toast{animation:none}.ux-palette-item,.ux-undo-toast button,.ux-row-motion{transition:none}.ux-undo-progress>i{animation:none;transform:scaleX(0)}}
html.mc-paused .ux-palette,html.mc-paused .ux-undo-toast{animation:none}
`;
    (document.head || document.documentElement).appendChild(style);
  }
  injectStyle();

  // ---------- 1. 全局 Command Palette ----------
  const palette = { mask: null, input: null, list: null, items: [], index: 0, open: false };

  // 统一执行“存在即调用”的安全动作，避免依赖函数缺失时抛错。
  function runAction(fn) {
    try { const ret = fn(); if (ret && typeof ret.catch === 'function') ret.catch(() => {}); } catch (_) { /* 静默 */ }
  }

  function clickIfExists(id) {
    const el = $id(id);
    if (el && typeof el.click === 'function') el.click();
    return Boolean(el);
  }

  function threadActions() {
    return [
      { label: '新建对话', hint: '开始一个新会话', run: () => { if (!clickIfExists('newChatTopBtn')) clickIfExists('newChatSideBtn'); } },
      { label: '刷新页面与最新资源', hint: '桌面模式一键重载', run: () => { if (!clickIfExists('topRefreshBtn')) { if (!clickIfExists('sideRefreshBtn')) window.location.reload(); } } },
      { label: '打开设置', hint: '偏好与账号', run: () => runAction(() => typeof openSettingsSheet === 'function' && openSettingsSheet('general')) },
      { label: '子代理看板', hint: '并行任务总览', run: () => runAction(() => typeof openSubagentBoardSheet === 'function' && openSubagentBoardSheet()) },
      // 原斜杠菜单中的工作台动作统一迁到全局面板，通过公开动作表安全调用。
      { label: '查看 Git 改动（Diff）', hint: '审查当前工作区代码差异', run: () => runAction(() => window.TailWorkbenchActions?.openDiffSheet?.()) },
      { label: '新建隔离分支（Worktree）', hint: '在独立工作树中创建分支对话', run: () => runAction(() => window.TailWorkbenchActions?.openWorktree?.()) },
      { label: '查看工作区规则（AGENTS.md）', hint: '查看分层协作规则', run: () => runAction(() => window.TailWorkbenchActions?.openRulesSheet?.()) },
      { label: '常驻主动任务（Dots）', hint: '管理后台持续执行的任务', run: () => runAction(() => window.TailWorkbenchActions?.openDotsSheet?.()) },
      { label: '查看上下文窗口', hint: '检查当前会话上下文占用', run: () => runAction(() => window.TailWorkbenchActions?.openContextBreakdownSheet?.()) },
      { label: '文件预览', hint: '浏览工作区文件', run: () => runAction(() => typeof openPreviewSheet === 'function' && openPreviewSheet()) },
      { label: '切换「仅看运行中」', hint: '侧栏筛选', run: () => { const btn = $id('runningOnlyBtn'); if (btn) btn.click(); } },
      // Agent OS 三模块直达入口：模块全局导出缺失时由 typeof 守卫静默跳过。
      { label: '打开 Spaces 项目空间', hint: '动态项目空间总览', run: () => runAction(() => typeof window.TailAISpacesWorkspace?.open === 'function' && window.TailAISpacesWorkspace.open()) },
      { label: '打开跨会话长期记忆', hint: '长期记忆条目管理', run: () => runAction(() => typeof window.TailAIMemoryApprovals?.openMemorySheet === 'function' && window.TailAIMemoryApprovals.openMemorySheet()) },
      { label: '打开动作审批闸门', hint: '待审批动作与历史审计', run: () => runAction(() => typeof window.TailAIMemoryApprovals?.openApprovalsSheet === 'function' && window.TailAIMemoryApprovals.openApprovalsSheet()) },
      { label: '打开事件触发与连接器', hint: 'Webhook / 网页巡检 / 安全凭据', run: () => runAction(() => typeof window.TailAIEventsConnectors?.openEventsSheet === 'function' && window.TailAIEventsConnectors.openEventsSheet()) },
      // 副屏监工直达入口：新标签页打开独立只读看板路由。
      { label: '打开副屏监工模式', hint: '/monitor 独立只读看板', run: () => runAction(() => window.open('/monitor', '_blank', 'noopener')) },
      { label: '副屏星盘动画', hint: '/monitor?view=orbit 星轨动效', run: () => runAction(() => window.open('/monitor?view=orbit', '_blank', 'noopener')) },
    ];
  }

  // 会话检索：按标题与工作目录匹配，最多 8 条。
  function searchThreads(keyword) {
    const k = String(keyword || '').trim().toLowerCase();
    if (!k) return [];
    const rows = (typeof state !== 'undefined' && Array.isArray(state.threads)) ? state.threads : [];
    const out = [];
    for (const t of rows) {
      if (!t || !t.id) continue;
      const title = String(t.title || '');
      const dir = String(t.workspace_dir || '');
      const hay = (title + ' ' + dir).toLowerCase();
      if (hay.indexOf(k) === -1) continue;
      out.push({ label: title || dir || t.id, hint: dir || '会话', threadId: t.id });
      if (out.length >= 8) break;
    }
    return out;
  }

  function paletteEntries(keyword) {
    const k = String(keyword || '').trim();
    const entries = [];
    const matched = searchThreads(k);
    if (matched.length) entries.push({ group: '会话', items: matched });
    const actions = threadActions().filter(a => !k || (a.label + ' ' + a.hint).toLowerCase().indexOf(k.toLowerCase()) !== -1);
    if (actions.length) entries.push({ group: k ? '快捷动作（匹配）' : '快捷动作', items: actions });
    return entries;
  }

  function paintPalette() {
    if (!palette.list) return;
    const keyword = palette.input ? palette.input.value : '';
    const groups = paletteEntries(keyword);
    palette.items = [];
    const frag = document.createDocumentFragment();
    if (!groups.length) {
      const empty = document.createElement('div');
      empty.className = 'ux-palette-empty';
      empty.textContent = keyword ? '没有匹配的会话或动作' : '输入关键字检索会话，或直接选择快捷动作';
      frag.appendChild(empty);
    }
    for (const g of groups) {
      const head = document.createElement('div');
      head.className = 'ux-palette-group';
      head.textContent = g.group;
      frag.appendChild(head);
      for (const item of g.items) {
        const row = document.createElement('div');
        row.className = 'ux-palette-item';
        row.setAttribute('role', 'option');
        const label = document.createElement('span');
        label.className = 'ux-palette-label';
        label.textContent = item.label;
        const hint = document.createElement('span');
        hint.className = 'ux-palette-hint';
        hint.textContent = item.hint || '';
        row.appendChild(label);
        row.appendChild(hint);
        row.dataset.uxIdx = String(palette.items.length);
        palette.items.push(item);
        frag.appendChild(row);
      }
    }
    palette.list.innerHTML = '';
    palette.list.appendChild(frag);
    palette.index = 0;
    paintPaletteActive();
  }

  function paintPaletteActive() {
    if (!palette.list) return;
    const rows = selAll('.ux-palette-item', palette.list);
    rows.forEach((row, i) => row.classList.toggle('is-on', i === palette.index));
    const on = rows[palette.index];
    if (on && typeof on.scrollIntoView === 'function') on.scrollIntoView({ block: 'nearest' });
  }

  function runPaletteItem(item) {
    if (!item) return;
    closePalette();
    if (item.threadId) {
      if (typeof selectThread === 'function') runAction(() => selectThread(item.threadId));
      else {
        const row = sel('#threadList [data-tid="' + String(item.threadId).replace(/"/g, '') + '"]');
        if (row) row.click();
      }
      return;
    }
    if (typeof item.run === 'function') runAction(item.run);
  }

  function movePalette(delta) {
    if (!palette.items.length) return;
    const total = palette.items.length;
    palette.index = (palette.index + delta + total) % total;
    paintPaletteActive();
  }

  function ensurePalette() {
    if (palette.mask) return;
    const mask = document.createElement('div');
    mask.className = 'ux-palette-mask';
    mask.id = 'uxPaletteMask';
    mask.hidden = true;
    const box = document.createElement('div');
    box.className = 'ux-palette';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', '命令面板');
    const input = document.createElement('input');
    input.className = 'ux-palette-inp';
    input.type = 'text';
    input.placeholder = '搜索会话标题 / 目录，或输入动作名…';
    input.autocomplete = 'off';
    input.spellcheck = false;
    const list = document.createElement('div');
    list.className = 'ux-palette-list';
    list.setAttribute('role', 'listbox');
    box.appendChild(input);
    box.appendChild(list);
    mask.appendChild(box);
    document.body.appendChild(mask);

    mask.addEventListener('mousedown', (e) => { if (e.target === mask) closePalette(); });
    input.addEventListener('input', () => { if (!composing({ isComposing: false })) paintPalette(); });
    input.addEventListener('keydown', (e) => {
      if (composing(e)) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); movePalette(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); movePalette(-1); }
      else if (e.key === 'Enter') { e.preventDefault(); runPaletteItem(palette.items[palette.index]); }
      else if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
    });
    list.addEventListener('click', (e) => {
      const row = e.target && e.target.closest ? e.target.closest('.ux-palette-item') : null;
      if (!row) return;
      const idx = Number(row.dataset.uxIdx);
      if (Number.isFinite(idx)) runPaletteItem(palette.items[idx]);
    });
    list.addEventListener('mousemove', (e) => {
      const row = e.target && e.target.closest ? e.target.closest('.ux-palette-item') : null;
      if (!row) return;
      const idx = Number(row.dataset.uxIdx);
      if (Number.isFinite(idx) && idx !== palette.index) { palette.index = idx; paintPaletteActive(); }
    });

    palette.mask = mask;
    palette.input = input;
    palette.list = list;
  }

  function openPalette() {
    ensurePalette();
    if (!palette.mask) return;
    palette.open = true;
    palette.mask.hidden = false;
    // 每次打开都重放弹簧入场，关闭时不延迟 hidden 状态。
    const box = sel('.ux-palette', palette.mask);
    if (box) { box.style.animation = 'none'; void box.offsetWidth; box.style.animation = ''; }
    if (palette.input) { palette.input.value = ''; }
    paintPalette();
    if (palette.input) palette.input.focus();
  }

  function closePalette() {
    palette.open = false;
    if (palette.mask) palette.mask.hidden = true;
  }

  // 顶栏 ⌘K 按钮已移除（概览反馈不佳），命令面板仅通过 Cmd/Ctrl+K 快捷键唤起。
  window.addEventListener('keydown', (e) => {
    if (composing(e)) return;
    if ((e.metaKey || e.ctrlKey) && !e.altKey && String(e.key || '').toLowerCase() === 'k') {
      e.preventDefault();
      if (palette.open) closePalette(); else openPalette();
      return;
    }
    if (e.key === 'Escape' && palette.open) { e.preventDefault(); closePalette(); }
  }, true);

  // ---------- 2. 乐观更新 + 5 秒撤销条 ----------
  let toastEl = null;
  let toastTimer = 0;
  let pendingCommit = null;   // 当前待提交的原操作
  let pendingUndo = null;     // 当前待恢复的界面状态

  function clearToast() {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = 0; }
    if (toastEl && toastEl.parentNode) toastEl.parentNode.removeChild(toastEl);
    toastEl = null;
    pendingCommit = null;
    pendingUndo = null;
  }

  // 提交当前挂起的操作（用于新操作覆盖旧操作时立即生效）
  function flushPending() {
    const commit = pendingCommit;
    clearToast();
    if (commit) runAction(commit);
  }

  // 底部 5 秒轻提示：默认 5 秒后执行 commit，点「撤销」则执行 undo 并取消 commit。
  function showUndoToast(message, commit, undo) {
    flushPending();
    const el = document.createElement('div');
    el.className = 'ux-undo-toast';
    el.setAttribute('role', 'status');
    const text = document.createElement('span');
    text.textContent = message || '已操作';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '撤销';
    el.appendChild(text);
    el.appendChild(btn);
    const progress = document.createElement('span');
    progress.className = 'ux-undo-progress';
    progress.setAttribute('aria-hidden', 'true');
    const bar = document.createElement('i');
    progress.appendChild(bar);
    el.appendChild(progress);
    document.body.appendChild(el);

    toastEl = el;
    pendingCommit = typeof commit === 'function' ? commit : null;
    pendingUndo = typeof undo === 'function' ? undo : null;

    btn.addEventListener('click', () => {
      const rollback = pendingUndo;
      clearToast();
      if (rollback) runAction(rollback);
    });
    toastTimer = window.setTimeout(() => {
      const action = pendingCommit;
      clearToast();
      if (action) runAction(action);
    }, 5000);
    return el;
  }

  // 重新派发原始点击事件（带旁路标记），元素已不存在时静默跳过。
  function replayClick(el) {
    if (!el || !el.isConnected) return;
    try {
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true, view: window });
      ev.__uxBypass = true;
      el.dispatchEvent(ev);
    } catch (_) { /* 静默 */ }
  }

  // 到期提交只依赖稳定的会话动作，不再依赖可能已被重绘断开的按钮节点。
  async function commitOptimisticThreadAction(item) {
    if (!item || !item.threadId) return false;
    const id = item.threadId;
    if (item.action === 'archive') {
      if (typeof toggleThreadArchive === 'function') { toggleThreadArchive(id); return true; }
      return false;
    }
    if (item.action !== 'delete' || typeof apiFetch !== 'function') return false;
    try {
      await apiFetch('/api/threads/' + encodeURIComponent(id), {method: 'DELETE'});
      const delPath = '/api/threads/' + encodeURIComponent(id);
      if (typeof evictDetailCache === 'function') evictDetailCache(delPath);
      else if (typeof detailCache !== 'undefined') detailCache.delete(delPath);
      if (typeof closeSheet === 'function') closeSheet();
      if (typeof side !== 'undefined' && (side?.thread.id === id || side?.thread.parent_thread_id === id) && typeof closeBranch === 'function') closeBranch();
      if (typeof state !== 'undefined' && state) {
        state.threads = (state.threads || []).filter(t => t.id !== id);
        for (const t of state.threads) if (t.parent_thread_id === id) t.parent_thread_id = null;
        const patch = {};
        if (typeof isThreadArchived === 'function' && isThreadArchived(id)) patch.archived_threads = (state.uiPrefs?.archived_threads || []).filter(key => key !== id);
        if (state.uiPrefs?.sidebar_manual_order?.includes(id)) patch.sidebar_manual_order = state.uiPrefs.sidebar_manual_order.filter(key => key !== id);
        if (Object.keys(patch).length && typeof saveUiPrefs === 'function') saveUiPrefs(patch);
        if (state.activeThreadId === id && typeof startFreshCanvas === 'function') await startFreshCanvas();
        else if (typeof renderThreads === 'function') renderThreads();
      }
      return true;
    } catch (err) {
      if (typeof showToast === 'function') showToast(err.message || '删除失败');
      return false;
    }
  }

  // 行动画独立于 5 秒撤销计时，重渲染或撤销都不会留下悬挂定时器。
  const rowMotions = new WeakMap();
  const rowMotionStyle = ['height', 'opacity', 'transform', 'margin', 'padding', 'transition', 'overflow', 'boxSizing'];
  function resetRowMotion(row, motion) {
    if (!row || !row.style) return;
    row.classList.remove('ux-row-motion');
    for (const key of rowMotionStyle) {
      if (motion.previous[key] == null || motion.previous[key] === '') row.style[key] = '';
      else row.style[key] = motion.previous[key];
    }
  }
  function clearRowMotion(row) {
    const motion = rowMotions.get(row);
    if (!motion) return;
    if (motion.timer) window.clearTimeout(motion.timer);
    resetRowMotion(row, motion);
    rowMotions.delete(row);
  }
  const motionDisabled = () => reducedMotion() || document.hidden === true
    || Boolean(document.documentElement && document.documentElement.classList.contains('mc-paused'));
  function hideRowOptimistic(row) {
    clearRowMotion(row);
    const previous = {};
    for (const key of rowMotionStyle) previous[key] = row.style[key];
    const motion = { previous, timer: 0 };
    rowMotions.set(row, motion);
    if (motionDisabled()) { row.style.display = 'none'; return; }
    const height = row.getBoundingClientRect().height;
    row.classList.add('ux-row-motion');
    row.style.boxSizing = 'border-box';
    row.style.height = height + 'px';
    row.style.opacity = '1';
    row.style.transform = 'translateY(0)';
    // 先提交起始帧，再于下一帧收缩，保证高度过渡稳定生效。
    void row.offsetHeight;
    row.style.height = '0px';
    row.style.opacity = '0';
    row.style.transform = 'translateY(-4px)';
    row.style.margin = '0';
    row.style.padding = '0';
    motion.timer = window.setTimeout(() => {
      if (rowMotions.get(row) !== motion) return;
      resetRowMotion(row, motion);
      row.style.display = 'none';
      rowMotions.delete(row);
    }, 210);
  }
  function restoreRowOptimistic(row, fallbackDisplay) {
    const motion = rowMotions.get(row);
    if (!motion) { if (row && row.style) row.style.display = fallbackDisplay || ''; return; }
    if (motion.timer) window.clearTimeout(motion.timer);
    resetRowMotion(row, motion);
    rowMotions.delete(row);
    row.style.display = motion.previous.display || '';
    if (motionDisabled()) return;
    const previousHeight = row.style.height;
    const height = row.getBoundingClientRect().height;
    row.classList.add('ux-row-motion');
    row.style.boxSizing = 'border-box';
    row.style.height = '0px';
    row.style.opacity = '0';
    row.style.transform = 'translateY(-4px)';
    row.style.margin = '0';
    row.style.padding = '0';
    void row.offsetHeight;
    row.style.height = previousHeight || height + 'px';
    row.style.opacity = motion.previous.opacity || '1';
    row.style.transform = '';
    for (const key of ['margin', 'padding']) row.style[key] = motion.previous[key] || '';
    const restore = { previous: motion.previous, timer: 0 };
    rowMotions.set(row, restore);
    restore.timer = window.setTimeout(() => {
      if (rowMotions.get(row) !== restore) return;
      resetRowMotion(row, restore);
      rowMotions.delete(row);
    }, 230);
  }

  // 侧栏高频轻操作拦截：归档 / 删除。先收缩行，5 秒后才真正提交。
  function installOptimisticSidebar() {
    document.addEventListener('click', (e) => {
      if (!e || e.__uxBypass) return;
      const target = e.target;
      if (!target || typeof target.closest !== 'function') return;
      const list = $id('threadList');
      if (!list || !list.contains(target)) return;
      const btn = target.closest('[data-archive-tid],[data-del-tid]');
      if (!btn || !btn.dataset) return;
      const row = btn.closest('[data-tid]');
      if (!row) return;

      e.preventDefault();
      e.stopPropagation();
      const isArchive = btn.hasAttribute('data-archive-tid');
      const prevDisplay = row.style.display;
      hideRowOptimistic(row);                          // 乐观更新：先平滑收缩
      // 保存结构化意图：归档/删除到期按 ID 提交，即使原按钮已断开也能完成。
      const tid = row.dataset.tid || '';
      const item = { action: isArchive ? 'archive' : 'delete', threadId: tid, wasArchived: isArchive && btn.getAttribute('aria-label') === '取消归档' };
      const label = isArchive
        ? (item.wasArchived ? '已取消归档' : '已归档会话')
        : '已删除会话';
      showUndoToast(label, async () => {
        const ok = await commitOptimisticThreadAction(item);
        if (!ok) {
          const live = (tid && sel('#threadList [data-tid="' + String(tid).replace(/"/g, '') + '"]')) || row;
          if (live && live.style) restoreRowOptimistic(live, prevDisplay);
        }
      }, () => {
        const live = (tid && sel('#threadList [data-tid="' + String(tid).replace(/"/g, '') + '"]')) || row;
        if (live && live.style) restoreRowOptimistic(live, prevDisplay);
      });
    }, true);
  }
  installOptimisticSidebar();
  if (typeof window !== 'undefined') window.TailAIUxUndoTest = { commitOptimisticThreadAction };

  // ---------- 3. 全窗口拖拽落区 ----------
  function installDropZone() {
    let depth = 0;
    let veil = null;

    const hasFiles = (e) => {
      // 接力弹窗自行接管文件交互，全局落区不得把文件排进主输入框。
      if (document.querySelector('.wr-modal-mask')) return false;
      const dt = e && e.dataTransfer;
      if (!dt) return false;
      const types = dt.types ? Array.from(dt.types) : [];
      return types.indexOf('Files') !== -1 || (dt.files && dt.files.length > 0);
    };
    const showVeil = () => {
      if (veil) return;
      veil = document.createElement('div');
      veil.className = 'tail-drop-veil';
      veil.textContent = '松开鼠标，将文件加入当前对话';
      document.body.appendChild(veil);
    };
    const hideVeil = () => {
      depth = 0;
      if (veil && veil.parentNode) veil.parentNode.removeChild(veil);
      veil = null;
    };

    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth += 1;
      showVeil();
    }, true);

    window.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      // 弹窗打开时让出事件与默认行为，弹窗自己的 drop 处理器负责接收。
      if (document.querySelector('.wr-modal-mask')) return false;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      showVeil();
    }, true);

    window.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      depth -= 1;
      if (depth <= 0) hideVeil();
    }, true);

    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      const files = e.dataTransfer && e.dataTransfer.files;
      hideVeil();
      if (!files || !files.length) return;
      if (typeof queueFiles === 'function') {
        runAction(() => queueFiles(files));
      } else {
        const input = $id('attachmentPicker');
        if (input) input.click();
      }
    }, true);
  }
  installDropZone();

  // ---------- 4. 移动端：底部抽屉下滑关闭 + 侧栏左滑快操作 ----------
  function installSheetGesture() {
    // 仅在移动端注入把手；面板可能是 #sheetPanel 或 .sheet。
    const panel = () => sel('#sheetOverlay #sheetPanel') || sel('#sheetOverlay .sheet');
    if (isMobile()) {
      const host = panel();
      // 页面模板自带 .sheet-drag-handle 时直接复用，避免出现双层拖拽条
      if (host && !sel('.ux-sheet-handle', host) && !sel('.sheet-drag-handle', host)) {
        const handle = document.createElement('div');
        handle.className = 'ux-sheet-handle';
        handle.setAttribute('aria-hidden', 'true');
        const bar = document.createElement('span');
        handle.appendChild(bar);
        host.insertBefore(handle, host.firstChild);
      }
    }

    let startY = 0, startX = 0, active = false;
    window.addEventListener('touchstart', (e) => {
      const t = e.target;
      if (!t || typeof t.closest !== 'function' || !t.closest('.ux-sheet-handle, .sheet-drag-handle')) return;
      const touch = e.touches && e.touches[0];
      if (!touch) return;
      active = true;
      startY = touch.clientY;
      startX = touch.clientX;
    }, { passive: true });

    window.addEventListener('touchmove', (e) => {
      if (!active) return;
      const touch = e.touches && e.touches[0];
      if (!touch) return;
      const dy = touch.clientY - startY;
      const dx = Math.abs(touch.clientX - startX);
      if (dy > 12 && dy > dx && e.cancelable) e.preventDefault();
    }, { passive: false });

    window.addEventListener('touchend', (e) => {
      if (!active) return;
      active = false;
      const touch = (e.changedTouches && e.changedTouches[0]) || null;
      if (!touch) return;
      const dy = touch.clientY - startY;
      const dx = Math.abs(touch.clientX - startX);
      if (dy <= 72 || dy <= dx) return;
      if (typeof requestCloseSheet === 'function') runAction(() => requestCloseSheet(() => {
        window.CoworkPreviewBoard?.stopPreviewTimer?.();
        if (typeof stopImQrPolling === 'function') stopImQrPolling();
      }));
      else if (typeof closeSheet === 'function') runAction(() => closeSheet());
      else clickIfExists('sheetCloseBtn');
    }, { passive: true });
  }
  installSheetGesture();

  function installSidebarSwipe() {
    let bar = null;
    let touch = null;

    const closeBar = () => {
      if (bar && bar.parentNode) bar.parentNode.removeChild(bar);
      bar = null;
    };

    const openBar = (row) => {
      closeBar();
      if (!row) return;
      const pinBtn = sel('[data-pin]', row);
      const archiveBtn = sel('[data-archive-tid]', row);
      if (!pinBtn && !archiveBtn) return;
      const rect = row.getBoundingClientRect();
      const el = document.createElement('div');
      el.className = 'ux-swipe-bar';
      el.style.top = rect.top + 'px';
      el.style.right = '8px';
      if (pinBtn) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = '置顶 / 取消';
        b.addEventListener('click', () => { closeBar(); replayClick(pinBtn); });
        el.appendChild(b);
      }
      if (archiveBtn) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = archiveBtn.getAttribute('aria-label') || '归档';
        b.addEventListener('click', () => { closeBar(); replayClick(archiveBtn); });
        el.appendChild(b);
      }
      document.body.appendChild(el);
      bar = el;
    };

    const list = $id('threadList');
    if (!list) return;

    list.addEventListener('touchstart', (e) => {
      const t = e.target;
      if (!t || typeof t.closest !== 'function') return;
      const row = t.closest('.thread-row');
      const point = e.touches && e.touches[0];
      if (!row || !point) return;
      touch = { row, x: point.clientX, y: point.clientY, moved: false, locked: false };
    }, { passive: true });

    list.addEventListener('touchmove', (e) => {
      if (!touch) return;
      const point = e.touches && e.touches[0];
      if (!point) return;
      const dx = point.clientX - touch.x;
      const dy = point.clientY - touch.y;
      // 仅当水平位移超过 48px 且大于垂直位移 1.5 倍时判定为左滑，不干扰上下滚动。
      if (!touch.locked && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.5) touch.locked = true;
      if (touch.locked && dx < -12 && e.cancelable) e.preventDefault();
      if (dx <= -48) touch.moved = true;
    }, { passive: false });

    list.addEventListener('touchend', (e) => {
      const current = touch;
      touch = null;
      if (!current) return;
      const point = (e.changedTouches && e.changedTouches[0]) || null;
      if (!point) return;
      const dx = point.clientX - current.x;
      const dy = point.clientY - current.y;
      if (dx < -48 && Math.abs(dx) > Math.abs(dy) * 1.5 && current.moved) {
        openBar(current.row);
      } else if (dx > 24) {
        closeBar();
      }
    }, { passive: true });

    document.addEventListener('click', (e) => {
      if (!bar) return;
      if (e.target && bar.contains(e.target)) return;
      closeBar();
    }, true);
    window.addEventListener('scroll', closeBar, true);
  }
  if (isMobile()) installSidebarSwipe();

  // ---------- 5. 搜索防抖（150ms）----------
  function installSearchDebounce() {
    const input = $id('pcSearchInp');
    if (!input || input.dataset.uxDebounced === '1') return;
    // 克隆节点以清空既有即时监听，再绑定防抖逻辑，保持原有数据流（state + renderThreads）。
    let clone;
    try { clone = input.cloneNode(true); } catch (_) { clone = null; }
    if (!clone || !input.parentNode) {
      // 克隆不可用时退化：仅追加防抖守卫，至少保证首次输入立即生效。
      let timer = 0;
      input.addEventListener('input', () => { if (timer) clearTimeout(timer); timer = window.setTimeout(() => { timer = 0; }, 150); }, { passive: true });
      return;
    }
    clone.value = input.value || '';
    clone.dataset.uxDebounced = '1';
    input.parentNode.replaceChild(clone, input);
    let timer = 0;
    clone.addEventListener('input', (e) => {
      const value = e.target.value || '';
      if (timer) clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = 0;
        if (typeof state !== 'undefined') state.pcSearchQuery = value;
        if (typeof renderThreads === 'function') runAction(() => renderThreads());
      }, 150);
    });
  }
  installSearchDebounce();

  // ---------- 6. 列表重排 FLIP（已统一收口至 TailMotion，不再劫持 renderThreads）----------
  // 历史遗留问题：本函数曾包装全局 renderThreads，每次普通事件刷新都会无重入取消地
  // 写入 translateY + 260ms 定时器，既引发侧栏高频重绘串台抽风，又与
  // 88_motion_craft.js 的 FLIP 引擎互相踩踏（双 FLIP 冲突）。
  // 现侧栏置顶 / 归档 / 调序已在 00_state_markdown.js 与 10_shell_threads.js 中
  // 显式调用 window.TailMotion.captureFlip / playFlip（见 88_motion_craft.js），
  // 故此处降级为轻量无侵入空实现：保留函数与调用点以维持初始化序列不变，
  // 不再覆写任何全局函数。
  function installFlip() {
    // 列表重排 FLIP 统一交由 88_motion_craft.js 的 TailMotion.captureFlip/playFlip
    // 显式处理；此处刻意不做任何包装，避免高频重入与双 FLIP 冲突。
  }
  installFlip();

  // 新模块尚未接入时保持独立可测试；拼接后统一在界面就绪时启动。
  if (typeof initMotionCraft === 'function') runAction(initMotionCraft);
}

