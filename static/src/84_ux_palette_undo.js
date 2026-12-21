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
.ux-palette{box-sizing:border-box;width:min(620px,92vw);max-height:min(66vh,calc(var(--visual-height,100dvh) - min(12vh,calc(var(--visual-height,100dvh) * .12)) - 12px - env(safe-area-inset-bottom)));display:flex;flex-direction:column;min-height:0;background:var(--bg,#fff);color:var(--ink,#111);border:1px solid var(--line,#e5e7eb);border-radius:18px;box-shadow:0 24px 60px rgba(0,0,0,.28);overflow:hidden}
.ux-palette-inp{width:100%;border:0;outline:0;background:transparent;color:inherit;font-size:14px;padding:15px 16px;border-bottom:1px solid var(--line,#eee)}
/* 智能分端自适应：非苹果触屏 13.5px，仅苹果触屏保留 16px 防止 Safari 聚焦自动放大。 */
@media (pointer:coarse){:root:not(.is-apple-touch) .ux-palette-inp{font-size:13.5px}}
:root.is-apple-touch .ux-palette-inp{font-size:16px}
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
.tail-drop-veil{position:fixed;inset:10px;z-index:9997;border:2px dashed var(--accent,#4b6ee0);border-radius:16px;background:color-mix(in srgb,var(--accent,#4b6ee0) 9%,var(--surface,#fff));display:flex;align-items:center;justify-content:center;pointer-events:none;font-size:14px;font-weight:600;color:var(--ink,#111);text-align:center;padding:24px;box-shadow:0 12px 40px #0003}
.tail-drop-veil.is-branch-drop{border-color:var(--accent,#4b6ee0);background:color-mix(in srgb,var(--accent,#4b6ee0) 13%,var(--surface,#fff));color:var(--ink,#111)}
.ux-sheet-handle{display:flex;justify-content:center;align-items:center;height:22px;flex:0 0 auto;cursor:grab;touch-action:none}
.ux-sheet-handle>span{display:block;width:42px;height:4px;border-radius:4px;background:rgba(120,125,135,.5)}
.ux-swipe-bar{position:fixed;z-index:9996;display:flex;align-items:stretch;gap:6px;padding:5px;border-radius:10px;background:var(--bg,#fff);border:1px solid var(--line,#e5e7eb);box-shadow:0 8px 24px rgba(0,0,0,.16)}
.ux-swipe-bar button{border:0;background:rgba(127,127,127,.1);color:inherit;font-size:12.5px;padding:8px 10px;border-radius:7px;cursor:pointer;white-space:nowrap}
@media (prefers-reduced-motion: reduce){.ux-undo-toast{animation:none}.ux-palette-item,.ux-undo-toast button,.ux-row-motion{transition:none}.ux-undo-progress>i{animation:none;transform:scaleX(0)}}
html.mc-paused .ux-undo-toast{animation:none}
`;
    (document.head || document.documentElement).appendChild(style);
  }
  injectStyle();

  // ---------- 1. 全局 Command Palette ----------
  const palette = { mask: null, input: null, list: null, items: [], index: 0, open: false };
  // 输入框独立维护中文输入法组合态，不依赖浏览器在 keydown 上是否可靠携带 isComposing。
  let composingActive = false;

  // 统一执行“存在即调用”的安全动作，避免依赖函数缺失时抛错。
  function runAction(fn) {
    try { const ret = fn(); if (ret && typeof ret.catch === 'function') ret.catch(() => {}); } catch (_) { /* 静默 */ }
  }

  function clickIfExists(id) {
    const el = $id(id);
    if (el && typeof el.click === 'function') el.click();
    return Boolean(el);
  }

  // 轻量多词 / 子序列模糊打分：支持中英文、路径、首字母与分词，按相关度返回正整数，未命中返回 0。
  function fuzzyScore(query, haystack) {
    const rawQuery = String(query == null ? '' : query).trim();
    if (!rawQuery) return 1;
    const rawHay = String(haystack == null ? '' : haystack);
    if (!rawHay) return 0;
    const hay = rawHay.toLowerCase();
    const tokens = rawQuery.toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return 1;

    // 提取英文单词 / 驼峰 / 路径分段首字母，支持缩写检索（如 cdh -> CrewDeck Hub）。
    let initials = '';
    let prevWasWord = false;
    for (let i = 0; i < rawHay.length; i += 1) {
      const ch = rawHay[i];
      if (!/[A-Za-z0-9]/.test(ch)) { prevWasWord = false; continue; }
      const prev = i > 0 ? rawHay[i - 1] : '';
      const camel = /[a-z0-9]/.test(prev) && /[A-Z]/.test(ch);
      if (!prevWasWord || camel) initials += ch.toLowerCase();
      prevWasWord = true;
    }
    const words = rawHay.toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean);
    const boundaries = new Set();
    for (let i = 0; i < hay.length; i += 1) {
      if (i === 0 || /[^a-z0-9\u4e00-\u9fff]/.test(hay[i - 1])) boundaries.add(i);
    }

    const tokenScore = (token) => {
      const idx = hay.indexOf(token);
      if (idx !== -1) {
        let score = idx === 0 ? 120 : 82;
        if (idx === 0 || boundaries.has(idx)) score += 18;
        score += Math.min(token.length, 24) * 3;
        score += Math.round((token.length / Math.max(hay.length, 1)) * 30);
        return score;
      }
      if (token.length >= 2 && initials && initials.indexOf(token) !== -1) {
        return 58 + Math.min(token.length, 16) * 3;
      }
      for (const word of words) {
        if (word.startsWith(token)) return 50 + Math.min(token.length, 16) * 2;
      }
      // 子序列模糊匹配：按顺序逐字符命中，记录连续片段与词边界奖励。
      let ti = 0, first = -1, last = -1, contiguous = 0, bestRun = 0, prevPos = -2;
      for (let i = 0; i < hay.length && ti < token.length; i += 1) {
        if (hay[i] !== token[ti]) continue;
        if (first === -1) first = i;
        if (i === prevPos + 1) contiguous += 1; else contiguous = 1;
        if (contiguous > bestRun) bestRun = contiguous;
        prevPos = i;
        last = i;
        ti += 1;
      }
      if (ti < token.length) return 0;
      const span = Math.max(last - first + 1, 1);
      const density = token.length / span;
      let score = 22 + Math.min(token.length, 16) * 2 + Math.round(density * 20) + bestRun * 4;
      if (first === 0 || boundaries.has(first)) score += 8;
      return score;
    };

    let total = 0;
    for (const token of tokens) {
      const score = tokenScore(token);
      if (!score) return 0;
      total += score;
    }
    if (hay.indexOf(rawQuery.toLowerCase()) !== -1) total += 12;
    return total;
  }

  function rankByFuzzy(keyword, items) {
    const k = String(keyword || '').trim();
    if (!k) return items.slice();
    const scored = [];
    for (const item of items) {
      if (!item) continue;
      const hay = [item.label, item.hint, item.keywords].filter(Boolean).join(' ');
      const score = fuzzyScore(k, hay);
      if (score > 0) scored.push({ item, score, order: scored.length });
    }
    scored.sort((a, b) => b.score - a.score || a.order - b.order);
    return scored.map(row => row.item);
  }

  function currentThemeMode() {
    try {
      if (typeof document !== 'undefined' && document.documentElement) {
        return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
      }
    } catch (_) {}
    return 'light';
  }

  function safeApplyThemePreset(preset) {
    const value = preset === 'linear' || preset === 'paper' ? preset : 'default';
    runAction(() => {
      if (typeof applyThemePreset === 'function') { applyThemePreset(value); return; }
      if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.setAttribute('data-theme-preset', value);
      }
      try { if (typeof localStorage !== 'undefined') localStorage.setItem('tailai_theme_preset', value); } catch (_) {}
      if (typeof state !== 'undefined' && state && state.uiPrefs) state.uiPrefs.theme_preset = value;
      if (typeof saveUiPrefs === 'function') saveUiPrefs({ theme_preset: value });
      if (typeof refreshThemePresentation === 'function') refreshThemePresentation();
    });
  }

  function safeApplyTheme(theme) {
    const value = theme === 'dark' ? 'dark' : 'light';
    runAction(() => {
      if (typeof applyTheme === 'function') { applyTheme(value); return; }
      if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.setAttribute('data-theme', value);
      }
      try { if (typeof localStorage !== 'undefined') localStorage.setItem('tailai_theme', value); } catch (_) {}
      if (typeof refreshThemePresentation === 'function') refreshThemePresentation();
    });
  }

  async function switchWorkspace(path) {
    const dir = String(path || '').trim();
    if (!dir || typeof state === 'undefined' || !state) return;
    state.workspaceDir = dir;
    if (typeof saveUiPrefs === 'function') saveUiPrefs({ last_workspace_dir: dir });
    if (typeof syncControlsUI === 'function') syncControlsUI();
    if (state.activeThreadId) {
      if (typeof apiFetch === 'function') {
        await apiFetch('/api/threads/' + encodeURIComponent(state.activeThreadId), {
          method: 'PATCH', body: JSON.stringify({ workspace_dir: dir })
        });
      }
      const idx = Array.isArray(state.threads) ? state.threads.findIndex(t => t && t.id === state.activeThreadId) : -1;
      if (idx >= 0) state.threads[idx].workspace_dir = dir;
      if (typeof renderThreads === 'function') renderThreads();
    }
  }

  function switchEngine(id) {
    if (typeof state === 'undefined' || !state || !id) return;
    const engineId = String(id);
    if (typeof chooseEngine === 'function') {
      chooseEngine(engineId);
      if (state.selectedEngine === engineId) return;
    }
    const saved = state.uiPrefs?.engine_models?.[engineId] || {};
    const spec = typeof getEngineSpec === 'function' ? getEngineSpec(engineId)
      : (Array.isArray(state.engines) ? state.engines.find(e => e && e.id === engineId) : null);
    const model = saved.model || spec?.default_model || spec?.preset_models?.[0]?.id || '';
    const effort = saved.effort || '';
    const accountMode = saved.account_mode || '';
    const account = saved.account || '';
    if (typeof restoreComposerChoice === 'function') {
      restoreComposerChoice(engineId, model, effort, false, accountMode, account);
      if (typeof rememberModelChoice === 'function') rememberModelChoice();
      if (typeof syncControlsUI === 'function') syncControlsUI();
      return;
    }
    if (typeof commitModel === 'function') {
      commitModel(engineId, model, effort, accountMode, accountMode === 'fixed' ? account : '');
      return;
    }
    state.selectedEngine = engineId;
    state.selectedModel = model;
    state.selectedEffort = effort;
    state.selectedAccountMode = accountMode;
    state.selectedAccount = accountMode === 'fixed' ? account : '';
    if (typeof rememberModelChoice === 'function') rememberModelChoice();
    if (typeof syncControlsUI === 'function') syncControlsUI();
  }

  async function switchAccount(engineId, accountId) {
    if (typeof state === 'undefined' || !state || !engineId || !accountId) return;
    if (state.selectedEngine !== engineId) switchEngine(engineId);
    if (typeof apiFetch === 'function') {
      const group = await apiFetch('/api/engine-accounts/' + encodeURIComponent(engineId) + '/switch', {
        method: 'POST',
        body: JSON.stringify({ account: accountId, main_engine: state.selectedEngine || '', lock: true })
      });
      if (!group || typeof group !== 'object') throw new Error('切换账号失败');
      if (typeof group.ui_prefs !== 'object' || Array.isArray(group.ui_prefs)) {
        if (typeof saveUiPrefs === 'function') saveUiPrefs({ account_locks: { [engineId]: accountId } });
      }
      if (typeof accountChanged === 'function') await accountChanged(engineId, group, { syncSubagentFromSwitch: true });
      if (typeof rememberMainAccount === 'function') rememberMainAccount(engineId, 'fixed', accountId);
      if (typeof showToast === 'function') {
        const label = typeof accountName === 'function' ? accountName(engineId, accountId) : accountId;
        showToast('已切换账号「' + label + '」');
      }
      return;
    }
    const group = state.engineAccounts?.[engineId];
    if (group && Array.isArray(group.items)) group.active = accountId;
    if (state.selectedEngine === engineId) {
      state.selectedAccountMode = 'fixed';
      state.selectedAccount = accountId;
    }
    if (typeof saveUiPrefs === 'function') saveUiPrefs({ account_locks: { [engineId]: accountId } });
    if (typeof syncControlsUI === 'function') syncControlsUI();
  }

  function openWorktreeEntry() {
    runAction(() => {
      if (typeof openWorktree === 'function') { openWorktree(); return; }
      window.TailWorkbenchActions?.openWorktree?.();
    });
  }

  function openTerminalDrawer() {
    runAction(() => {
      if (typeof openPtyDrawer === 'function') return openPtyDrawer();
      if (clickIfExists('ptySideDock')) return;
      if (clickIfExists('ptyDockBtn')) return;
      const btn = sel('[data-open-pty]');
      if (btn && typeof btn.click === 'function') btn.click();
    });
  }

  function workspaceActions() {
    const rows = (typeof state !== 'undefined' && Array.isArray(state.workspaces)) ? state.workspaces : [];
    return rows.filter(w => w && w.path).map(w => {
      const path = String(w.path || '');
      const rawName = String(w.name || path);
      const name = typeof workspaceDisplayName === 'function' ? workspaceDisplayName(rawName) : rawName;
      const current = Boolean(typeof state !== 'undefined' && state && state.workspaceDir === path);
      return {
        label: `切换工作区：${name}`,
        hint: current ? `当前 · ${path}` : path,
        keywords: `快速切换工作区 切换工作区 工作区 workspace ws 目录 ${name} ${path}`,
        run: () => runAction(() => switchWorkspace(path)),
      };
    });
  }

  function engineActions() {
    const rows = (typeof state !== 'undefined' && Array.isArray(state.engines)) ? state.engines : [];
    return rows.filter(e => e && e.id).map(e => {
      const rawName = String(e.name || e.id);
      const name = typeof engineDisplayLabel === 'function' ? engineDisplayLabel(e.id, rawName) : rawName;
      const current = Boolean(typeof state !== 'undefined' && state && state.selectedEngine === e.id);
      const logged = e.logged_in === true ? '已登录' : (e.logged_in === false ? '未登录' : '');
      return {
        label: `切换引擎：${name}`,
        hint: [current ? '当前' : '', e.id, logged].filter(Boolean).join(' · ') || String(e.id),
        keywords: `快速切换引擎 切换引擎 引擎 engine 模型 model ${e.id} ${name}`,
        run: () => runAction(() => switchEngine(e.id)),
      };
    });
  }

  function accountActions() {
    const out = [];
    const engines = (typeof state !== 'undefined' && Array.isArray(state.engines)) ? state.engines : [];
    const accounts = (typeof state !== 'undefined' && state && state.engineAccounts && typeof state.engineAccounts === 'object') ? state.engineAccounts : {};
    const engineIds = [];
    for (const e of engines) if (e && e.id) engineIds.push(e.id);
    for (const key of Object.keys(accounts)) if (!engineIds.includes(key)) engineIds.push(key);
    for (const engineId of engineIds) {
      const group = accounts[engineId];
      if (!group || !Array.isArray(group.items)) continue;
      const spec = engines.find(e => e && e.id === engineId);
      const rawEngineName = spec ? String(spec.name || engineId) : engineId;
      const engineLabel = typeof engineDisplayLabel === 'function' ? engineDisplayLabel(engineId, rawEngineName) : rawEngineName;
      const active = group.active || '';
      for (const row of group.items) {
        if (!row || !row.id || row.logged_in === false) continue;
        const rawAccountName = String(row.name || row.label || (typeof accountName === 'function' ? accountName(engineId, row.id) : row.id));
        const isActive = row.id === active;
        out.push({
          label: `切换账号：${engineLabel} · ${rawAccountName}`,
          hint: [isActive ? '当前' : '', row.site || '', engineId].filter(Boolean).join(' · '),
          keywords: `快速切换账号 切换引擎账号 切换账号 账号 account 切换 ${engineLabel} ${rawAccountName} ${engineId} ${row.id}`,
          run: () => runAction(() => switchAccount(engineId, row.id)),
        });
      }
    }
    return out;
  }

  function themeActions() {
    const presets = [
      ['default', 'Default 预设', 'default · 默认风格'],
      ['linear', 'Linear 预设', 'linear · 线性极简'],
      ['paper', 'Paper 预设', 'paper · 纸张质感'],
    ];
    const items = presets.map(([id, name, hint]) => ({
      label: `切换视觉主题预设：${name}`,
      hint: `主题预设 ${hint}`,
      keywords: `切换视觉主题预设 视觉主题 主题预设 主题 theme 预设 preset 视觉风格 ${id} ${name}`,
      run: () => safeApplyThemePreset(id),
    }));
    items.push({
      label: '切换明暗：浅色（Light）',
      hint: '主题明暗 Light 浅色模式',
      keywords: '切换明暗主题 明暗 light 浅色 主题 theme 外观',
      run: () => safeApplyTheme('light'),
    });
    items.push({
      label: '切换明暗：深色（Dark）',
      hint: '主题明暗 Dark 深色模式',
      keywords: '切换明暗主题 明暗 dark 深色 夜间 主题 theme 外观',
      run: () => safeApplyTheme('dark'),
    });
    items.push({
      label: '切换明暗主题（Light / Dark）',
      hint: '在浅色与深色之间切换',
      keywords: '切换明暗主题 明暗 toggle light dark 浅色 深色 主题 theme',
      run: () => safeApplyTheme(currentThemeMode() === 'dark' ? 'light' : 'dark'),
    });
    return items;
  }

  function threadActions() {
    return [
      { label: '新建对话', hint: '开始一个新会话', keywords: '会话 thread session new', run: () => { if (!clickIfExists('newChatTopBtn')) clickIfExists('newChatSideBtn'); } },
      { label: '刷新页面与最新资源', hint: '桌面模式一键重载', keywords: '刷新 reload refresh', run: () => { if (!clickIfExists('topRefreshBtn')) window.location.reload(); } },
      { label: '打开设置', hint: '偏好与账号', keywords: '设置 settings 偏好 外观', run: () => runAction(() => typeof openSettingsSheet === 'function' && openSettingsSheet('general')) },
      { label: '子代理看板', hint: '并行任务总览', keywords: '子代理 subagent 看板', run: () => runAction(() => typeof openSubagentBoardSheet === 'function' && openSubagentBoardSheet()) },
      // 原斜杠菜单中的工作台动作统一迁到全局面板，通过公开动作表安全调用。
      { label: '查看 Git 改动（Diff）', hint: '审查当前工作区代码差异', keywords: 'git diff 差异 改动', run: () => runAction(() => window.TailWorkbenchActions?.openDiffSheet?.()) },
      { label: '新建隔离分支（Worktree）', hint: '在独立工作树中创建分支对话', keywords: '新建 Worktree worktree 隔离分支 工作树 分支 新建', run: () => openWorktreeEntry() },
      { label: '查看工作区规则（AGENTS.md）', hint: '查看分层协作规则', keywords: '工作区 规则 agents', run: () => runAction(() => window.TailWorkbenchActions?.openRulesSheet?.()) },
      { label: '常驻主动任务（Dots）', hint: '管理后台持续执行的任务', keywords: '常驻 主动任务 dots', run: () => runAction(() => window.TailWorkbenchActions?.openDotsSheet?.()) },
      { label: '查看上下文窗口', hint: '检查当前会话上下文占用', keywords: '上下文 context 窗口', run: () => runAction(() => window.TailWorkbenchActions?.openContextBreakdownSheet?.()) },
      { label: '文件预览', hint: '浏览工作区文件', keywords: '文件 预览 preview file', run: () => runAction(() => typeof openPreviewSheet === 'function' && openPreviewSheet()) },
      { label: '切换「仅看运行中」', hint: '侧栏筛选', keywords: '运行中 筛选 running', run: () => { const btn = $id('runningOnlyBtn'); if (btn) btn.click(); } },
      // Agent OS 三模块直达入口：模块全局导出缺失时由 typeof 守卫静默跳过。
      { label: '打开 Spaces 项目空间', hint: '动态项目空间总览', keywords: 'spaces 项目空间', run: () => runAction(() => typeof window.TailAISpacesWorkspace?.open === 'function' && window.TailAISpacesWorkspace.open()) },
      { label: '打开跨会话长期记忆', hint: '长期记忆条目管理', keywords: '记忆 memory', run: () => runAction(() => typeof window.TailAIMemoryApprovals?.openMemorySheet === 'function' && window.TailAIMemoryApprovals.openMemorySheet()) },
      { label: '打开动作审批闸门', hint: '待审批动作与历史审计', keywords: '审批 动作 approval', run: () => runAction(() => typeof window.TailAIMemoryApprovals?.openApprovalsSheet === 'function' && window.TailAIMemoryApprovals.openApprovalsSheet()) },
      { label: '打开事件触发与连接器', hint: 'Webhook / 网页巡检 / 安全凭据', keywords: '事件 触发 连接器 webhook', run: () => runAction(() => typeof window.TailAIEventsConnectors?.openEventsSheet === 'function' && window.TailAIEventsConnectors.openEventsSheet()) },
      // 副屏监工直达入口：新标签页打开独立只读看板路由。
      { label: '打开副屏监工模式', hint: '/monitor 独立只读看板', keywords: '副屏 监工 monitor', run: () => runAction(() => window.open('/monitor', '_blank', 'noopener')) },
      { label: '副屏星盘动画', hint: '/monitor?view=orbit 星轨动效', keywords: '副屏 星盘 动画 monitor orbit', run: () => runAction(() => window.open('/monitor?view=orbit', '_blank', 'noopener')) },
      { label: '打开终端（PTY 终端抽屉）', hint: '打开命令行终端 / PTY Drawer', keywords: '打开终端 终端 terminal pty shell 命令行 抽屉 drawer', run: () => openTerminalDrawer() },
    ];
  }

  // 会话检索：按标题与工作目录模糊打分，最多 8 条。
  function searchThreads(keyword) {
    const k = String(keyword || '').trim();
    if (!k) return [];
    const rows = (typeof state !== 'undefined' && Array.isArray(state.threads)) ? state.threads : [];
    const scored = [];
    for (const t of rows) {
      if (!t || !t.id) continue;
      const title = String(t.title || '');
      const dir = String(t.workspace_dir || '');
      const score = fuzzyScore(k, [title || dir || t.id, dir, '会话 对话 thread session'].join(' '));
      if (!score) continue;
      scored.push({ score, item: { label: title || dir || t.id, hint: dir || '会话', threadId: t.id } });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 8).map(row => row.item);
  }

  function paletteEntries(keyword) {
    const k = String(keyword || '').trim();
    const entries = [];
    const matched = searchThreads(k);
    if (matched.length) entries.push({ group: '会话', items: matched });
    const workspaces = rankByFuzzy(k, workspaceActions());
    if (workspaces.length) entries.push({ group: k ? '工作区（匹配）' : '工作区', items: workspaces });
    const engines = rankByFuzzy(k, engineActions());
    if (engines.length) entries.push({ group: k ? '引擎（匹配）' : '引擎', items: engines });
    const accounts = rankByFuzzy(k, accountActions());
    if (accounts.length) entries.push({ group: k ? '账号（匹配）' : '账号', items: accounts });
    const themes = rankByFuzzy(k, themeActions());
    if (themes.length) entries.push({ group: k ? '主题外观（匹配）' : '主题外观', items: themes });
    const actions = rankByFuzzy(k, threadActions());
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
    if (on && typeof scrollChildIntoContainer === 'function') {
      scrollChildIntoContainer(palette.list, on, { block: 'nearest' });
    }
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
    input.addEventListener('compositionstart', () => { composingActive = true; });
    input.addEventListener('compositionend', () => { composingActive = false; paintPalette(); });
    input.addEventListener('input', (e) => {
      if (composingActive || composing(e)) return;
      paintPalette();
    });
    input.addEventListener('keydown', (e) => {
      if (composingActive || composing(e)) return;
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
    composingActive = false;
    palette.open = true;
    palette.mask.hidden = false;
    if (palette.input) { palette.input.value = ''; }
    paintPalette();
    if (palette.input) palette.input.focus();
  }

  function closePalette() {
    palette.open = false;
    composingActive = false;
    if (palette.mask) palette.mask.hidden = true;
  }

  if (typeof window !== 'undefined') {
    window.TailAIUxPaletteTest = {
      fuzzyScore,
      paletteEntries,
      searchThreads,
      openPalette,
      closePalette,
      runPaletteItem,
      getPalette: () => palette,
      isComposingActive: () => composingActive,
    };
  }

  // 顶栏 ⌘K 按钮已移除（概览反馈不佳），命令面板仅通过 Cmd/Ctrl+K 快捷键唤起。
  window.addEventListener('keydown', (e) => {
    if (composingActive || composing(e)) return;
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
      if (typeof clearBranchFileDraft === 'function') clearBranchFileDraft(id);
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
    const dragTargets = [];
    let veil = null, dropKind = '';

    const inlineEditorFor = (e) => {
      const target = e && e.target;
      const element = target && target.nodeType === 1 ? target : target && target.parentElement;
      return element && typeof element.closest === 'function' ? element.closest('form.inline-editor') : null;
    };
    const branchPaneFor = (e) => {
      const target = e && e.target;
      const element = target && target.nodeType === 1 ? target : target && target.parentElement;
      const pane = element && typeof element.closest === 'function' ? element.closest('#branchPane') : null;
      return pane && !pane.hidden ? pane : null;
    };
    const hasFiles = (e) => {
      // 接力弹窗自行接管文件交互，全局落区不得把文件排进主输入框。
      if (document.querySelector('.wr-modal-mask')) return false;
      const dt = e && e.dataTransfer;
      if (!dt) return false;
      const types = dt.types ? Array.from(dt.types) : [];
      return types.indexOf('Files') !== -1 || (dt.files && dt.files.length > 0);
    };
    const showVeil = (kind) => {
      dropKind = kind;
      if (!veil) {
        veil = document.createElement('div');
        veil.className = 'tail-drop-veil';
        document.body.appendChild(veil);
      }
      const branch = kind === 'branch';
      veil.classList.toggle('is-branch-drop', branch);
      veil.textContent = branch ? '松开以添加到侧边对话' : '松开鼠标，将文件加入当前对话';
      $id('branchPane')?.classList.toggle('is-branch-drop-target', branch);
    };
    const hideVeil = () => {
      dragTargets.length = 0;
      dropKind = '';
      $id('branchPane')?.classList.remove('is-branch-drop-target');
      if (veil && veil.parentNode) veil.parentNode.removeChild(veil);
      veil = null;
    };
    const enterTarget = (target) => {
      if (target && !dragTargets.includes(target)) dragTargets.push(target);
    };
    const leaveTarget = (target) => {
      const index = dragTargets.indexOf(target);
      if (index !== -1) dragTargets.splice(index, 1);
    };
    const updateTarget = (e) => {
      if (branchPaneFor(e)) showVeil('branch');
      else showVeil('main');
    };

    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      // 行内编辑框自己接收文件；窗口捕获阶段先让出全屏落区，避免遮罩与主输入框抢占。
      if (inlineEditorFor(e)) {
        hideVeil();
        return;
      }
      enterTarget(e.target);
      updateTarget(e);
    }, true);

    window.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      if (inlineEditorFor(e)) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        hideVeil();
        return;
      }
      // 弹窗打开时让出事件与默认行为，弹窗自己的 drop 处理器负责接收。
      if (document.querySelector('.wr-modal-mask')) { hideVeil(); return false; }
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      enterTarget(e.target);
      updateTarget(e);
    }, true);

    window.addEventListener('dragleave', (e) => {
      // 部分浏览器在离开窗口时不再暴露 Files 类型，不能用 hasFiles 提前返回。
      if (!veil && !dragTargets.length) return;
      leaveTarget(e.target);
      if (!dragTargets.length) hideVeil();
    }, true);

    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) { if (veil) hideVeil(); return; }
      e.preventDefault();
      const files = e.dataTransfer && e.dataTransfer.files;
      const inlineEditor = inlineEditorFor(e);
      const branchPane = branchPaneFor(e);
      hideVeil();
      // 命中行内编辑框时只阻止浏览器默认打开文件，具体添加交给该编辑框的冒泡处理器。
      if (inlineEditor || !files || !files.length) return;
      if (branchPane) {
        if (typeof queueBranchFiles === 'function') runAction(() => queueBranchFiles(files));
        return;
      }
      if (typeof queueFiles === 'function') {
        runAction(() => queueFiles(files));
      } else {
        const input = $id('attachmentPicker');
        if (input) input.click();
      }
    }, true);
    window.addEventListener('dragend', hideVeil);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && (veil || dropKind)) hideVeil();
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

