// 91 跨会话零耗接力（Wait-Then-Run）与长任务提醒的前端交互模块。
// 不依赖框架与其他前端模块；样式自注入，便于浏览器直接加载与 Node VM 沙箱验证。
// 后端契约见 modules/relay_routes.py 与 modules/reminder_routes.py：
//   GET/POST     /api/threads/{tid}/relays                 列出 / 创建接力规则
//   POST         /api/relays                               全局创建接力（create_target=true 由后端新建下游会话）
//   PATCH/DELETE /api/threads/{tid}/relays/{rid}           编辑 / 取消等待中的接力
//   POST         /api/threads/{tid}/relays/{rid}/trigger-now  立即强制触发
//   GET/POST     /api/threads/{tid}/reminder               单会话提醒（push_when_done 等）
//   GET/POST     /api/reminders/settings                   全局提醒阈值（长任务默认 30 分钟；待回答出现即催办）
// 视觉规范：全部颜色/阴影来自 static/app.css 双主题变量；动效仅用 transform/opacity 纯 GPU 合成。
function initWaitRelay() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  if (window.TailAIWaitRelay && window.TailAIWaitRelay.__waitRelayReady) {
    return window.TailAIWaitRelay;
  }

  const STYLE_ID = 'wr-relay-style';
  const RELAY_MODAL_ID = 'wr-relay-modal';
  const REMINDER_MODAL_ID = 'wr-reminder-modal';
  const DEFAULT_THRESHOLD_MIN = 30; // 长任务提醒阈值默认值，与后端 push_hub 默认一致。
  // 等待横条折叠态的 sessionStorage 键前缀，按 relayId 区分。
  const COLLAPSE_KEY_PREFIX = 'tailai_wr_banner_collapsed_';
  // 停靠宿主识别：横条固定停靠在输入框正上方（紧贴 #queueTray）。
  const DOCK_HOST_ID = 'waitRelayTray';
  const DOCK_HOST_CLASS = 'wr-tray-host';
  // 与主输入框保持同一上限：最多 8 个附件，单个队列合计不超过 200 MiB。
  const MAX_ATTACHMENTS = typeof ATTACHMENT_MAX_COUNT === 'number' ? ATTACHMENT_MAX_COUNT : 8;
  const MAX_ATTACH_BYTES = typeof ATTACHMENT_MAX_BYTES === 'number' ? ATTACHMENT_MAX_BYTES : 200 * 1024 * 1024;
  const MAX_ATTACH_LABEL = typeof ATTACHMENT_MAX_LABEL === 'string' ? ATTACHMENT_MAX_LABEL : '200 MiB';

  // 执行模式只接受接力后端约定的三种值；旧值或未知值交由调用方回退默认模式。
  const PERMISSION_MODES = [
    { value: 'auto', label: '读写执行', hint: '当前主模型直接读写工作区并执行命令' },
    { value: 'plan', label: '只读规划', hint: '仅分析与输出方案，所有写入操作与子代理均锁定只读' },
    { value: 'delegate', label: '主审子做', hint: '主对话负责方案与只读审查，编码与验证委派给默认执行子代理' },
  ];
  function normalizePermissionMode(value) {
    const mode = String(value == null ? '' : value).trim();
    return PERMISSION_MODES.some((item) => item.value === mode) ? mode : '';
  }
  function permissionModeLabel(value) {
    const found = PERMISSION_MODES.find((item) => item.value === normalizePermissionMode(value));
    return found ? found.label : '';
  }

  function isImageFile(name, mime) {
    return /^image\//i.test(String(mime || '')) || /\.(?:png|jpe?g|webp|gif)$/i.test(String(name || ''));
  }

  // 与正常对话一致的既有附件预览地址；逐段编码并拒绝协议或路径穿越。
  function existingAttachmentPreviewUrl(threadId, relPath) {
    const tid = String(threadId == null ? '' : threadId).trim();
    const rel = String(relPath == null ? '' : relPath).trim();
    if (!tid || !rel || rel.startsWith('/') || rel.startsWith('\\') || rel.split(/[\\/]/).some((part) => part === '..' || part === '.')) return '';
    return '/api/threads/' + encodeURIComponent(tid) + '/uploads/'
      + rel.split(/[\\/]/).map(encodeURIComponent).join('/');
  }

  function attachmentTotalBytes(list) {
    return list.reduce((total, item) => total + (Math.max(0, Number(item && item.size) || 0)), 0);
  }

  // 单色线性铃铛小标：禁用彩色 Emoji，颜色跟随文本（主题变量）。
  const BELL_SVG = '<svg class="wr-bell" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    + 'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
    + '<path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';
  // 单色线性文件小标：替代无头 Linux 可能缺字形的 Unicode 附件图标。
  const FILE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    + 'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
    + '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>'
    + '<path d="M14 2v6h6"/></svg>';

  // 中文输入法选词期间的按键一律放行，避免回车/Escape 误触提交或关闭。
  function isComposing(event) {
    return Boolean(event && (event.isComposing || event.keyCode === 229));
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function makeElement(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function cleanIdList(raw) {
    // 与后端 _clean_watch_ids 同口径：转字符串、去空白、去重、保序。
    if (raw == null) return [];
    const items = Array.isArray(raw) ? raw : [raw];
    const seen = new Set();
    const out = [];
    items.forEach((item) => {
      const id = String(item == null ? '' : item).trim();
      if (id && !seen.has(id)) { seen.add(id); out.push(id); }
    });
    return out;
  }

  // 过长 ID 的兜底展示文案。
  function shortId(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return '未知会话';
    return text.length > 14 ? text.slice(0, 13) + '…' : text;
  }

  function clampInt(value, low, high, fallback) {
    const num = Math.floor(Number(value));
    if (!Number.isFinite(num)) return fallback;
    return Math.max(low, Math.min(high, num));
  }

  // 中文时长格式化：42秒 / 3分12秒 / 1小时6分，配合 tabular-nums 等宽数字展示。
  function fmtZhDurationCN(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    if (total < 60) return total + '秒';
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h) return h + '小时' + m + '分';
    return m + '分' + (s ? s + '秒' : '');
  }

  function resolveFetch() {
    // 优先应用 bundle 作用域的 apiFetch（自带 401/中文错误处理），其次 window 挂载，最后原生 fetch。
    try { if (typeof apiFetch === 'function') return apiFetch; } catch (_) { /* 独立加载时无此全局 */ }
    try { if (typeof window !== 'undefined' && typeof window.apiFetch === 'function') return window.apiFetch; } catch (_) {}
    try { if (typeof fetch === 'function') return fetch; } catch (_) {}
    return null;
  }

  // 统一请求出口：兼容 apiFetch（已解析 JSON 并抛中文错误）与原生 fetch（Response 形态）。
  async function apiCall(path, opts) {
    const fn = resolveFetch();
    if (!fn) throw new Error('网络请求暂不可用');
    const result = await fn(path, opts || {});
    if (result && typeof result.json === 'function') {
      const data = await result.json().catch(() => ({}));
      if (result && result.ok === false) {
        const detail = data && (data.detail || data.error);
        const error = new Error(detail || ('HTTP ' + (result.status || 0)));
        error.status = result.status;
        throw error;
      }
      return data || {};
    }
    return result || {};
  }

  function globalToastFn() {
    try { if (typeof showToast === 'function') return showToast; } catch (_) { /* 独立加载时无此全局 */ }
    try { if (typeof window !== 'undefined' && typeof window.showToast === 'function') return window.showToast; } catch (_) {}
    return null;
  }

  // 提示统一出口：优先 hooks.onToast（可注入测试桩），否则回落到应用全局 showToast。
  function toast(text, kind, hooks) {
    const hk = hooks && typeof hooks === 'object' ? hooks : {};
    if (typeof hk.onToast === 'function') {
      try { hk.onToast(String(text || ''), kind || 'info'); } catch (_) { /* 提示失败不影响主流程 */ }
      return;
    }
    const fn = globalToastFn();
    if (fn) { try { fn(String(text || '')); } catch (_) { /* 提示失败不影响主流程 */ }
    }
  }

  // 折叠态持久化：sessionStorage 读写全程兜底，隐私模式或沙箱不可用时静默降级为默认展开。
  function readCollapsed(relayId) {
    try {
      if (typeof sessionStorage === 'undefined' || !relayId) return false;
      return sessionStorage.getItem(COLLAPSE_KEY_PREFIX + relayId) === '1';
    } catch (_) { return false; }
  }
  function writeCollapsed(relayId, collapsed) {
    try {
      if (typeof sessionStorage === 'undefined' || !relayId) return;
      if (collapsed) sessionStorage.setItem(COLLAPSE_KEY_PREFIX + relayId, '1');
      else sessionStorage.removeItem(COLLAPSE_KEY_PREFIX + relayId);
    } catch (_) { /* 持久化失败不影响交互 */ }
  }

  // 所有颜色/阴影均取自 app.css 双主题变量（--bg/--surface/--surface-soft/--line/--line-strong/
  // --ink/--ink-2/--ink-3/--accent/--accent-soft/--ok/--warn/--err 与四级阴影），无任何硬编码色值；
  // 全部动效仅使用 transform/opacity 纯 GPU 合成层，无 backdrop-filter 毛玻璃。
  function ensureStyles() {
    if (typeof document.getElementById !== 'function' || typeof document.createElement !== 'function') return;
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    if (!style) return;
    style.id = STYLE_ID;
    style.textContent = `
/* ===== 侧栏徽标：等待接力 / 接力受阻 / 跑完推我铃铛（空闲会话常显单行等待徽标） ===== */
.wr-badge{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%;padding:2px 9px 2px 7px;border:1px solid color-mix(in srgb,var(--accent) 26%,var(--line));border-radius:999px;background:color-mix(in srgb,var(--accent) 8%,var(--surface));color:var(--accent);font-size:10.5px;font-weight:600;line-height:1.2;white-space:nowrap;vertical-align:middle;overflow:hidden;text-overflow:ellipsis}
/* 文案独立成可收缩节点，父级限宽时在圆角内边距内显示省略号。 */
.wr-badge-text{display:block;flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wr-badge.is-blocked{border-color:color-mix(in srgb,var(--warn) 30%,var(--line));background:color-mix(in srgb,var(--warn) 10%,var(--surface));color:var(--warn)}
.wr-bell-wrap{display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;vertical-align:middle;color:var(--ink-3)}
.wr-bell{width:13px;height:13px;display:block}
/* ===== 等待横条：停靠输入框正上方，支持折叠/展开 ===== */
.wr-wait-banner{box-sizing:border-box;width:100%;max-width:100%;min-width:0;margin:0 0 10px;padding:12px 14px;border:1px solid color-mix(in srgb,var(--accent) 30%,var(--line));border-radius:14px;background:var(--surface);background-image:linear-gradient(135deg,color-mix(in srgb,var(--accent) 5%,transparent),transparent 46%);color:var(--ink);box-shadow:var(--card-shadow);overflow:hidden;animation:wr-fade-in .22s ease-out both}
.wr-wait-banner *{box-sizing:border-box}
.wr-wait-banner[hidden]{display:none!important}
.wr-wait-banner.is-collapsed{padding:8px 12px;margin-bottom:8px}
.wr-wait-head{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}
.wr-wait-pill{display:inline-flex;align-items:center;gap:6px;flex:none;padding:4px 9px;border:1px solid color-mix(in srgb,var(--accent) 30%,var(--line));border-radius:999px;background:color-mix(in srgb,var(--accent) 9%,var(--surface));color:var(--accent);font-size:11px;font-weight:650;line-height:1}
.wr-wait-att{display:inline-flex;align-items:center;gap:5px;flex:none;padding:4px 9px;border:1px solid var(--line);border-radius:999px;background:var(--surface-soft);color:var(--ink-2);font-size:11px;font-weight:600;line-height:1;white-space:nowrap}
.wr-wait-dot{width:6px;height:6px;flex:0 0 6px;border-radius:50%;background:var(--accent);animation:wr-pulse 1.8s ease-in-out infinite}
.wr-wait-banner.is-blocked .wr-wait-dot{background:var(--warn)}
.wr-wait-banner.is-blocked .wr-wait-pill{border-color:color-mix(in srgb,var(--warn) 30%,var(--line));background:color-mix(in srgb,var(--warn) 10%,var(--surface));color:var(--warn)}
.wr-wait-title{min-width:0;flex:1 1 auto;font-size:12.5px;font-weight:600;color:var(--ink);overflow-wrap:anywhere}
.wr-wait-count{flex:none;color:var(--ink-3);font-size:11px;white-space:nowrap;font-variant-numeric:tabular-nums}
.wr-wait-toggle{flex:none;display:inline-flex;align-items:center;justify-content:center;min-height:30px;padding:4px 11px;border:1px solid var(--line);border-radius:999px;background:var(--surface-soft);color:var(--ink-2);font-family:inherit;font-size:11px;font-weight:600;line-height:1;cursor:pointer;transition:transform .12s ease}
.wr-wait-toggle:active{transform:scale(.94)}
/* 展开态正文：列表 / 指令预览 / 操作区 / 错误反馈 */
.wr-wait-body{display:block;min-width:0;animation:wr-fade-in .18s ease-out both}
.wr-wait-banner.is-collapsed .wr-wait-body{display:none}
.wr-wait-list{display:flex;flex-direction:column;gap:6px;min-width:0;margin:10px 0 8px;padding:0;border:0}
.wr-wait-item{display:flex;align-items:center;gap:8px;min-width:0;max-width:100%}
.wr-wait-name{min-width:0;flex:1 1 auto;font-size:12.5px;color:var(--ink-2);overflow-wrap:anywhere}
.wr-pill{flex:none;display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:600;line-height:1.3;border:1px solid var(--line);background:var(--surface-soft);color:var(--ink-3);font-variant-numeric:tabular-nums}
.wr-pill.is-done{border-color:color-mix(in srgb,var(--ok) 32%,var(--line));background:color-mix(in srgb,var(--ok) 9%,var(--surface));color:var(--ok)}
.wr-pill.is-fail{border-color:color-mix(in srgb,var(--err) 30%,var(--line));background:color-mix(in srgb,var(--err) 8%,var(--surface));color:var(--err)}
.wr-pill.is-run{border-color:color-mix(in srgb,var(--accent) 30%,var(--line));background:color-mix(in srgb,var(--accent) 8%,var(--surface));color:var(--accent)}
.wr-wait-prompt{margin:0 0 10px;padding:8px 10px;border-radius:9px;background:var(--surface-soft);color:var(--ink-2);font-size:12px;line-height:1.55;overflow-wrap:anywhere;white-space:pre-wrap}
.wr-wait-prompt-label{color:var(--ink-3);font-weight:600}
.wr-wait-actions{display:flex;flex-wrap:wrap;gap:8px;min-width:0}
.wr-wait-feedback{margin-top:9px;padding:7px 10px;border:1px solid color-mix(in srgb,var(--err) 28%,var(--line));border-radius:9px;background:color-mix(in srgb,var(--err) 8%,var(--surface));color:var(--err);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.wr-wait-feedback[hidden]{display:none!important}
/* ===== 通用按钮：触控高度不低于 40px，按压回弹走 transform 纯 GPU ===== */
.wr-btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:40px;max-width:100%;padding:8px 13px;border:1px solid var(--line);border-radius:9px;background:var(--surface-soft);color:var(--ink-2);font-family:inherit;font-size:12.5px;font-weight:600;line-height:1.3;white-space:nowrap;cursor:pointer;transition:transform .12s ease}
@media (hover: hover) and (pointer: fine){.wr-btn:hover:not(:disabled){border-color:var(--line-strong);color:var(--ink)}}
.wr-btn:active:not(:disabled){transform:scale(.97)}
.wr-btn:disabled{cursor:not-allowed;opacity:.55}
.wr-btn-primary{border-color:var(--accent);background:var(--accent);color:var(--surface)}
@media (hover: hover) and (pointer: fine){.wr-btn-primary:hover:not(:disabled){border-color:var(--accent);color:var(--surface)}}
/* ===== 配置弹窗：桌面居中对话框，≤768px 切底部抽屉（Bottom Sheet） ===== */
.wr-modal-mask{position:fixed;inset:0;z-index:99992;display:flex;align-items:center;justify-content:center;padding:20px;background:color-mix(in srgb,var(--ink) 46%,transparent);animation:wr-mask-in .18s ease-out both}
/* 暗色主题使用深色底变量压暗遮罩，避免浅色 --ink 造成泛白雾感。 */
:root[data-theme="dark"] .wr-mask{background:color-mix(in srgb,var(--bg) 78%,transparent)}
.wr-modal{box-sizing:border-box;display:flex;flex-direction:column;width:100%;max-width:520px;max-height:min(88vh,680px);border:1px solid var(--line);border-radius:16px;background:var(--surface);color:var(--ink);box-shadow:var(--sheet-shadow);overflow:hidden;animation:wr-modal-in .22s cubic-bezier(.2,.8,.3,1) both}
.wr-modal *{box-sizing:border-box}
.wr-modal-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex:none;padding:14px 16px 12px;border-bottom:1px solid var(--line)}
.wr-modal-head-text{min-width:0;flex:1 1 auto}
.wr-modal-title{min-width:0;margin:0;font-size:14.5px;font-weight:650;line-height:1.4;overflow-wrap:anywhere}
.wr-modal-sub{min-width:0;margin:3px 0 0;font-size:11.5px;color:var(--ink-3);line-height:1.5;overflow-wrap:anywhere}
.wr-modal-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;margin:-6px -8px -6px 0;border:0;border-radius:9px;background:transparent;color:var(--ink-3);font-family:inherit;font-size:15px;line-height:1;cursor:pointer;transition:transform .12s ease}
@media (hover: hover) and (pointer: fine){.wr-modal-close:hover{background:var(--surface-soft);color:var(--ink)}}
.wr-modal-close:active{transform:scale(.92)}
.wr-modal-body{flex:1 1 auto;min-height:0;max-width:100%;padding:12px 16px;overflow-y:auto;overflow-x:hidden;scrollbar-gutter:stable}
.wr-field{margin:0 0 14px;min-width:0;max-width:100%}
.wr-field-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;margin:0 0 7px}
.wr-field-head>.wr-field-label{flex:0 1 auto;min-width:0;margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wr-quick-btn{display:inline-flex;align-items:center;justify-content:center;flex:none;min-height:30px;max-width:64%;padding:4px 10px;border:1px solid var(--line);border-radius:999px;background:var(--surface-soft);color:var(--ink-2);font-family:inherit;font-size:11px;font-weight:600;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;transition:transform .12s ease}
@media (hover: hover) and (pointer: fine){.wr-quick-btn:hover:not(:disabled){border-color:var(--line-strong);color:var(--ink)}}
.wr-quick-btn:active:not(:disabled){transform:scale(.97)}
.wr-quick-btn.is-selected{border-color:var(--accent);background:var(--accent-soft);color:var(--accent)}
.wr-quick-btn:disabled{cursor:not-allowed;opacity:.55}
.wr-field-label{display:block;margin:0 0 7px;color:var(--ink-2);font-size:12px;font-weight:650;line-height:1.4}
.wr-field-hint{margin:6px 0 0;color:var(--ink-3);font-size:11px;line-height:1.5;overflow-wrap:anywhere}
/* 搜索框：输入 + 一键清空（×） */
.wr-search{display:flex;align-items:center;gap:7px;min-width:0;margin:0 0 8px}
.wr-filter{display:block;flex:1 1 auto;width:100%;min-width:0;min-height:40px;margin:0;padding:8px 11px;border:1px solid var(--line);border-radius:9px;outline:0;background:var(--surface-soft);color:var(--ink);font-family:inherit;font-size:13px;line-height:1.4}
.wr-filter::placeholder{color:var(--ink-3);opacity:1}
.wr-filter:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.wr-search-clear{flex:none;display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border:1px solid var(--line);border-radius:999px;background:var(--surface-soft);color:var(--ink-3);font-family:inherit;font-size:14px;line-height:1;cursor:pointer;transition:transform .12s ease}
@media (hover: hover) and (pointer: fine){.wr-search-clear:hover{color:var(--ink);border-color:var(--line-strong)}}
.wr-search-clear:active{transform:scale(.9)}
.wr-search-clear[hidden]{display:none}
/* 前置候选：双行卡片（第一行 选中图标+标题+状态/耗时胶囊，第二行 工作摘要） */
.wr-cands{display:flex;flex-direction:column;gap:8px;max-width:100%;max-height:230px;overflow-y:auto;overflow-x:hidden;padding:1px}
.wr-cand{display:flex;align-items:flex-start;gap:9px;width:100%;min-width:0;padding:9px 11px;border:1px solid var(--line);border-radius:12px;background:var(--surface);color:var(--ink-2);font-family:inherit;font-size:12.5px;line-height:1.35;text-align:left;cursor:pointer;transition:background-color .12s ease,border-color .12s ease}
@media (hover: hover) and (pointer: fine){.wr-cand:hover:not(:disabled){border-color:var(--line-strong);background:var(--surface-soft)}}
.wr-cand:active:not(:disabled){background:color-mix(in srgb,var(--accent) 7%,var(--surface-soft));border-color:color-mix(in srgb,var(--accent) 22%,var(--line))}
.wr-cand.is-selected{border-color:var(--accent);background:var(--accent-soft)}
.wr-cand:disabled{cursor:default;opacity:.72}
.wr-cand.is-locked{border-style:dashed}
.wr-cand-check{flex:none;display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;margin-top:1px;border:1.5px solid var(--line-strong);border-radius:50%;background:var(--surface);font-size:11px;line-height:1}
.wr-cand-check span{display:inline-block;opacity:0;transform:scale(.4);transition:opacity .15s ease,transform .15s ease}
.wr-cand.is-selected .wr-cand-check{border-color:var(--accent);background:var(--accent)}
.wr-cand.is-selected .wr-cand-check span{opacity:1;transform:scale(1)}
.wr-cand-check span{color:var(--surface)}
.wr-cand-main{min-width:0;flex:1 1 auto;display:flex;flex-direction:column;gap:3px}
.wr-cand-row1{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.wr-cand-name{min-width:0;max-width:100%;flex:0 1 auto;font-size:12.5px;font-weight:600;color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wr-cand-status{flex:none;padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:600;line-height:1.4;border:1px solid var(--line);background:var(--surface-soft);color:var(--ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.wr-cand-status.is-done{border-color:color-mix(in srgb,var(--ok) 32%,var(--line));background:color-mix(in srgb,var(--ok) 9%,var(--surface));color:var(--ok)}
.wr-cand-status.is-fail{border-color:color-mix(in srgb,var(--err) 30%,var(--line));background:color-mix(in srgb,var(--err) 8%,var(--surface));color:var(--err)}
.wr-cand-status.is-run{border-color:color-mix(in srgb,var(--accent) 30%,var(--line));background:color-mix(in srgb,var(--accent) 8%,var(--surface));color:var(--accent)}
.wr-cand-row2{min-width:0;font-size:11.5px;color:var(--ink-3);line-height:1.5}
/* 次行摘要固定单行，320px 窄屏也只占双行卡片的第二行。 */
.wr-pick-summary{display:block;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wr-cand-row2.is-empty{color:color-mix(in srgb,var(--ink-3) 55%,transparent)}
.wr-cand.is-selected .wr-cand-row2{color:var(--ink-2)}
.wr-cands-empty{margin:2px 0;color:var(--ink-3);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.wr-prompt{display:block;width:100%;min-width:0;min-height:96px;max-height:220px;margin:0;padding:9px 11px;border:1px solid var(--line);border-radius:10px;outline:0;background:var(--surface-soft);color:var(--ink);font-family:inherit;font-size:13px;line-height:1.55;resize:vertical;overflow-wrap:anywhere}
.wr-prompt::placeholder{color:var(--ink-3);opacity:1}
.wr-prompt:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
/* 接力附件：沿用主输入框 soft-btn 芯片视觉，支持自然换行与图片缩略图。 */
.wr-att-bar{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px;margin:7px 0 0}
.wr-att-add{min-height:36px;padding:6px 11px;border:1px solid var(--line);border-radius:9px;background:var(--surface);color:var(--ink-2);font-family:inherit;font-size:12px;font-weight:600;line-height:1.3;cursor:pointer}
@media (hover: hover) and (pointer: fine){.wr-att-add:hover{border-color:var(--line-strong);color:var(--ink)}}
.wr-att-hint{min-width:0;color:var(--ink-3);font-size:11px;line-height:1.5}
.wr-att-input{display:none}
.wr-att-list{display:flex;flex-wrap:wrap;gap:6px;min-width:0;margin:7px 0 0}
.wr-att-list:empty{display:none}
.wr-att-chip{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;padding:4px 6px 4px 4px;border:1px solid var(--line);border-radius:12px;background:var(--surface-soft);color:var(--ink-2);font-family:inherit;font-size:12px;line-height:1.3}
.wr-att-thumb{display:block;flex:none;width:30px;height:30px;border-radius:8px;object-fit:cover;background:var(--surface)}
.wr-att-ico{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:none;color:var(--ink-3)}
.wr-att-ico svg{width:14px;height:14px;display:block}
.wr-att-name{display:block;min-width:0;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wr-att-remove{display:inline-flex;align-items:center;justify-content:center;flex:none;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--ink-3);font-family:inherit;font-size:16px;line-height:1;cursor:pointer}
@media (hover: hover) and (pointer: fine){.wr-att-remove:hover{background:var(--surface);color:var(--err)}}
.wr-field.is-dragover .wr-prompt,.wr-field.is-dragover .wr-att-list{border-color:var(--accent);background:var(--accent-soft)}
@media (max-width:480px){.wr-att-name{max-width:52vw}.wr-att-hint{flex-basis:100%}}
@media (pointer:coarse){.wr-att-add,.wr-att-remove{min-height:44px}.wr-att-remove{width:36px}}
.wr-seg{display:flex;flex-wrap:wrap;gap:8px;min-width:0}
.wr-seg-btn{display:inline-flex;align-items:center;gap:6px;min-height:40px;max-width:100%;padding:7px 12px;border:1px solid var(--line);border-radius:9px;background:var(--surface);color:var(--ink-2);font-family:inherit;font-size:12.5px;font-weight:600;line-height:1.3;cursor:pointer;white-space:nowrap;transition:transform .12s ease}
@media (hover: hover) and (pointer: fine){.wr-seg-btn:hover:not(:disabled){border-color:var(--line-strong)}}
.wr-seg-btn:active:not(:disabled){transform:scale(.97)}
.wr-seg-btn.is-selected{border-color:var(--accent);background:var(--accent-soft);color:var(--accent)}
/* 执行模式固定三等分：桌面与 320px 窄屏均保持单行，说明文字自然换行。 */
.wr-permission-seg{flex-wrap:nowrap}
.wr-permission-seg .wr-seg-btn{flex:1 1 0;min-width:0;padding-left:6px;padding-right:6px;text-align:center}
/* 开关：滑块位移走 transform 纯 GPU 过渡 */
.wr-switch-row{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;min-height:40px;margin:0;padding:7px 11px;border:1px solid var(--line);border-radius:9px;background:var(--surface);color:var(--ink-2);font-family:inherit;font-size:12.5px;font-weight:550;line-height:1.4;text-align:left;cursor:pointer}
.wr-switch-row[aria-checked="true"]{border-color:color-mix(in srgb,var(--accent) 40%,var(--line));background:var(--accent-soft)}
.wr-switch-label{min-width:0;overflow-wrap:anywhere}
.wr-switch{position:relative;flex:none;width:38px;height:22px;border-radius:999px;background:var(--line-strong)}
.wr-switch::after{content:"";position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:var(--surface);box-shadow:var(--card-shadow);transition:transform .18s cubic-bezier(.2,.8,.3,1)}
.wr-switch-row[aria-checked="true"] .wr-switch{background:var(--accent)}
.wr-switch-row[aria-checked="true"] .wr-switch::after{transform:translateX(16px)}
.wr-num{display:block;width:110px;min-width:0;min-height:40px;margin:0;padding:8px 11px;border:1px solid var(--line);border-radius:9px;outline:0;background:var(--surface-soft);color:var(--ink);font-family:inherit;font-size:13px;line-height:1.4}
.wr-num:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.wr-pill-group{display:flex;flex-wrap:wrap;gap:8px;min-width:0;margin:0 0 8px}
.wr-pill-btn{display:inline-flex;align-items:center;justify-content:center;min-height:40px;min-width:56px;padding:7px 12px;border:1px solid var(--line);border-radius:999px;background:var(--surface);color:var(--ink-2);font-family:inherit;font-size:12px;font-weight:600;cursor:pointer;transition:transform .12s ease}
.wr-pill-btn:active:not(:disabled){transform:scale(.96)}
.wr-pill-btn.is-selected{border-color:var(--accent);background:var(--accent-soft);color:var(--accent)}
/* ===== 提醒设置弹窗：紧凑分区、同行阈值控件与低调提示条 ===== */
.wr-remind-section{min-width:0;max-width:100%;margin:0 0 12px;padding:12px;border:0;border-radius:12px;background:var(--surface-soft)}
.wr-remind-section .wr-field-label{margin:0 0 9px}
.wr-remind-section .wr-field-hint{margin:8px 0 0}
.wr-threshold-control-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px 10px;min-width:0;max-width:100%}
.wr-threshold-control-row .wr-pill-group{margin:0;gap:6px;flex:0 1 auto}
.wr-threshold-control-row .wr-pill-btn{min-width:0;min-height:36px;padding:5px 10px;font-size:11.5px;line-height:1.2}
.wr-threshold-control-row .wr-pill-group+.wr-num-unit-wrap{margin-left:auto}
.wr-num-unit-wrap{position:relative;display:inline-flex;align-items:center;flex:0 0 auto;min-width:0;max-width:100%}
.wr-num-unit-wrap .wr-num{width:112px;min-height:36px;padding:6px 38px 6px 10px;border-radius:10px;background:var(--surface);text-align:right;font-variant-numeric:tabular-nums}
.wr-num-unit-wrap .wr-num-thread-threshold{width:200px;max-width:100%;text-align:left;padding-left:11px}
.wr-num-unit{position:absolute;right:10px;top:50%;transform:translateY(-50%);pointer-events:none;color:var(--ink-3);font-size:11px;font-weight:600;line-height:1;white-space:nowrap}
.wr-threshold-control-row .wr-quick-btn{margin-left:auto;min-height:36px}
.wr-remind-note-bar{display:flex;align-items:flex-start;gap:8px;min-width:0;max-width:100%;margin:0 0 12px;padding:9px 11px;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--ink-2);font-size:11.5px;line-height:1.5;overflow-wrap:anywhere}
.wr-remind-dot{flex:none;width:6px;height:6px;margin-top:5px;border-radius:50%;background:var(--accent)}
.wr-remind-note-text{min-width:0;flex:1 1 auto}
.wr-modal-error{margin:0 0 12px;padding:8px 10px;border:1px solid color-mix(in srgb,var(--err) 28%,var(--line));border-radius:9px;background:color-mix(in srgb,var(--err) 8%,var(--surface));color:var(--err);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.wr-modal-error[hidden]{display:none!important}
.wr-modal-foot{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:9px;flex:none;padding:12px 16px;border-top:1px solid var(--line)}
.wr-modal button:focus-visible,.wr-filter:focus-visible,.wr-prompt:focus-visible,.wr-num:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
/* ===== 执行模型：紧凑摘要 + 纯自定义展开面板（仅 transform/opacity 过渡） ===== */
.wr-model-trigger{display:flex;align-items:center;gap:8px;width:100%;min-width:0;min-height:40px;padding:8px 11px;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--ink-2);font-family:inherit;font-size:12.5px;line-height:1.4;text-align:left;cursor:pointer;transition:transform .12s ease}
@media (hover: hover) and (pointer: fine){.wr-model-trigger:hover:not(:disabled){border-color:var(--line-strong)}}
.wr-model-trigger:active:not(:disabled){transform:scale(.985)}
.wr-model-trigger-main{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wr-model-trigger-state{flex:none;color:var(--ink-3);font-size:10.5px;font-weight:500}
.wr-model-account-badge{flex:none;max-width:34%;padding:2px 7px;border:1px solid var(--line);border-radius:999px;background:var(--surface-soft);color:var(--ink-3);font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wr-model-arrow{flex:none;display:inline-block;color:var(--ink-3);font-size:11px;transform:rotate(0deg);transition:transform .18s ease,opacity .18s ease}
.wr-model-trigger[aria-expanded="true"] .wr-model-arrow{transform:rotate(180deg)}
.wr-model-panel{display:none;transform-origin:top center}
.wr-model-panel.is-open{display:block;pointer-events:auto;animation:wrModelIn .18s ease both}
/* 作者样式可能给容器设置 display，隐藏态必须用 important 彻底退出布局。 */
.wr-model-accounts[hidden],.wr-model-efforts[hidden],.wr-model-levels[hidden],.wr-model-account-row[hidden],.wr-model-account-badge[hidden]{display:none!important}
.wr-model-inner{margin-top:8px;padding:10px;border:1px solid var(--line);border-radius:10px;background:var(--surface-soft)}
.wr-model-sub-label{display:block;margin:8px 0 6px;color:var(--ink-3);font-size:10.5px;font-weight:600;line-height:1.4}
.wr-model-sub-label:first-child{margin-top:0}
.wr-model-engines,.wr-model-efforts,.wr-model-accounts{display:flex;flex-wrap:wrap;gap:6px;min-width:0}
.wr-model-pill{display:inline-flex;align-items:center;justify-content:center;gap:5px;min-height:40px;max-width:100%;padding:7px 10px;border:1px solid var(--line);border-radius:999px;background:var(--surface);color:var(--ink-2);font-family:inherit;font-size:11.5px;font-weight:600;line-height:1.3;white-space:nowrap;cursor:pointer;transition:transform .12s ease}
@media (hover: hover) and (pointer: fine){.wr-model-pill:hover:not(:disabled){border-color:var(--line-strong)}}
.wr-model-pill:active:not(:disabled){transform:scale(.97)}
.wr-model-pill.is-selected{border-color:var(--accent);background:var(--accent-soft);color:var(--accent)}
.wr-model-pill.is-unlogged{opacity:.62}
.wr-model-pill:disabled{cursor:not-allowed;opacity:.55}
.wr-model-list{display:flex;flex-direction:column;gap:5px;max-height:238px;overflow-y:auto;overflow-x:hidden;padding:1px}
.wr-model-option{display:flex;align-items:center;gap:8px;width:100%;min-width:0;min-height:40px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--ink-2);font-family:inherit;font-size:12px;line-height:1.4;text-align:left;cursor:pointer;transition:transform .12s ease}
@media (hover: hover) and (pointer: fine){.wr-model-option:hover:not(:disabled){border-color:var(--line-strong)}}
.wr-model-option:active:not(:disabled){transform:scale(.99)}
.wr-model-option.is-selected{border-color:var(--accent);background:var(--accent-soft);color:var(--accent)}
.wr-model-option-name{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
.wr-model-rate{flex:none;color:var(--ink-3);font-size:10px;font-variant-numeric:tabular-nums}
.wr-model-levels{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:6px;padding-top:6px;border-top:1px solid var(--line)}
.wr-model-account-row{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:10px;padding-top:9px;border-top:1px solid var(--line)}
.wr-model-account-text{flex:1 1 120px;min-width:0;color:var(--ink-2);font-size:11px;line-height:1.5;overflow-wrap:anywhere}
.wr-model-account-action{min-height:40px;padding:6px 10px}
.wr-model-search-clear{width:40px;height:40px}
.wr-model-empty{color:var(--ink-3);font-size:11.5px;line-height:1.5}
.wr-wait-model{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:100%;margin-left:auto;padding:3px 8px;border:1px solid var(--line);border-radius:999px;background:var(--surface-soft);color:var(--ink-3);font-size:10.5px;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wr-wait-model-compact{display:none}
.wr-wait-banner.is-collapsed .wr-wait-model-full{display:none}
.wr-wait-banner.is-collapsed .wr-wait-model-compact{display:inline}
/* 执行模式是与模型并列的轻量胶囊，不引入额外强调色。 */
.wr-wait-mode{display:inline-flex;align-items:center;flex:none;max-width:100%;padding:3px 8px;border:1px solid var(--line);border-radius:999px;background:var(--surface-soft);color:var(--ink-3);font-size:10.5px;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wr-wait-mode.is-only{margin-left:auto}
/* ===== 纯 GPU 关键帧：仅 opacity/transform，可独立合成，无重排重绘 ===== */
@keyframes wr-fade-in{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
@keyframes wrModelIn{from{opacity:0;transform:translateY(-4px) scale(.99)}to{opacity:1;transform:none}}
@keyframes wr-mask-in{from{opacity:0}to{opacity:1}}
@keyframes wr-modal-in{from{opacity:0;transform:translateY(16px) scale(.985)}to{opacity:1;transform:none}}
@keyframes wr-sheet-in{from{opacity:.7;transform:translateY(100%)}to{opacity:1;transform:none}}
@keyframes wr-pulse{0%,100%{opacity:1}50%{opacity:.35}}
/* 移动端（≤768px）：弹窗切底部抽屉形态；390/320 窄屏下按钮换行、文字不溢出 */
@media (max-width:768px){
  .wr-modal-mask{align-items:flex-end;padding:0}
  .wr-modal{max-width:100%;max-height:88vh;border:0;border-radius:16px 16px 0 0;animation-name:wr-sheet-in}
  .wr-modal-head{padding:13px 14px 11px}
  .wr-modal-body{padding:10px 14px}
  .wr-modal-foot{padding:10px 14px;padding-bottom:calc(10px + env(safe-area-inset-bottom,0px))}
  .wr-modal-foot .wr-btn{flex:1 1 auto;min-width:0}
  .wr-filter,.wr-prompt,.wr-num,.wr-modal .wr-num-unit-wrap .wr-num{font-size:16px}
  .wr-field-head{gap:6px}
  .wr-quick-btn{min-height:36px;max-width:62%;padding-left:8px;padding-right:8px}
  .wr-threshold-control-row .wr-pill-btn,.wr-num-unit-wrap .wr-num,.wr-threshold-control-row .wr-quick-btn{min-height:40px}
  .wr-num-unit-wrap .wr-num-thread-threshold{width:220px}
  .wr-btn,.wr-seg-btn,.wr-pill-btn,.wr-search-clear,.wr-model-trigger,.wr-model-pill,.wr-model-option,.wr-model-account-action,.wr-model-search-clear{min-height:42px}
  .wr-wait-actions .wr-btn{flex:1 1 auto;min-width:0}
  .wr-wait-title{font-size:12px}
  .wr-cand-name{max-width:60%}
}
@media (pointer:coarse){.wr-btn,.wr-seg-btn,.wr-pill-btn,.wr-model-trigger,.wr-model-pill,.wr-model-option,.wr-model-account-action,.wr-model-search-clear{min-height:44px}.wr-quick-btn{min-height:40px}.wr-threshold-control-row .wr-pill-btn,.wr-num-unit-wrap .wr-num,.wr-threshold-control-row .wr-quick-btn{min-height:44px}}
/* 减少动态效果：关闭全部过渡与动画，状态变化仍以文字与颜色明确表达。 */
@media (prefers-reduced-motion:reduce){
  .wr-wait-banner,.wr-wait-body,.wr-wait-dot,.wr-modal-mask,.wr-modal,.wr-btn,.wr-seg-btn,.wr-quick-btn,.wr-cand,.wr-cand-check span,.wr-switch,.wr-switch::after,.wr-pill-btn,.wr-wait-toggle,.wr-modal-close,.wr-search-clear,.wr-model-trigger,.wr-model-pill,.wr-model-option,.wr-model-arrow,.wr-model-panel{transition:none!important;animation:none!important}
}
/* 框内字号智能分端自适应：桌面 13px、非苹果触屏 13.5px、苹果触屏文本输入 16px 防放大。 */
@media (pointer:coarse){:root:not(.is-apple-touch) :is(.wr-filter,.wr-prompt,.wr-num){font-size:16px !important}}
:root.is-apple-touch :is(.wr-filter,.wr-prompt,.wr-num){font-size:16px !important}
`;
    const host = document.head || document.documentElement;
    if (host && typeof host.appendChild === 'function') host.appendChild(style);
  }

  // ===== waiting_relay 摘要归一化：兼容后端 list_waiting_relay_summary_map 的字段口径 =====
  function normalizeWaitingRelay(thread) {
    if (!thread || typeof thread !== 'object') return null;
    const raw = thread.waiting_relay && typeof thread.waiting_relay === 'object'
      ? thread.waiting_relay
      : (thread.waitingRelay && typeof thread.waitingRelay === 'object' ? thread.waitingRelay : null);
    if (!raw) return null;
    const ids = cleanIdList(raw.watch_thread_ids);
    const titlesMap = {};
    const absorb = (map) => {
      if (!map || typeof map !== 'object') return;
      Object.keys(map).forEach((key) => {
        const value = map[key];
        if (value != null && String(value) !== '') titlesMap[String(key)] = String(value);
      });
    };
    absorb(raw.titles);          // 侧栏可直接内嵌 titles 映射
    absorb(thread.relay_titles); // 或挂在会话上的 relay_titles
    const watchTitles = Array.isArray(raw.watch_titles)
      ? raw.watch_titles.map((item) => String(item == null ? '' : item)) : [];
    return {
      relayId: String(raw.relay_id || raw.id || ''),
      status: String(raw.status) === 'blocked' ? 'blocked' : 'waiting',
      ids,
      titlesMap,
      watchTitles,
      completed: new Set(cleanIdList(raw.completed_ids)),
      failed: new Set(cleanIdList(raw.failed_ids)),
      triggerOn: String(raw.trigger_on || 'done'),
      autoAccept: raw.auto_accept_recommended === true,
      handoffMode: raw.handoff_mode == null ? '' : String(raw.handoff_mode),
      promptPreview: String(raw.prompt_preview || raw.prompt || ''),
      attachments: Array.isArray(raw.attachments) ? raw.attachments.slice() : [],
      attachmentCount: Math.max(0, Number(raw.attachment_count) || 0)
        || (Array.isArray(raw.attachments) ? raw.attachments.length : 0),
    };
  }

  // 上游标题解析：内嵌 titles 映射 → 对齐位次的 watch_titles → 截断 ID 兜底。
  function upstreamTitle(info, id, index) {
    const key = String(id);
    if (info.titlesMap[key]) return info.titlesMap[key];
    if (info.watchTitles.length === info.ids.length && info.watchTitles[index]) return info.watchTitles[index];
    return shortId(key);
  }

  // ===== 对外辅助 1：后端 relay 对象 → 统一摘要（供 60/90/10 模块共享同一份口径） =====
  // relay 为空或 status 不是 waiting/blocked 时返回 null；缺 watch_titles 时按 id 从 threads 补齐。
  function buildWaitingRelaySummary(relay, threads) {
    if (!relay || typeof relay !== 'object') return null;
    const status = String(relay.status || 'waiting');
    if (status !== 'waiting' && status !== 'blocked') return null;
    const ids = cleanIdList(relay.watch_thread_ids);
    // 标题补齐链路：watch_titles 对齐位次 → 内嵌 titles 映射 → threads 按 id 查 → 截断 ID 兜底。
    const titleById = {};
    const absorb = (map) => {
      if (!map || typeof map !== 'object') return;
      Object.keys(map).forEach((key) => {
        const value = map[key];
        if (value != null && String(value) !== '') titleById[String(key)] = String(value);
      });
    };
    absorb(relay.titles);
    (Array.isArray(threads) ? threads : []).forEach((item) => {
      if (item && typeof item === 'object' && item.id != null) {
        const text = String(item.title || item.name || '').trim();
        if (text) titleById[String(item.id)] = text;
      }
    });
    const rawTitles = Array.isArray(relay.watch_titles)
      ? relay.watch_titles.map((item) => String(item == null ? '' : item)) : [];
    const watchTitles = ids.map((id, index) => rawTitles[index] || titleById[id] || shortId(id));
    return {
      relay_id: String(relay.relay_id || relay.id || ''),
      watch_thread_ids: ids,
      watch_titles: watchTitles,
      completed_ids: cleanIdList(relay.completed_ids),
      failed_ids: cleanIdList(relay.failed_ids),
      trigger_on: String(relay.trigger_on || 'done'),
      auto_accept_recommended: relay.auto_accept_recommended === true,
      handoff_mode: relay.handoff_mode == null ? '' : String(relay.handoff_mode),
      status: status === 'blocked' ? 'blocked' : 'waiting',
      prompt_preview: String(relay.prompt_preview || relay.prompt || ''),
      attachments: Array.isArray(relay.attachments) ? relay.attachments.slice() : [],
      attachment_count: Math.max(0, Number(relay.attachment_count) || 0)
        || (Array.isArray(relay.attachments) ? relay.attachments.length : 0),
    };
  }

  // 在 state.threads 中按 id 找会话条目。
  function findThreadById(stateObj, id) {
    const list = Array.isArray(stateObj.threads) ? stateObj.threads : [];
    const key = String(id);
    return list.find((item) => item && String(item.id) === key) || null;
  }

  // ===== 对外辅助 2：保存后的 relay 与可选 newThread 同步写入内存态 =====
  // 写 stateObj.threads（数组，不存在则插头部，存在则合并/更新 waiting_relay）与当前活跃会话对象
  // （兼容 stateObj.activeThread 与 stateObj.activeThreadId 对应条目，以及 newThread 切入场景）。
  // savedRelay 传 null 表示清除等待态。返回 { targetId, summary, thread }。
  function applySavedRelayToState(stateObj, savedRelay, newThread, explicitTargetId) {
    if (!stateObj || typeof stateObj !== 'object') return { targetId: '', summary: null, thread: null };
    if (!Array.isArray(stateObj.threads)) stateObj.threads = [];

    // newThread 同步写入 threads，并按既有契约切入该会话；宿主随后仅刷新底栏。
    if (newThread && typeof newThread === 'object' && newThread.id != null) {
      const nid = String(newThread.id);
      const idx = stateObj.threads.findIndex((item) => item && String(item.id) === nid);
      const merged = idx >= 0 ? Object.assign({}, stateObj.threads[idx], newThread) : Object.assign({}, newThread);
      if (idx >= 0) stateObj.threads[idx] = merged; else stateObj.threads.unshift(merged);
      stateObj.activeThreadId = newThread.id;
      stateObj.activeThread = merged;
    }

    const activeId = String(stateObj.activeThreadId
      ?? (stateObj.activeThread && stateObj.activeThread.id != null ? stateObj.activeThread.id : '') ?? '');

    // 回包目标会话的偏好内联合并到既有条目与活跃对象；null 清除路径同样安全。
    const returnedTarget = newThread && typeof newThread === 'object' && newThread.id != null
      ? newThread
      : (savedRelay && typeof savedRelay.target_thread === 'object' && savedRelay.target_thread.id != null
        ? savedRelay.target_thread : null);
    if (returnedTarget && returnedTarget.id != null && String(returnedTarget.id) !== '') {
      const returnedId = String(returnedTarget.id);
      const prefEntry = findThreadById(stateObj, returnedId);
      const prefActive = stateObj.activeThread;
      const prefTargets = [prefEntry, prefActive && String(prefActive.id) === returnedId ? prefActive : null].filter(Boolean);
      ['preferred_engine', 'preferred_model', 'preferred_effort', 'preferred_account_mode', 'preferred_account',
        'permission_mode', 'subagent_override'].forEach((key) => {
          if (returnedTarget[key] != null && String(returnedTarget[key]) !== '') {
            prefTargets.forEach((target) => { target[key] = returnedTarget[key]; });
          }
        });
    }

    if (!savedRelay) {
      // 清除路径：从目标会话条目与活跃会话对象上移除 waiting_relay。
      const clearId = String(explicitTargetId || activeId || '');
      const entry = clearId ? findThreadById(stateObj, clearId) : null;
      if (entry && entry.waiting_relay != null) entry.waiting_relay = null;
      const at = stateObj.activeThread;
      if (at && clearId && String(at.id) === clearId && at.waiting_relay != null) at.waiting_relay = null;
      return { targetId: clearId, summary: null, thread: entry || at || null };
    }

    const summary = buildWaitingRelaySummary(savedRelay, stateObj.threads);
    const targetId = String(explicitTargetId
      || savedRelay.target_thread_id
      || (savedRelay.target_thread && savedRelay.target_thread.id != null ? savedRelay.target_thread.id : '')
      || (newThread && newThread.id != null ? newThread.id : '')
      || activeId
      || '');
    if (!summary || !targetId) return { targetId, summary, thread: null };

    // threads 数组：存在则更新 waiting_relay，不存在则按最小条目插入头部。
    let entry = findThreadById(stateObj, targetId);
    if (entry) {
      entry.waiting_relay = Object.assign({}, summary);
    } else {
      entry = { id: savedRelay.target_thread_id ?? targetId, waiting_relay: Object.assign({}, summary) };
      stateObj.threads.unshift(entry);
    }
    // 活跃会话对象同步：activeThread 命中目标 → 直接更新；activeThreadId 命中但对象缺位 → 指向条目。
    const at = stateObj.activeThread;
    if (at && String(at.id) === targetId) {
      at.waiting_relay = Object.assign({}, summary);
    }
    if (activeId === targetId && (!at || String(at.id) !== targetId)) {
      stateObj.activeThread = entry;
    }
    const thread = (stateObj.activeThread && String(stateObj.activeThread.id) === targetId)
      ? stateObj.activeThread
      : entry;
    return { targetId, summary, thread };
  }

  // ===== 对外辅助 3：push_when_done 同步写入内存态 =====
  // 把开关结果同步到 stateObj.threads 对应条目与当前活跃会话对象，返回是否写入。
  function applyReminderToState(stateObj, threadId, pushWhenDone) {
    if (!stateObj || typeof stateObj !== 'object') return false;
    const tid = String(threadId == null ? '' : threadId).trim();
    if (!tid) return false;
    const flag = pushWhenDone === true;
    const entry = findThreadById(stateObj, tid);
    if (entry) entry.push_when_done = flag;
    const at = stateObj.activeThread;
    if (at && String(at.id) === tid) at.push_when_done = flag;
    return Boolean(entry || (at && String(at.id) === tid));
  }

  // ===== 1. 侧栏徽标：等待接力进度 / 受阻告警 / 跑完推我铃铛（全部转义防 XSS） =====
  function renderSidebarBadge(thread) {
    const info = normalizeWaitingRelay(thread);
    let html = '';
    if (info && info.ids.length) {
      if (info.status === 'blocked') {
        html += '<span class="wr-badge is-blocked" title="接力受阻：上游出现失败或异常，等待处理"><span class="wr-badge-text">接力受阻</span></span>';
      } else {
        const total = info.ids.length;
        const done = info.ids.filter((id) => info.completed.has(String(id))).length;
        const label = total === 1
          ? '等 ' + escapeHtml(upstreamTitle(info, info.ids[0], 0))
          : '等 ' + total + ' 路完成（' + done + '/' + total + '）';
        html += '<span class="wr-badge" title="零耗等待上游结束后自动接力（等待期间不消耗额度）"><span class="wr-badge-text">' + label + '</span></span>';
      }
    }
    const pushWhenDone = Boolean(thread && typeof thread === 'object'
      && (thread.push_when_done === true
        || (thread.reminder && typeof thread.reminder === 'object' && thread.reminder.push_when_done === true)));
    if (pushWhenDone) {
      html += '<span class="wr-bell-wrap" title="已开启「跑完推我」">' + BELL_SVG + '</span>';
    }
    return html;
  }

  // 上游完成状态解析：实时运行态优先于可能陈旧的接力完成/失败登记。
  function upstreamStatusLabel(info, id, hooks) {
    const key = String(id);
    const hk = hooks && typeof hooks === 'object' ? hooks : {};
    let thread = null;
    try {
      if (typeof hk.lookupThread === 'function') thread = hk.lookupThread(key) || null;
    } catch (_) { /* 查询失败按未知状态处理 */ }
    if (!thread && typeof hk.getThreads === 'function') {
      try {
        thread = (hk.getThreads() || []).find((item) => item && String(item.id) === key) || null;
      } catch (_) { thread = null; }
    }
    if (thread && (thread.running === true || String(thread.last_status || '') === 'running')) {
      return { label: '运行中', cls: 'is-run' };
    }
    if (info.failed.has(key)) return { label: '失败', cls: 'is-fail' };
    if (info.completed.has(key)) return { label: '已完成', cls: 'is-done' };
    if (thread && String(thread.last_status || '') === 'done') return { label: '已完成', cls: 'is-done' };
    return { label: '等待中', cls: 'is-wait' };
  }

  // 从线程读取统一模型偏好；新旧字段命名均可识别，绝不读取全局 state。
  function readThreadModelChoice(thread) {
    const source = thread && typeof thread === 'object' ? thread : {};
    return {
      engine: String(source.preferred_engine ?? source.engine ?? ''),
      model: String(source.preferred_model ?? source.model ?? ''),
      reasoning_effort: String(source.preferred_effort ?? source.reasoning_effort ?? ''),
      preferred_account_mode: String(source.preferred_account_mode ?? ''),
      preferred_account: String(source.preferred_account ?? ''),
    };
  }

  // 等待横条模型文案：宿主格式 hook 优先，缺失时以主题无关的简洁文本兜底。
  function formatModelSummary(thread, hk) {
    const choice = readThreadModelChoice(thread);
    if (!choice.engine && !choice.model && !choice.reasoning_effort) return null;
    if (typeof hk.formatModelChoice === 'function') {
      try {
        const formatted = hk.formatModelChoice(choice) || {};
        const full = String([formatted.summary || formatted.compact, formatted.accountBadge]
          .filter(Boolean).join(' · ')).trim();
        const compact = String(formatted.compact || formatted.summary || '').trim();
        if (full || compact) return {
          full: full || compact,
          compact: compact || full,
        };
      } catch (_) { /* 格式 hook 异常时使用内置兜底 */ }
    }
    const engine = choice.engine || '默认';
    const model = choice.model || '默认模型';
    const effort = choice.reasoning_effort ? ' · ' + choice.reasoning_effort : '';
    const account = choice.preferred_account_mode === 'fixed' && choice.preferred_account
      ? ' · 账号 ' + choice.preferred_account : '';
    return { full: engine + ' · ' + model + effort + account, compact: engine + ' · ' + model };
  }

  // ===== 2. 等待横条：停靠宿主（#waitRelayTray）常驻渲染，支持折叠/展开与三类操作 =====
  function renderWaitingBanner(containerEl, thread, options) {
    // 兼容旧的第三参数 hooks，也支持契约中的 { hooks } 包装。
    // 包装调用时合并两层选项，内层 hooks 明确优先，避免顶层刷新/同步回调被静默丢弃。
    const opts = options && typeof options === 'object' ? options : {};
    const hk = opts.hooks && typeof opts.hooks === 'object'
      ? Object.assign({}, opts, opts.hooks) : opts;
    if (!containerEl || typeof containerEl.appendChild !== 'function') return false;
    // 停靠宿主识别：横条固定停靠在输入框正上方；普通容器保持旧的「顶部插入」兼容行为。
    const isDock = containerEl.id === DOCK_HOST_ID
      || (containerEl.classList && typeof containerEl.classList.contains === 'function'
        && containerEl.classList.contains(DOCK_HOST_CLASS));
    const info = normalizeWaitingRelay(thread);
    const existing = typeof containerEl.querySelector === 'function'
      ? containerEl.querySelector('.wr-wait-banner') : null;

    // 无等待接力：停靠宿主清空内容并隐藏自身；普通容器仅移除历史横条。
    if (!info || !info.ids.length) {
      if (existing && typeof existing.remove === 'function') existing.remove();
      if (isDock) {
        if (typeof containerEl.replaceChildren === 'function') containerEl.replaceChildren();
        containerEl.hidden = true;
      }
      return false;
    }
    ensureStyles();

    const threadId = String((thread && (thread.id ?? thread.thread_id)) || '');
    const permissionMode = normalizePermissionMode(thread && thread.permission_mode);
    const relayId = info.relayId;
    let banner = existing;
    if (!banner) {
      banner = makeElement('section', 'wr-wait-banner');
      banner.setAttribute('role', 'region');
      banner.setAttribute('aria-label', '零耗等待接力');
      if (threadId) banner.setAttribute('data-wr-thread-id', threadId);
      // 横条固定插到容器最前面，保证打开会话第一眼可见（紧贴输入框正上方）。
      if (typeof containerEl.insertBefore === 'function' && containerEl.firstChild) {
        containerEl.insertBefore(banner, containerEl.firstChild);
      } else {
        containerEl.appendChild(banner);
      }
    }
    if (isDock) containerEl.hidden = false;

    const statusList = info.ids.map((id) => upstreamStatusLabel(info, id, hk));
    // 上游续聊后即使 completed_ids 尚未回退，实时运行中也不计入完成数。
    const doneCount = statusList.filter((item) => item.cls === 'is-done').length;
    const collapsed = readCollapsed(relayId);
    // 内容签名：数据与折叠态均无变化时跳过重建，避免心跳刷新打断按钮交互。
    // 纳入归一化后的完整模型选择，preferred_* 与 engine/model/reasoning_effort 别名变更都能立即刷新。
    const signature = JSON.stringify([
      // 同时纳入归一化后的执行模式，保存偏好后无需其他字段变化也能即时刷新。
      relayId, info.status, info.ids, info.promptPreview, collapsed, permissionMode,
      Array.from(info.completed), Array.from(info.failed), statusList,
      info.attachments.map((item) => [item && (item.rel_path || ''), item && (item.name || '')]),
      info.attachmentCount,
      readThreadModelChoice(thread),
    ]);
    if (banner.__wrSignature === signature) return true;
    banner.__wrSignature = signature;
    banner.replaceChildren();
    banner.classList.toggle('is-collapsed', collapsed);
    banner.classList.toggle('is-blocked', info.status === 'blocked');

    // —— 头部胶囊行：状态脉冲点 + 标题 + 进度 + 折叠/展开按钮 ——
    const head = makeElement('div', 'wr-wait-head');
    const pill = makeElement('span', 'wr-wait-pill');
    const dot = makeElement('span', 'wr-wait-dot');
    dot.setAttribute('aria-hidden', 'true');
    pill.appendChild(dot);
    pill.appendChild(makeElement('span', '', info.status === 'blocked' ? '接力受阻' : '零耗等待'));
    head.appendChild(pill);

    const titleEl = makeElement('span', 'wr-wait-title');
    // 展开态完整说明；折叠态单行紧凑文案（进度 + 首上游标题）。
    const titleFull = info.status === 'blocked'
      ? '接力已受阻：可立即触发强行继续，或取消等待'
      : '正在零耗等待以下会话结束（等待期间不消耗额度）';
    const firstTitle = upstreamTitle(info, info.ids[0], 0);
    const titleMini = info.status === 'blocked'
      ? '上游异常，等待处理'
      : (info.ids.length === 1
        ? '等待「' + firstTitle + '」结束后自动接力'
        : '等待 ' + doneCount + '/' + info.ids.length + ' 路完成 · ' + firstTitle);
    titleEl.textContent = collapsed ? titleMini : titleFull;
    titleEl.setAttribute('data-wr-title-full', titleFull);
    titleEl.setAttribute('data-wr-title-mini', titleMini);
    head.appendChild(titleEl);

    const countEl = makeElement('span', 'wr-wait-count', '已完成 ' + doneCount + ' / ' + info.ids.length);
    head.appendChild(countEl);
    // 有附件时在头部显示紧凑数量胶囊，折叠态同样可见。
    if (info.attachmentCount > 0) {
      const attPill = makeElement('span', 'wr-wait-att', '附件 ' + info.attachmentCount);
      attPill.setAttribute('title', info.attachments.map((item) => item && item.name).filter(Boolean).join('、'));
      head.appendChild(attPill);
    }
    const modelText = formatModelSummary(thread, hk);
    if (modelText) {
      const modelPill = makeElement('span', 'wr-wait-model');
      const full = makeElement('span', 'wr-wait-model-full', modelText.full);
      const compact = makeElement('span', 'wr-wait-model-compact', modelText.compact);
      modelPill.title = modelText.full;
      modelPill.appendChild(full);
      modelPill.appendChild(compact);
      head.appendChild(modelPill);
    }
    if (permissionMode) {
      const modePill = makeElement('span', 'wr-wait-mode' + (modelText ? '' : ' is-only'),
        permissionModeLabel(permissionMode));
      modePill.setAttribute('data-wr-permission-mode', permissionMode);
      modePill.setAttribute('aria-label', '执行模式：' + permissionModeLabel(permissionMode));
      head.appendChild(modePill);
    }
    const toggleBtn = makeElement('button', 'wr-wait-toggle', collapsed ? '展开' : '折叠');
    toggleBtn.type = 'button';
    toggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    toggleBtn.setAttribute('aria-label', collapsed ? '展开等待接力详情' : '折叠等待接力详情');
    head.appendChild(toggleBtn);
    banner.appendChild(head);

    // —— 展开态正文：上游清单 / 指令预览 / 三按钮 / 错误反馈 ——
    const bodyEl = makeElement('div', 'wr-wait-body');

    const list = makeElement('div', 'wr-wait-list');
    info.ids.forEach((id, index) => {
      const item = makeElement('div', 'wr-wait-item');
      item.appendChild(makeElement('span', 'wr-wait-name', upstreamTitle(info, id, index)));
      const status = statusList[index];
      item.appendChild(makeElement('span', 'wr-pill ' + status.cls, status.label));
      list.appendChild(item);
    });
    bodyEl.appendChild(list);

    if (info.promptPreview) {
      const promptRow = makeElement('div', 'wr-wait-prompt');
      promptRow.appendChild(makeElement('span', 'wr-wait-prompt-label', '待发指令：'));
      promptRow.appendChild(makeElement('span', '', info.promptPreview));
      bodyEl.appendChild(promptRow);
    }

    const feedback = makeElement('div', 'wr-wait-feedback');
    feedback.hidden = true;
    feedback.setAttribute('role', 'alert');

    function bannerButton(action, label) {
      const btn = makeElement('button', 'wr-btn');
      btn.type = 'button';
      btn.setAttribute('data-wr-action', action);
      btn.textContent = label;
      return btn;
    }
    const btnEdit = bannerButton('edit', '编辑');
    const btnTrigger = bannerButton('trigger', '立即开始');
    const btnCancel = bannerButton('cancel', '取消');
    // 缺少接力标识时禁用需要 rid 的动作，避免打出非法请求。
    const needsRelayId = Boolean(relayId);
    btnTrigger.disabled = !needsRelayId;
    btnCancel.disabled = !needsRelayId;

    const actions = makeElement('div', 'wr-wait-actions');
    actions.appendChild(btnEdit);
    actions.appendChild(btnTrigger);
    actions.appendChild(btnCancel);
    bodyEl.appendChild(actions);
    bodyEl.appendChild(feedback);
    banner.appendChild(bodyEl);

    function setBusy(on, kind) {
      btnEdit.disabled = Boolean(on);
      btnTrigger.disabled = Boolean(on) || !needsRelayId;
      btnCancel.disabled = Boolean(on) || !needsRelayId;
      if (kind === 'trigger') btnTrigger.textContent = on ? '触发中…' : '立即开始';
      if (kind === 'cancel') btnCancel.textContent = on ? '取消中…' : '取消';
    }
    function showBannerError(text) {
      feedback.textContent = String(text || '');
      feedback.hidden = !text;
    }
    // 变更回调契约：先 onRelayMutated(nextRelayOrNull, targetThreadId)，再 onRefresh()。
    function notifyMutated(nextRelay, kind) {
      if (typeof hk.onRelayMutated === 'function') {
        try { hk.onRelayMutated(nextRelay || null, threadId); } catch (_) { /* 回调异常不阻断刷新 */ }
      }
      if (typeof hk.onRefresh === 'function') {
        try { hk.onRefresh(kind || 'relay_mutated', threadId); } catch (_) { /* 刷新失败由宿主兜底 */ }
      }
    }

    // 折叠/展开：类名切换 + 标题/按钮文案互换，配合 wr-fade-in 纯 GPU 过渡。
    toggleBtn.addEventListener('click', () => {
      const next = !banner.classList.contains('is-collapsed');
      banner.classList.toggle('is-collapsed', next);
      toggleBtn.textContent = next ? '展开' : '折叠';
      toggleBtn.setAttribute('aria-expanded', next ? 'false' : 'true');
      titleEl.textContent = next ? titleEl.getAttribute('data-wr-title-mini') || titleMini
        : titleEl.getAttribute('data-wr-title-full') || titleFull;
      writeCollapsed(relayId, next);
    });

    btnEdit.addEventListener('click', () => {
      if (btnEdit.disabled) return;
      // 编辑优先交给宿主回调；未提供时打开编辑弹窗兜底。
      const relayPayload = {
        id: relayId,
        target_thread_id: threadId,
        watch_thread_ids: info.ids.slice(),
        prompt: info.promptPreview,
        trigger_on: info.triggerOn,
        auto_accept_recommended: info.autoAccept,
      };
      if (info.handoffMode) relayPayload.handoff_mode = info.handoffMode;
      if (typeof hk.onEditRelay === 'function') {
        try { hk.onEditRelay(relayPayload, thread); } catch (_) { /* 回调异常不影响横条 */ }
        return;
      }
      let threads = [];
      try { if (typeof hk.getThreads === 'function') threads = hk.getThreads() || []; } catch (_) { threads = []; }
      openRelayModal({
        mode: 'edit',
        relay: relayPayload,
        targetThread: thread,
        threads,
        hooks: hk,
        onSaved: (savedRelay, newThread) => {
          const payload = savedRelay && typeof savedRelay === 'object' && !savedRelay.target_thread && newThread
            ? Object.assign({}, savedRelay, { target_thread: newThread }) : savedRelay;
          notifyMutated(payload, 'relay_edited');
        },
      });
    });

    btnTrigger.addEventListener('click', async () => {
      if (btnTrigger.disabled || !relayId) return;
      setBusy(true, 'trigger');
      showBannerError('');
      try {
        await apiCall('/api/threads/' + encodeURIComponent(threadId)
          + '/relays/' + encodeURIComponent(relayId) + '/trigger-now', { method: 'POST' });
        toast('已跳过等待，立即触发接力', 'ok', hk);
        // 触发成功后横条使命完成：回调 + 移除，交给刷新后的会话状态接管。
        notifyMutated(null, 'trigger_now');
        if (typeof banner.remove === 'function') banner.remove();
      } catch (error) {
        setBusy(false, 'trigger');
        const reason = error && error.message ? String(error.message) : '';
        showBannerError('触发失败' + (reason ? '：' + reason : '') + '，请稍后重试');
      }
    });

    btnCancel.addEventListener('click', async () => {
      if (btnCancel.disabled || !relayId) return;
      setBusy(true, 'cancel');
      showBannerError('');
      try {
        await apiCall('/api/threads/' + encodeURIComponent(threadId)
          + '/relays/' + encodeURIComponent(relayId), { method: 'DELETE' });
        toast('已取消等待接力', 'ok', hk);
        notifyMutated(null, 'relay_cancelled');
        if (typeof banner.remove === 'function') banner.remove();
      } catch (error) {
        setBusy(false, 'cancel');
        const reason = error && error.message ? String(error.message) : '';
        showBannerError('取消失败' + (reason ? '：' + reason : '') + '，请稍后重试');
      }
    });

    return true;
  }

  function closeModalById(id) {
    if (typeof document.getElementById !== 'function') return;
    const el = document.getElementById(id);
    if (el && typeof el.__wrClose === 'function') el.__wrClose();
    else if (el && typeof el.remove === 'function') el.remove();
  }

  // 分段按钮组：受控渲染，选中态与说明文案同步更新。
  function buildSeg(container, hintEl, options, dataAttr, initial, onChange, showError) {
    let current = String(initial);
    function paint() {
      container.replaceChildren();
      container.setAttribute('role', 'group');
      options.forEach((opt) => {
        const btn = makeElement('button', 'wr-seg-btn');
        btn.type = 'button';
        btn.setAttribute('data-' + dataAttr, opt.value);
        btn.setAttribute('aria-pressed', opt.value === current ? 'true' : 'false');
        btn.textContent = opt.label;
        if (opt.value === current) btn.classList.add('is-selected');
        btn.addEventListener('click', () => {
          if (current === opt.value) return;
          current = opt.value;
          paint();
          if (hintEl) hintEl.textContent = opt.hint || '';
          if (typeof onChange === 'function') onChange(current);
          if (typeof showError === 'function') showError('');
        });
        container.appendChild(btn);
      });
      const chosen = options.find((opt) => opt.value === current);
      if (hintEl) hintEl.textContent = chosen ? (chosen.hint || '') : '';
    }
    paint();
    return {
      get: () => current,
      // 异步继承只更新受控选中态，不触发用户切换回调。
      set(next) {
        current = String(next);
        paint();
      },
    };
  }

  // 弹窗内隔离的模型草稿：所有查询/选择只改闭包变量，不触碰全局模型或活动账号。
  function buildExecutionModelPicker(host, opts) {
    const hooks = opts.hooks || {};
    const catalog = opts.catalog && typeof opts.catalog === 'object' ? opts.catalog : {};
    const engines = Array.isArray(catalog.engines) ? catalog.engines.slice() : [];
    const current = opts.choice || {};
    const draft = {
      engine: String(current.engine || ''),
      model: String(current.model || ''),
      reasoning_effort: String(current.reasoning_effort || ''),
      preferred_account_mode: current.preferred_account_mode === 'fixed' ? 'fixed' : 'auto',
      preferred_account: current.preferred_account_mode === 'fixed' ? String(current.preferred_account || '') : '',
    };
    // 是否有模型上下文独立于“面板是否展开”，避免旧的无 hook 调用仅因展开面板而多交空字段。
    const hasModelContext = opts.active === true || engines.length > 0
      || typeof hooks.getModelCatalog === 'function' || typeof hooks.getEngineModels === 'function';
    let active = hasModelContext;
    let modified = false;
    let expanded = false;
    let engineData = { groups: [], efforts: [], accounts: [] };
    let selectedGroup = null;
    let loadSeq = 0;
    let loaded = false;

    host.appendChild(makeElement('span', 'wr-field-label', '执行模型'));
    const trigger = makeElement('button', 'wr-model-trigger');
    trigger.type = 'button';
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', 'wr-model-panel-' + opts.uid);
    const main = makeElement('span', 'wr-model-trigger-main');
    const state = makeElement('span', 'wr-model-trigger-state');
    const accountBadge = makeElement('span', 'wr-model-account-badge');
    const arrow = makeElement('span', 'wr-model-arrow', '▾');
    arrow.setAttribute('aria-hidden', 'true');
    trigger.appendChild(main);
    trigger.appendChild(accountBadge);
    trigger.appendChild(state);
    trigger.appendChild(arrow);
    host.appendChild(trigger);

    const panel = makeElement('div', 'wr-model-panel');
    panel.id = 'wr-model-panel-' + opts.uid;
    panel.setAttribute('role', 'group');
    panel.setAttribute('aria-label', '执行模型自定义面板');
    const inner = makeElement('div', 'wr-model-inner');
    panel.appendChild(inner);
    host.appendChild(panel);

    function engineMeta(id) {
      return engines.find((item) => String(item.id) === String(id)) || null;
    }
    function accounts() {
      return Array.isArray(engineData.accounts) ? engineData.accounts : [];
    }
    function accountLabel(id) {
      const found = accounts().find((item) => String(item.id) === String(id));
      return found ? String(found.label || found.id) : String(id || '');
    }
    function currentAccount() {
      const active = engineData.active_account;
      return accounts().find((item) => item.active === true)
        || accounts().find((item) => String(item.id) === String(active))
        || (active && typeof active === 'object' ? active : null);
    }
    function showAccountControls() {
      return accounts().length >= 2 || accounts().some((item) => item.gateway_bound === true);
    }
    function allGroups() {
      return (Array.isArray(engineData.groups) ? engineData.groups : []).map((group) => ({
        ...group, single: Boolean(group.singleModelId), levels: Array.isArray(group.levels) ? group.levels : [],
      }));
    }
    function modelInCatalog(model) {
      return allGroups().some((group) => group.single
        ? String(group.singleModelId) === String(model)
        : group.levels.some((level) => String(level.id) === String(model)));
    }
    function defaultModel() {
      const preferred = String(engineData.default_model || '');
      if (preferred && modelInCatalog(preferred)) return preferred;
      const groups = allGroups();
      const first = groups[0];
      return first ? (first.single ? first.singleModelId : (first.levels[0] && first.levels[0].id)) : preferred;
    }
    function defaultEffort(model) {
      const groups = allGroups();
      const group = groups.find((item) => !item.single && item.levels.some((level) => String(level.id) === String(model)));
      if (group) return '';
      const meta = engineMeta(draft.engine);
      const levels = Array.isArray(engineData.efforts) && engineData.efforts.length
        ? engineData.efforts : (meta && Array.isArray(meta.efforts) ? meta.efforts : []);
      const explicit = String(engineData.default_effort || '');
      const same = levels.find((level) => String(level.value) === explicit);
      return String((same || levels[0] || {}).value || '');
    }
    function effortLevels() {
      const group = allGroups().find((item) => !item.single
        && item.levels.some((level) => String(level.id) === String(draft.model)));
      if (group) return [];
      const meta = engineMeta(draft.engine);
      if (!meta || meta.supports_effort !== true) return [];
      return Array.isArray(engineData.efforts) && engineData.efforts.length
        ? engineData.efforts : (Array.isArray(meta.efforts) ? meta.efforts : []);
    }
    function normalizeDraft() {
      if (!draft.preferred_account) draft.preferred_account_mode = 'auto';
      if (draft.preferred_account_mode !== 'fixed') {
        draft.preferred_account_mode = 'auto';
        draft.preferred_account = '';
      }
      const levels = effortLevels();
      if (loaded && !levels.length) draft.reasoning_effort = '';
      else if (levels.length && !levels.some((level) => String(level.value ?? level.effort ?? '') === draft.reasoning_effort)) {
        draft.reasoning_effort = defaultEffort(draft.model);
      }
    }
    function pickerError(text) {
      if (typeof opts.onError === 'function') {
        try { opts.onError(String(text || '')); } catch (_) { /* 错误展示失败不影响草稿 */ }
      }
    }
    function markChanged() {
      modified = true;
      active = true;
      pickerError('');
      paintTrigger();
    }
    function paintTrigger() {
      let formatted = null;
      if (typeof hooks.formatModelChoice === 'function') {
        try { formatted = hooks.formatModelChoice({ ...draft }); } catch (_) { /* 使用内置摘要 */ }
      }
      const meta = engineMeta(draft.engine);
      const summary = formatted && (formatted.summary || formatted.compact)
        ? String(formatted.summary || formatted.compact)
        : [draft.engine || meta && meta.label || '默认引擎', draft.model || '默认模型', draft.reasoning_effort]
          .filter(Boolean).join(' · ');
      main.textContent = summary;
      main.title = summary;
      state.textContent = modified ? '已自定义' : '默认继承';
      const locked = draft.preferred_account_mode === 'fixed' && draft.preferred_account;
      accountBadge.hidden = !locked;
      accountBadge.textContent = locked
        ? String((formatted && formatted.accountBadge) || ('账号 ' + accountLabel(draft.preferred_account))) : '';
      trigger.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      panel.classList.toggle('is-open', expanded);
      panel.setAttribute('aria-hidden', expanded ? 'false' : 'true');
    }
    function pill(label, attr, value, isSelected, extraClass, onClick) {
      const btn = makeElement('button', 'wr-model-pill' + (extraClass ? ' ' + extraClass : ''), label);
      btn.type = 'button';
      btn.setAttribute(attr, String(value == null ? '' : value));
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      btn.classList.toggle('is-selected', Boolean(isSelected));
      btn.addEventListener('click', onClick);
      return btn;
    }
    function paintPanel() {
      // 重建前记住模型列表、弹窗正文的阅读位置，以及面板内按钮的稳定身份。
      const prevList = inner.querySelector('.wr-model-list');
      const prevListScrollTop = prevList ? prevList.scrollTop : null;
      const modalBody = typeof host.closest === 'function' ? host.closest('.wr-modal-body') : null;
      const prevModalScrollTop = modalBody ? modalBody.scrollTop : null;
      const activeElement = document.activeElement;
      const focusAttrs = activeElement && inner.contains(activeElement)
        ? ['data-wr-engine', 'data-wr-effort', 'data-wr-account', 'data-wr-account-action',
          'data-wr-model', 'data-wr-model-group']
          .filter((name) => activeElement.hasAttribute(name))
          .map((name) => ({ name, value: activeElement.getAttribute(name) }))
        : [];
      const focusSearch = !!(activeElement && inner.contains(activeElement)
        && activeElement.classList.contains('wr-model-search'));
      const restoreScroll = () => {
        const nextList = inner.querySelector('.wr-model-list');
        if (nextList && prevListScrollTop != null) nextList.scrollTop = prevListScrollTop;
        if (modalBody && prevModalScrollTop != null) modalBody.scrollTop = prevModalScrollTop;
      };
      inner.replaceChildren();
      const ordered = engines.slice().sort((a, b) => Number(b.logged_in === true) - Number(a.logged_in === true));
      // 当前引擎即便未登录也必须保底可见。
      if (draft.engine && !ordered.some((item) => String(item.id) === draft.engine)
        && engineMeta(draft.engine)) ordered.push(engineMeta(draft.engine));
      inner.appendChild(makeElement('span', 'wr-model-sub-label', '引擎'));
      const engineBar = makeElement('div', 'wr-model-engines');
      engineBar.setAttribute('role', 'group');
      ordered.forEach((item) => {
        const id = String(item.id);
        engineBar.appendChild(pill(String(item.label || id), 'data-wr-engine', id, id === draft.engine,
          item.logged_in === true ? '' : 'is-unlogged', () => {
            if (id === draft.engine) return;
            // 切引擎先复位账号锁，再以新目录校验/重置模型与深度。
            draft.engine = id;
            draft.model = '';
            draft.reasoning_effort = '';
            opts.modelKeyword = '';
            draft.preferred_account_mode = 'auto';
            draft.preferred_account = '';
            selectedGroup = null;
            markChanged();
            loadEngineModels(true);
          }));
      });
      inner.appendChild(engineBar);

      const groups = allGroups();
      // 按实际模型条目计数：单模型组计 1，AGY 多档位组计 levels 数。
      const modelCount = groups.reduce((count, group) => count + (group.single ? 1 : group.levels.length), 0);
      if (modelCount >= 6) {
        const searchRow = makeElement('div', 'wr-search');
        const input = makeElement('input', 'wr-filter wr-model-search');
        input.type = 'text';
        input.value = opts.modelKeyword || '';
        input.placeholder = '搜索模型…';
        input.setAttribute('aria-label', '搜索执行模型');
        const clear = makeElement('button', 'wr-search-clear wr-model-search-clear', '×');
        clear.type = 'button';
        clear.setAttribute('aria-label', '清空模型搜索');
        const renderList = () => { opts.onKeyword(input.value); paintModelList(input.value); };
        input.addEventListener('input', renderList);
        clear.addEventListener('click', () => {
          input.value = '';
          opts.onKeyword('');
          paintModelList('');
          try { input.focus(); } catch (_) { /* 忽略焦点异常 */ }
        });
        searchRow.appendChild(input);
        searchRow.appendChild(clear);
        inner.appendChild(searchRow);
      }
      const listSlot = makeElement('div');
      listSlot.setAttribute('data-model-list-slot', '1');
      inner.appendChild(listSlot);
      paintModelList(opts.modelKeyword || '');

      const levels = effortLevels();
      if (levels.length) {
        inner.appendChild(makeElement('span', 'wr-model-sub-label', '思考深度'));
        const effortBar = makeElement('div', 'wr-model-efforts');
        effortBar.setAttribute('role', 'group');
        levels.forEach((level) => {
          const value = String(level.value ?? level.effort ?? '');
          const label = String(level.label || value);
          effortBar.appendChild(pill(label, 'data-wr-effort', value, value === draft.reasoning_effort, '', () => {
            if (value === draft.reasoning_effort) return;
            draft.reasoning_effort = value;
            markChanged();
            paintPanel();
          }));
        });
        inner.appendChild(effortBar);
      }

      if (showAccountControls()) {
        const row = makeElement('div', 'wr-model-account-row');
        const isFixed = draft.preferred_account_mode === 'fixed';
        const activeAccount = currentAccount();
        const text = makeElement('span', 'wr-model-account-text',
          isFixed ? '账号：已锁定（' + accountLabel(draft.preferred_account) + '）'
            : '账号：自动（当前 ' + (activeAccount ? accountLabel(activeAccount.id) : '默认账号') + '）');
        row.appendChild(text);
        const accountBar = makeElement('div', 'wr-model-accounts');
        accountBar.hidden = !isFixed;
        accounts().forEach((account) => {
          const id = String(account.id);
          accountBar.appendChild(pill(String(account.label || id), 'data-wr-account', id,
            draft.preferred_account === id, '', () => {
              if (draft.preferred_account_mode === 'fixed' && draft.preferred_account === id) return;
              draft.preferred_account_mode = 'fixed';
              draft.preferred_account = id;
              markChanged();
              loadEngineModels();
            }));
        });
        const action = pill(isFixed ? '恢复自动' : '锁定', 'data-wr-account-action', isFixed ? 'auto' : 'lock',
          false, 'wr-model-account-action', () => {
            const nextFixed = !isFixed;
            draft.preferred_account_mode = nextFixed ? 'fixed' : 'auto';
            draft.preferred_account = nextFixed
              ? String((currentAccount() && currentAccount().id) || (accounts()[0] && accounts()[0].id) || '') : '';
            if (nextFixed && !draft.preferred_account) draft.preferred_account_mode = 'auto';
            markChanged();
            loadEngineModels();
          });
        row.appendChild(action);
        row.appendChild(accountBar);
        inner.appendChild(row);
      }
      if (!engines.length) inner.appendChild(makeElement('div', 'wr-model-empty', '未提供模型目录，将继承默认执行模型。'));
      restoreScroll();
      // 先恢复滚动，再无滚动地聚焦；旧浏览器忽略选项时再次兜底恢复位置。
      let focusTarget = focusSearch ? inner.querySelector('.wr-model-search') : null;
      if (!focusTarget && focusAttrs.length) {
        focusTarget = Array.from(inner.querySelectorAll('button')).find((button) =>
          focusAttrs.every((attr) => button.getAttribute(attr.name) === attr.value)) || null;
      }
      if (focusTarget && typeof focusTarget.focus === 'function') {
        try { focusTarget.focus({ preventScroll: true }); }
        catch (_) { focusTarget.focus(); }
        restoreScroll();
      }
    }
    function paintModelList(keyword) {
      const slot = inner.querySelector('[data-model-list-slot]');
      if (!slot) return;
      slot.replaceChildren();
      const list = makeElement('div', 'wr-model-list');
      list.setAttribute('role', 'group');
      list.setAttribute('aria-label', '执行模型列表');
      const needle = String(keyword || '').trim().toLowerCase();
      const groups = allGroups().filter((group) => !needle
        || String(group.label || '').toLowerCase().includes(needle)
        || String(group.singleModelId || '').toLowerCase().includes(needle)
        || group.levels.some((level) => String(level.label || level.id).toLowerCase().includes(needle)));
      if (!groups.length) list.appendChild(makeElement('div', 'wr-model-empty', '没有匹配的模型'));
      groups.forEach((group) => {
        if (group.single) {
          const id = String(group.singleModelId || '');
          const btn = makeElement('button', 'wr-model-option', '');
          btn.type = 'button';
          btn.setAttribute('data-wr-model', id);
          btn.classList.toggle('is-selected', draft.model === id);
          btn.setAttribute('aria-pressed', draft.model === id ? 'true' : 'false');
          btn.appendChild(makeElement('span', 'wr-model-option-name', String(group.label || id)));
          if (group.rateSuffix) btn.appendChild(makeElement('span', 'wr-model-rate', String(group.rateSuffix)));
          btn.addEventListener('click', () => {
            if (draft.model === id) return;
            draft.model = id;
            selectedGroup = null;
            markChanged();
            normalizeDraft();
            paintPanel();
          });
          list.appendChild(btn);
          return;
        }
        const groupOn = group.levels.some((level) => String(level.id) === draft.model);
        const groupBtn = makeElement('button', 'wr-model-option wr-model-group', '');
        groupBtn.type = 'button';
        groupBtn.setAttribute('data-wr-model-group', String(group.id));
        groupBtn.setAttribute('aria-expanded', selectedGroup === String(group.id) ? 'true' : 'false');
        groupBtn.classList.toggle('is-selected', groupOn);
        groupBtn.appendChild(makeElement('span', 'wr-model-option-name', String(group.label || group.id)));
        if (group.rateSuffix) groupBtn.appendChild(makeElement('span', 'wr-model-rate', String(group.rateSuffix)));
        groupBtn.addEventListener('click', () => {
          const sameGroup = selectedGroup === String(group.id);
          if (!sameGroup) {
            const first = group.levels[0];
            if (first && !groupOn) {
              draft.model = String(first.id);
              draft.reasoning_effort = '';
            }
          }
          selectedGroup = sameGroup ? null : String(group.id);
          markChanged();
          paintPanel();
        });
        list.appendChild(groupBtn);
        if (selectedGroup === String(group.id)) {
          const levels = makeElement('div', 'wr-model-levels');
          levels.setAttribute('role', 'group');
          levels.setAttribute('aria-label', String(group.label || group.id) + ' 档位');
          const visibleLevels = group.levels.filter((level) => !needle
            || String(group.label || group.id).toLowerCase().includes(needle)
            || String(level.label || level.id).toLowerCase().includes(needle));
          visibleLevels.forEach((level) => {
            const id = String(level.id);
            const btn = pill(String(level.label || id), 'data-wr-model', id, draft.model === id, '', () => {
              draft.model = id;
              draft.reasoning_effort = '';
              markChanged();
              paintPanel();
            });
            btn.setAttribute('data-wr-level', String(level.effort || ''));
            levels.appendChild(btn);
          });
          list.appendChild(levels);
        }
      });
      slot.appendChild(list);
    }
    async function loadEngineModels(resetDefaults) {
      const seq = ++loadSeq;
      if (!resetDefaults) normalizeDraft();
      paintTrigger();
      if (typeof hooks.getEngineModels !== 'function') {
        // 仅提供 catalog 的宿主也能展示默认模型，保持无 hook 旧调用兼容。
        const meta = engineMeta(draft.engine);
        engineData = {
          groups: meta && meta.default_model
            ? [{ id: 'default', label: String(meta.default_model), singleModelId: String(meta.default_model) }] : [],
          efforts: meta && Array.isArray(meta.efforts) ? meta.efforts : [],
          default_model: meta && meta.default_model || '', default_effort: '',
          accounts: meta && Array.isArray(meta.accounts) ? meta.accounts : [], active_account: meta && meta.active_account,
        };
        if (!draft.model && engineData.default_model) draft.model = engineData.default_model;
        normalizeDraft();
        const activeGroup = allGroups().find((group) => !group.single
          && group.levels.some((level) => String(level.id) === draft.model));
        selectedGroup = activeGroup ? String(activeGroup.id) : null;
        loaded = true;
        paintPanel();
        paintTrigger();
        return;
      }
      paintPanel();
      try {
        const result = await hooks.getEngineModels({
          engine: draft.engine, account_mode: draft.preferred_account_mode, account: draft.preferred_account,
        });
        if (seq !== loadSeq) return; // 丢弃过期请求，防止快速切换时旧目录覆盖新引擎。
        engineData = result && typeof result === 'object' ? result : { groups: [], efforts: [], accounts: [] };
        if (resetDefaults || !modelInCatalog(draft.model)) draft.model = defaultModel();
        if (resetDefaults) draft.reasoning_effort = defaultEffort(draft.model);
        normalizeDraft();
        const activeGroup = allGroups().find((group) => !group.single
          && group.levels.some((level) => String(level.id) === draft.model));
        selectedGroup = activeGroup ? String(activeGroup.id) : null;
        loaded = true;
        paintPanel();
        paintTrigger();
      } catch (error) {
        if (seq !== loadSeq) return;
        engineData = { groups: [], efforts: [], accounts: [] };
        loaded = true;
        paintPanel();
        paintTrigger();
        pickerError('模型目录读取失败：' + String(error && error.message || error));
      }
    }
    trigger.addEventListener('click', () => {
      expanded = !expanded;
      active = true;
      paintTrigger();
      if (expanded && !loaded) loadEngineModels();
    });
    opts.onKeyword = (value) => { opts.modelKeyword = String(value || ''); };
    if (active && typeof hooks.getEngineModels === 'function') loadEngineModels();
    else { normalizeDraft(); paintTrigger(); paintPanel(); }

    return {
      isActive: () => hasModelContext,
      isModified: () => modified,
      ready: () => loaded,
      payload: () => {
        const choice = { ...draft };
        Object.keys(choice).forEach((key) => { choice[key] = String(choice[key] || ''); });
        return choice;
      },
    };
  }

  // ===== 3. 接力配置弹窗：单路快捷接力 / 多路 Fan-in / 编辑 / 空白新对话，≤768px 切底部抽屉 =====
  function openRelayModal(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const hooks = o.hooks && typeof o.hooks === 'object' ? o.hooks : {};
    ensureStyles();
    // 弹层是单例：重新打开先移除旧的，避免叠加。
    closeModalById(RELAY_MODAL_ID);

    const mode = o.mode === 'from_upstream' || o.mode === 'edit' ? o.mode : 'for_target';
    const upstreamThread = o.upstreamThread && typeof o.upstreamThread === 'object' ? o.upstreamThread : null;
    const targetThread = o.targetThread && typeof o.targetThread === 'object' ? o.targetThread : null;
    const relay = o.relay && typeof o.relay === 'object' ? o.relay : null;
    const draftConfig = o.draftConfig && typeof o.draftConfig === 'object' ? o.draftConfig : null;

    // 目标会话 id：编辑/常规取 targetThread 或 relay.target_thread_id；快捷模式取上游会话（create_target）。
    let targetId = '';
    if (mode === 'from_upstream') {
      targetId = String((upstreamThread && (upstreamThread.id ?? upstreamThread.thread_id)) || '');
    } else {
      targetId = String((targetThread && (targetThread.id ?? targetThread.thread_id))
        || (relay && relay.target_thread_id) || '');
    }
    // 空白新对话（mode !== 'edit' 且无 targetId）：改走全局 POST /api/relays，由后端新建下游并切入。
    const blankTarget = mode !== 'edit' && !targetId;

    // 执行模式继承：四种模式各取约定来源，缺失时再看活跃会话状态，最后静默补拉详情。
    const permissionSource = mode === 'edit' ? targetThread
      : (blankTarget ? draftConfig
        : (mode === 'from_upstream' ? upstreamThread : targetThread));
    const sourcePermissionMode = normalizePermissionMode(permissionSource && permissionSource.permission_mode);
    const inheritedPermissionMode = sourcePermissionMode || (targetId ? livePermissionMode() : '');
    let permissionMode = inheritedPermissionMode || 'auto';
    let userPickedMode = false;
    function livePermissionMode() {
      let state = null;
      try {
        if (typeof hooks.getState === 'function') state = hooks.getState();
        else if (typeof window !== 'undefined') state = window.state || null;
      } catch (_) { state = null; }
      const activeId = String(state && (state.activeThreadId
        ?? (state.activeThread && state.activeThread.id)) || '');
      if (state && activeId && activeId === targetId) {
        const activeMode = normalizePermissionMode(state.activeThread && state.activeThread.permission_mode);
        if (activeMode) return activeMode;
        // 活跃会话模式可能尚未同步到裁剪后的线程条目，控件状态仍是权威来源。
        const controlMode = normalizePermissionMode(state.permissionMode);
        if (controlMode) return controlMode;
      }
      // 兼容宿主直接暴露按 id 读取完整会话的只读 hook。
      if (typeof hooks.lookupThread === 'function') {
        try {
          const foundThread = hooks.lookupThread(targetId);
          const found = normalizePermissionMode(foundThread && foundThread.permission_mode);
          if (found) return found;
        } catch (_) { /* 查询失败继续走详情补拉 */ }
      }
      return '';
    }

    // 四种模式只从各自约定来源初始化模型草稿，编辑态绝不混入上游模型。
    let catalog = {};
    if (typeof hooks.getModelCatalog === 'function') {
      try { catalog = hooks.getModelCatalog() || {}; } catch (_) { catalog = {}; }
    }
    const catalogChoice = catalog.currentChoice && typeof catalog.currentChoice === 'object' ? catalog.currentChoice : {};
    const modelSource = mode === 'edit' ? targetThread
      : (blankTarget ? (draftConfig || targetThread || catalogChoice)
        : (mode === 'from_upstream' ? upstreamThread : targetThread));
    const modelChoice = { ...catalogChoice };
    if (modelSource && typeof modelSource === 'object') {
      const normalized = readThreadModelChoice(modelSource);
      ['engine', 'model', 'reasoning_effort', 'preferred_account_mode', 'preferred_account'].forEach((key) => {
        const value = modelSource[key] != null && String(modelSource[key]) !== ''
          ? modelSource[key] : normalized[key];
        if (value != null && String(value) !== '') modelChoice[key] = value;
      });
    }
    const modelPickerOpts = {
      hooks, catalog, choice: modelChoice, uid: String(Date.now()) + '-' + Math.random().toString(36).slice(2),
      active: typeof hooks.getModelCatalog === 'function' || typeof hooks.getEngineModels === 'function'
        || ['engine', 'model', 'reasoning_effort', 'preferred_account_mode', 'preferred_account']
          .some((key) => modelChoice[key] != null && String(modelChoice[key]) !== ''),
      modelKeyword: '',
    };

    // 候选前置会话：优先外部传入，其次 hooks.getThreads()；运行中的排前面。
    // 快捷模式（from_upstream）的目标是后端新建的下游会话，当前上游必须保留在候选里。
    // 活跃执行态只在此统一判定，候选胶囊、排序与一键全选共用同一口径。
    function activeExecutionState(item) {
      const status = String((item && item.last_status) || '').trim().toLowerCase();
      if (item && (item.running === true || status === 'running')) return 'running';
      if (item && (item.compacting === true || ['compacting', 'compressing', '压缩中'].includes(status))) return 'compacting';
      const queuedCount = Number(item && item.queued_count) || 0;
      if (item && (item.queued === true || queuedCount > 0 || ['queued', 'queueing', 'pending', '排队', '排队中'].includes(status))) return 'queued';
      return '';
    }
    let candidates = Array.isArray(o.threads) ? o.threads.slice() : [];
    if (!candidates.length && typeof hooks.getThreads === 'function') {
      try { candidates = (hooks.getThreads() || []).slice(); } catch (_) { candidates = []; }
    }
    const excludeId = mode === 'from_upstream' ? '' : String(targetId);
    candidates = candidates
      .filter((item) => item && typeof item === 'object' && item.id != null)
      .filter((item) => !excludeId || String(item.id) !== excludeId);
    const runRank = (item) => activeExecutionState(item) ? 0 : 1;
    const stamp = (item) => Number(item.updated_at || item.updated || 0) || 0;
    candidates.sort((a, b) => runRank(a) - runRank(b) || stamp(b) - stamp(a));

    // 初始选中：编辑沿用规则里的上游清单；快捷模式预选当前上游并锁定（后端强制包含）。
    const selected = new Set();
    const locked = new Set();
    if (mode === 'edit' && relay) cleanIdList(relay.watch_thread_ids).forEach((id) => selected.add(id));
    if (mode === 'from_upstream' && upstreamThread && upstreamThread.id != null) {
      const uid = String(upstreamThread.id);
      selected.add(uid);
      locked.add(uid);
    }

    let triggerOn = relay && relay.trigger_on === 'any_end' ? 'any_end' : 'done';
    // 新建默认只发指令；编辑时保留 none/links，旧摘要档统一映射为 links，缺省或未知值回退 none。
    const savedHandoffMode = mode === 'edit' && relay ? String(relay.handoff_mode) : '';
    let handoffMode = savedHandoffMode === 'none'
      ? 'none'
      : (['links', 'summary', 'diff_only', 'minimal'].includes(savedHandoffMode) ? 'links' : 'none');
    let autoAccept = Boolean(relay && relay.auto_accept_recommended === true);

    const meta = mode === 'from_upstream'
      ? { title: '接力到新会话（Wait-Then-Run）', sub: '上游结束后自动新建下游会话并发送指令；等待期间不消耗额度。', submit: '创建并开始等待' }
      : mode === 'edit'
        ? { title: '编辑等待接力', sub: '仅等待中的接力可编辑，保存后立即生效。', submit: '保存修改' }
        : (blankTarget
          ? { title: '接力到新会话（Wait-Then-Run）', sub: '保存后将自动新建会话并切入，待所选前置结束后自动接力。', submit: '创建并开始等待' }
          : { title: '配置等待接力（多路汇合）', sub: '该会话将零耗等待所选前置会话结束后自动发送你的指令。', submit: '创建接力' });

    const mask = makeElement('div', 'wr-mask wr-modal-mask');
    mask.id = RELAY_MODAL_ID;
    const dialog = makeElement('div', 'wr-modal');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', meta.title);
    mask.appendChild(dialog);

    const head = makeElement('div', 'wr-modal-head');
    const headText = makeElement('div', 'wr-modal-head-text');
    headText.appendChild(makeElement('h2', 'wr-modal-title', meta.title));
    headText.appendChild(makeElement('p', 'wr-modal-sub', meta.sub));
    head.appendChild(headText);
    const closeBtn = makeElement('button', 'wr-modal-close');
    closeBtn.type = 'button';
    closeBtn.setAttribute('data-wr-action', 'close');
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.textContent = '✕';
    head.appendChild(closeBtn);
    dialog.appendChild(head);

    const body = makeElement('div', 'wr-modal-body');
    dialog.appendChild(body);

    const errorBox = makeElement('div', 'wr-modal-error');
    errorBox.hidden = true;
    errorBox.setAttribute('role', 'alert');
    body.appendChild(errorBox);
    function showError(text) {
      errorBox.textContent = String(text || '');
      errorBox.hidden = !text;
    }

    // —— 前置会话清单：双行卡片多选 + 标题/摘要/ID 关键词过滤 + 一键全选运行中 ——
    const fieldUp = makeElement('div', 'wr-field');
    const fieldHead = makeElement('div', 'wr-field-head');
    fieldHead.appendChild(makeElement('span', 'wr-field-label', '前置会话（结束后触发）'));
    const selectRunningBtn = makeElement('button', 'wr-quick-btn');
    selectRunningBtn.type = 'button';
    selectRunningBtn.setAttribute('data-wr-action', 'select-running');
    fieldHead.appendChild(selectRunningBtn);
    fieldUp.appendChild(fieldHead);
    const searchRow = makeElement('div', 'wr-search');
    const filter = makeElement('input', 'wr-filter');
    filter.type = 'text';
    filter.placeholder = '搜索标题、摘要或会话 ID…';
    filter.setAttribute('aria-label', '按标题、摘要或会话 ID 搜索前置会话');
    filter.setAttribute('autocomplete', 'off');
    searchRow.appendChild(filter);
    const searchClear = makeElement('button', 'wr-search-clear', '×');
    searchClear.type = 'button';
    searchClear.setAttribute('aria-label', '清空搜索关键词');
    searchClear.hidden = true;
    searchRow.appendChild(searchClear);
    fieldUp.appendChild(searchRow);
    const cands = makeElement('div', 'wr-cands');
    cands.setAttribute('role', 'group');
    cands.setAttribute('aria-label', '可选前置会话');
    fieldUp.appendChild(cands);
    body.appendChild(fieldUp);

    function threadTitle(item) {
      return String((item && (item.title || item.name)) || shortId(item && item.id));
    }
    // 工作摘要：优先首句需求 first_user_head，其次 work_summary / last_preview。
    function candSummary(item) {
      const keys = ['first_user_head', 'work_summary', 'last_preview'];
      for (let i = 0; i < keys.length; i++) {
        const value = item && item[keys[i]] != null ? String(item[keys[i]]).trim() : '';
        if (value) return value;
      }
      return '';
    }
    // 状态/耗时胶囊：运行、排队与压缩均属活跃执行态，与一键全选完全同口径。
    function chipOf(item) {
      const active = activeExecutionState(item);
      const status = String((item && item.last_status) || '');
      const durationText = () => {
        let ms = Number(item && item.last_duration_ms) || 0;
        if (!ms && item && (item.running === true || status === 'running')) {
          const startedAt = Number(item.last_started_at) || 0;
          if (startedAt > 0) ms = Math.max(0, (Date.now() / 1000 - startedAt) * 1000);
        }
        return ms > 0 ? fmtZhDurationCN(ms) : '';
      };
      if (active === 'running') {
        const dur = durationText();
        return { label: '运行中' + (dur ? ' · ' + dur : ''), cls: 'is-run' };
      }
      if (active === 'compacting') return { label: '压缩中', cls: 'is-run' };
      if (active === 'queued') return { label: '排队中', cls: 'is-run' };
      if (item && item.awaiting_input === true) return { label: '等待输入', cls: 'is-wait' };
      if (status === 'done') {
        const dur = durationText();
        return { label: '已完成' + (dur ? ' · ' + dur : ''), cls: 'is-done' };
      }
      if (['failed', 'error'].includes(status)) return { label: '已失败', cls: 'is-fail' };
      return { label: '空闲', cls: 'is-wait' };
    }
    // 搜索匹配：标题 + 首句摘要 + 工作摘要 + 最近预览 + 会话 ID，忽略大小写。
    function matchKeyword(item, keyword) {
      if (!keyword) return true;
      const hay = [
        threadTitle(item),
        item && item.first_user_head,
        item && item.work_summary,
        item && item.last_preview,
        item && item.id,
      ].map((part) => String(part == null ? '' : part).toLowerCase()).join('\n');
      return hay.includes(keyword);
    }
    // 始终从完整候选集计算，搜索仅影响展示，不影响一键全选范围。
    function runningSelectableIds() {
      return candidates.filter((item) => {
        const id = String(item.id);
        return id !== targetId && !locked.has(id) && chipOf(item).cls === 'is-run';
      }).map((item) => String(item.id));
    }
    function refreshSelectRunningButton() {
      const ids = runningSelectableIds();
      const allSelected = ids.length > 0 && ids.every((id) => selected.has(id));
      selectRunningBtn.disabled = ids.length === 0;
      selectRunningBtn.classList.toggle('is-selected', allSelected);
      selectRunningBtn.setAttribute('aria-pressed', allSelected ? 'true' : 'false');
      selectRunningBtn.textContent = ids.length === 0 ? '暂无运行中'
        : (allSelected ? '已全选运行中 (' + ids.length + ')' : '全选运行中 (' + ids.length + ')');
    }
    function renderCandidates() {
      refreshSelectRunningButton();
      const keyword = String(filter.value || '').trim().toLowerCase();
      searchClear.hidden = !String(filter.value || '');
      cands.replaceChildren();
      const list = candidates.filter((item) => matchKeyword(item, keyword));
      if (!list.length) {
        cands.appendChild(makeElement('div', 'wr-cands-empty',
          keyword ? '没有匹配的前置会话，试试其他关键词或清空搜索' : '暂无可选的前置会话'));
        return;
      }
      list.forEach((item) => {
        const id = String(item.id);
        const cand = makeElement('button', 'wr-cand');
        cand.type = 'button';
        cand.setAttribute('data-wr-cand', id);
        const isLocked = locked.has(id);
        const isOn = selected.has(id);
        if (isLocked) {
          cand.disabled = true;
          cand.classList.add('is-locked');
          cand.title = '当前会话本身必选，不可取消';
        }
        cand.setAttribute('aria-pressed', isOn ? 'true' : 'false');
        if (isOn) cand.classList.add('is-selected');

        // 第一行：选中图标 + 标题（单行省略）+ 状态/耗时胶囊。
        const check = makeElement('span', 'wr-cand-check');
        check.setAttribute('aria-hidden', 'true');
        check.appendChild(makeElement('span', '', '✓'));
        cand.appendChild(check);
        const main = makeElement('span', 'wr-cand-main');
        const row1 = makeElement('span', 'wr-cand-row1');
        row1.appendChild(makeElement('span', 'wr-cand-name',
          threadTitle(item) + (isLocked ? '（本会话）' : '')));
        const chip = chipOf(item);
        row1.appendChild(makeElement('span', 'wr-cand-status ' + chip.cls, chip.label));
        main.appendChild(row1);
        // 第二行：工作摘要（首句需求优先），为空时显示淡色占位。
        const summaryText = candSummary(item);
        const row2 = makeElement('span', 'wr-cand-row2 wr-pick-summary' + (summaryText ? '' : ' is-empty'),
          summaryText || '暂无首句需求');
        main.appendChild(row2);
        cand.appendChild(main);

        cand.addEventListener('click', () => {
          if (cand.disabled) return;
          const now = !selected.has(id);
          if (now) selected.add(id); else selected.delete(id);
          cand.classList.toggle('is-selected', now);
          cand.setAttribute('aria-pressed', now ? 'true' : 'false');
          showError('');
          refreshSelectRunningButton();
        });
        cands.appendChild(cand);
      });
    }
    selectRunningBtn.addEventListener('click', () => {
      if (selectRunningBtn.disabled) return;
      const ids = runningSelectableIds();
      if (!ids.length) return;
      const allSelected = ids.every((id) => selected.has(id));
      ids.forEach((id) => {
        if (allSelected) {
          if (!locked.has(id)) selected.delete(id);
        } else {
          selected.add(id);
        }
      });
      showError('');
      renderCandidates();
    });
    filter.addEventListener('input', () => renderCandidates());
    // 一键清空：清关键词、重渲列表并回焦输入框，便于继续输入。
    searchClear.addEventListener('click', () => {
      if (!filter.value) return;
      filter.value = '';
      renderCandidates();
      try { filter.focus(); } catch (_) { /* 焦点失败不影响功能 */ }
    });
    renderCandidates();

    // —— 接力指令多行文本框：中文占位、IME 安全（无快捷提交冲突） ——
    const fieldPrompt = makeElement('div', 'wr-field');
    fieldPrompt.appendChild(makeElement('span', 'wr-field-label', '接力指令'));
    const prompt = makeElement('textarea', 'wr-prompt');
    prompt.placeholder = '输入前置结束后要发送的指令…';
    prompt.setAttribute('aria-label', '接力指令');
    prompt.spellcheck = false;
    // 编辑模式预填规则里的既有指令，避免用户从零重写。
    prompt.value = mode === 'edit' && relay ? String(relay.prompt || '') : '';
    fieldPrompt.appendChild(prompt);

    // —— 接力附件：粘贴 / 选择 / 拖拽共用同一队列，编辑态预展示既有附件 ——
    const attBar = makeElement('div', 'wr-att-bar');
    const pickBtn = makeElement('button', 'wr-att-add', '＋ 添加附件');
    pickBtn.type = 'button';
    pickBtn.setAttribute('data-wr-action', 'pick-files');
    const attInput = makeElement('input', 'wr-att-input');
    attInput.type = 'file';
    attInput.multiple = true;
    attBar.appendChild(pickBtn);
    attBar.appendChild(attInput);
    attBar.appendChild(makeElement('span', 'wr-att-hint', '支持粘贴图片、拖拽或选择文件，最多 ' + MAX_ATTACHMENTS + ' 个 / ' + MAX_ATTACH_LABEL));
    fieldPrompt.appendChild(attBar);
    const attList = makeElement('div', 'wr-att-list');
    attList.setAttribute('role', 'list');
    attList.setAttribute('aria-label', '接力附件');
    fieldPrompt.appendChild(attList);

    const existingSource = mode === 'edit'
      ? ((relay && Array.isArray(relay.attachments) && relay.attachments)
        || (targetThread && targetThread.waiting_relay && Array.isArray(targetThread.waiting_relay.attachments)
          ? targetThread.waiting_relay.attachments : [])) : [];
    let attachments = existingSource.map((item) => ({
      existing: true,
      rel_path: String(item && (item.rel_path || '') || ''),
      name: String(item && item.name || (item.rel_path || '').split('/').pop() || '附件'),
      size: Math.max(0, Number(item && item.size) || 0),
      mime: String(item && (item.mime || item.type) || ''),
      is_image: Boolean(item && (item.is_image === true || isImageFile(item.name, item.mime || item.type))),
    }));
    const initialExistingPaths = attachments.map((item) => item.rel_path);
    let attachmentsDirty = false;
    const objectUrls = new Set();

    function renderAttachments() {
      attList.replaceChildren();
      attachments.forEach((item, index) => {
        const chip = makeElement('div', 'wr-att-chip');
        chip.setAttribute('role', 'listitem');
        chip.setAttribute('data-wr-attachment-index', String(index));
        chip.setAttribute('data-wr-existing', item.existing ? 'true' : 'false');
        if (item.is_image) {
          const image = makeElement('img', 'wr-att-thumb');
          image.alt = item.name;
          image.src = item.existing ? existingAttachmentPreviewUrl(targetId, item.rel_path) : item.objectUrl;
          if (item.existing) image.loading = 'lazy';
          chip.appendChild(image);
        } else {
          const icon = makeElement('span', 'wr-att-ico');
          icon.innerHTML = FILE_SVG;
          chip.appendChild(icon);
        }
        const name = makeElement('span', 'wr-att-name', item.name);
        name.title = item.name;
        chip.appendChild(name);
        const remove = makeElement('button', 'wr-att-remove', '×');
        remove.type = 'button';
        remove.setAttribute('data-wr-remove-att', String(index));
        remove.setAttribute('aria-label', '移除附件 ' + item.name);
        remove.title = '移除 ' + item.name;
        chip.appendChild(remove);
        attList.appendChild(chip);
      });
    }

    function addAttachments(files) {
      const incoming = Array.from(files || []);
      if (!incoming.length) return;
      const next = attachments.concat(incoming.map((file) => ({
        existing: false,
        file,
        name: String(file.name || '附件'),
        size: Math.max(0, Number(file.size) || 0),
        mime: String(file.type || ''),
        is_image: isImageFile(file.name, file.type),
        objectUrl: isImageFile(file.name, file.type) && typeof URL !== 'undefined'
          && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : '',
      })));
      if (next.length > MAX_ATTACHMENTS) {
        next.slice(attachments.length).forEach((item) => {
          if (item.objectUrl) {
            try { URL.revokeObjectURL(item.objectUrl); } catch (_) { /* 拒绝的附件立即释放预览 */ }
          }
        });
        showError('每条接力最多添加 ' + MAX_ATTACHMENTS + ' 个附件，请先移除部分附件');
        return;
      }
      if (attachmentTotalBytes(next) > MAX_ATTACH_BYTES) {
        next.slice(attachments.length).forEach((item) => {
          if (item.objectUrl) {
            try { URL.revokeObjectURL(item.objectUrl); } catch (_) { /* 拒绝的附件立即释放预览 */ }
          }
        });
        showError('接力附件合计不能超过 ' + MAX_ATTACH_LABEL + '，请压缩文件或移除部分附件');
        return;
      }
      attachments = next;
      next.slice(next.length - incoming.length).forEach((item) => {
        if (item.objectUrl) objectUrls.add(item.objectUrl);
      });
      attachmentsDirty = true;
      showError('');
      renderAttachments();
    }

    function releaseObjectUrls() {
      objectUrls.forEach((url) => {
        try {
          if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
        } catch (_) { /* 释放失败不影响关窗 */ }
      });
      objectUrls.clear();
    }

    pickBtn.addEventListener('click', () => attInput.click());
    attInput.addEventListener('change', () => {
      addAttachments(attInput.files);
      // 清空后允许再次选择同一个文件。
      attInput.value = '';
    });
    attList.addEventListener('click', (ev) => {
      const button = ev && ev.target && typeof ev.target.closest === 'function'
        ? ev.target.closest('[data-wr-remove-att]') : null;
      if (!button || busy) return;
      const index = Number(button.getAttribute('data-wr-remove-att'));
      const item = attachments[index];
      if (!item) return;
      attachments.splice(index, 1);
      if (item.objectUrl) {
        try { URL.revokeObjectURL(item.objectUrl); } catch (_) { /* 已释放时忽略 */ }
        objectUrls.delete(item.objectUrl);
      }
      attachmentsDirty = true;
      showError('');
      renderAttachments();
    });

    function clipboardFiles(ev) {
      const clip = ev && ev.clipboardData;
      if (!clip) return [];
      if (clip.files && clip.files.length) return Array.from(clip.files);
      return Array.from(clip.items || []).filter((item) => item.kind === 'file')
        .map((item) => item.getAsFile()).filter(Boolean);
    }
    function onPaste(ev) {
      const files = clipboardFiles(ev);
      if (!files.length) return; // 无文件时保留普通文本粘贴与输入法行为。
      ev.preventDefault();
      ev.stopPropagation();
      addAttachments(files);
    }
    prompt.addEventListener('paste', onPaste);
    dialog.addEventListener('paste', onPaste);

    let dragDepth = 0;
    function onDragEnter(ev) {
      if (!dragHasFiles(ev)) return;
      ev.preventDefault();
      dragDepth += 1;
      fieldPrompt.classList.add('is-dragover');
    }
    function onDragOver(ev) {
      if (!dragHasFiles(ev)) return;
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
      fieldPrompt.classList.add('is-dragover');
    }
    function onDragLeave(ev) {
      if (!dragHasFiles(ev)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) fieldPrompt.classList.remove('is-dragover');
    }
    function onDrop(ev) {
      if (!dragHasFiles(ev)) return;
      ev.preventDefault();
      ev.stopPropagation();
      dragDepth = 0;
      fieldPrompt.classList.remove('is-dragover');
      addAttachments(ev.dataTransfer.files);
    }
    function dragHasFiles(ev) {
      const dt = ev && ev.dataTransfer;
      return Boolean(dt && ((dt.files && dt.files.length)
        || (dt.types && Array.from(dt.types).includes('Files'))));
    }
    dialog.addEventListener('dragenter', onDragEnter);
    dialog.addEventListener('dragover', onDragOver);
    dialog.addEventListener('dragleave', onDragLeave);
    dialog.addEventListener('drop', onDrop);
    renderAttachments();
    body.appendChild(fieldPrompt);

    // —— 执行模型：默认单行摘要，展开后引擎/模型/深度/账号均为自定义胶囊 ——
    const fieldModel = makeElement('div', 'wr-field');
    modelPickerOpts.onError = showError;
    const modelPicker = buildExecutionModelPicker(fieldModel, modelPickerOpts);
    body.appendChild(fieldModel);

    // —— 执行模式：三段等分选择，异步补拉详情不得覆盖用户手动选择 ——
    const fieldPermission = makeElement('div', 'wr-field');
    fieldPermission.appendChild(makeElement('span', 'wr-field-label', '执行模式'));
    const segPermission = makeElement('div', 'wr-seg wr-permission-seg');
    segPermission.setAttribute('aria-label', '执行模式');
    const permissionHint = makeElement('p', 'wr-field-hint');
    fieldPermission.appendChild(segPermission);
    fieldPermission.appendChild(permissionHint);
    body.appendChild(fieldPermission);
    const permissionPicker = buildSeg(segPermission, permissionHint, PERMISSION_MODES,
      'wr-permission-mode', permissionMode, (value) => {
        permissionMode = value;
        userPickedMode = true;
      }, showError);

    // —— 触发时机分段按钮 ——
    const fieldTrig = makeElement('div', 'wr-field');
    fieldTrig.appendChild(makeElement('span', 'wr-field-label', '触发时机'));
    const segTrig = makeElement('div', 'wr-seg');
    const trigHint = makeElement('p', 'wr-field-hint');
    fieldTrig.appendChild(segTrig);
    fieldTrig.appendChild(trigHint);
    body.appendChild(fieldTrig);
    const TRIGGERS = [
      { value: 'done', label: '全部成功触发', hint: '全部前置会话成功完成后才触发；任一失败会转为受阻，等待你处理。' },
      { value: 'any_end', label: '结束即触发(含接管排错)', hint: '全部前置会话结束即触发（包含失败或中断）；若选「附前置会话链接」，失败项会标注（失败）。' },
    ];
    buildSeg(segTrig, trigHint, TRIGGERS, 'wr-trigger', triggerOn,
      (value) => { triggerOn = value; }, showError);

    // —— 上游遇提问自动采纳推荐项开关 ——
    const fieldAuto = makeElement('div', 'wr-field');
    fieldAuto.appendChild(makeElement('span', 'wr-field-label', '上游遇提问时'));
    const switchRow = makeElement('button', 'wr-switch-row');
    switchRow.type = 'button';
    switchRow.setAttribute('role', 'switch');
    const switchTrack = makeElement('span', 'wr-switch');
    switchTrack.setAttribute('aria-hidden', 'true');
    switchRow.appendChild(makeElement('span', 'wr-switch-label', '自动采纳推荐项'));
    switchRow.appendChild(switchTrack);
    function paintSwitch() {
      switchRow.setAttribute('aria-checked', autoAccept ? 'true' : 'false');
    }
    switchRow.addEventListener('click', () => {
      autoAccept = !autoAccept;
      paintSwitch();
      showError('');
    });
    paintSwitch();
    fieldAuto.appendChild(switchRow);
    fieldAuto.appendChild(makeElement('p', 'wr-field-hint',
      '开启后上游会话遇提问无需人工确认，自动选择推荐项继续，避免接力卡住。'));
    body.appendChild(fieldAuto);

    // —— 发送内容分段按钮：只发指令 / 附前置会话链接，不再拼装摘要 ——
    const fieldHand = makeElement('div', 'wr-field');
    fieldHand.appendChild(makeElement('span', 'wr-field-label', '发送内容'));
    const segHand = makeElement('div', 'wr-seg');
    const handHint = makeElement('p', 'wr-field-hint');
    fieldHand.appendChild(segHand);
    fieldHand.appendChild(handHint);
    body.appendChild(fieldHand);
    const HANDOFFS = [
      { value: 'none', label: '仅发指令', hint: '上游结束后原样发送你的指令，不附加任何交接前缀。' },
      { value: 'links', label: '附前置会话链接', hint: '仅在指令前附一行前置会话链接，需要看结果时可自行查阅，不拼摘要和文件清单。' },
    ];
    buildSeg(segHand, handHint, HANDOFFS, 'wr-handoff', handoffMode,
      (value) => { handoffMode = value; }, showError);

    // —— 底部操作区 ——
    const foot = makeElement('div', 'wr-modal-foot');
    const cancelBtn = makeElement('button', 'wr-btn');
    cancelBtn.type = 'button';
    cancelBtn.setAttribute('data-wr-action', 'close');
    cancelBtn.textContent = '取消';
    const submitBtn = makeElement('button', 'wr-btn wr-btn-primary');
    submitBtn.type = 'button';
    submitBtn.setAttribute('data-wr-action', 'submit');
    submitBtn.textContent = meta.submit;
    foot.appendChild(cancelBtn);
    foot.appendChild(submitBtn);
    dialog.appendChild(foot);

    document.body.appendChild(mask);

    // 侧栏条目可能裁剪掉 permission_mode：来源与活跃状态均未知时才补拉，已知 auto 不重复请求。
    // 无详情能力的极简旧调用保持零额外 GET；浏览器挂载或宿主提供详情 hook 时才异步补读。
    const canFetchPermissionDetail = typeof hooks.getThreadDetail === 'function'
      || (typeof window !== 'undefined'
        && (typeof window.fetch === 'function' || typeof window.apiFetch === 'function'));
    const needsPermissionFetch = Boolean(targetId && !inheritedPermissionMode && canFetchPermissionDetail);
    if (needsPermissionFetch) {
      void (async () => {
        try {
          const detail = typeof hooks.getThreadDetail === 'function'
            ? await hooks.getThreadDetail(targetId)
            : await apiCall('/api/threads/' + encodeURIComponent(targetId), { method: 'GET' });
          const fetched = normalizePermissionMode(detail && detail.thread
            ? detail.thread.permission_mode : detail && detail.permission_mode);
          if (fetched && !userPickedMode && mask.parentNode === document.body) {
            permissionMode = fetched;
            permissionPicker.set(fetched);
          }
        } catch (_) { /* 补拉失败保持默认 auto，静默忽略 */ }
      })();
    }

    function close() {
      userPickedMode = true; // 关闭后丢弃任何在途补拉结果。
      mask.__wrClose = null;
      releaseObjectUrls();
      if (mask.parentNode === document.body && typeof document.body.removeChild === 'function') {
        document.body.removeChild(mask);
      } else if (typeof mask.remove === 'function') {
        mask.remove();
      }
    }
    mask.__wrClose = close;
    closeBtn.addEventListener('click', close);
    cancelBtn.addEventListener('click', close);
    // 点击遮罩空白处关闭；弹层内部的点击冒泡不关闭。
    mask.addEventListener('click', (ev) => {
      if (ev && ev.target === mask) close();
    });
    prompt.addEventListener('keydown', (ev) => {
      if (!ev) return;
      // 输入法组合态快捷键一律放行，避免选词回车误触发提交。
      if (isComposing(ev)) return;
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
        ev.preventDefault();
        submit();
      }
    });

    // 可选草稿配置：仅空白新对话（POST /api/relays）时透传非空字段给后端建会话。
    function draftExtras() {
      const out = {};
      if (!draftConfig || !blankTarget) return out;
      ['workspace_dir', 'permission_mode', 'exit_mode'].forEach((key) => {
        const value = draftConfig[key];
        if (value != null && String(value).trim() !== '') out[key] = String(value).trim();
      });
      return out;
    }

    let busy = false;
    async function submit() {
      if (busy) return;
      // PATCH 后端不接受空指令，创建接口才有附件默认文案兜底；附件-only 时前端统一补齐。
      const promptText = String(prompt.value || '').trim() || (attachments.length ? '请查看附件。' : '');
      if (!promptText && !attachments.length) {
        showError('请填写接力指令或添加至少一个附件');
        return;
      }
      if (!selected.size) {
        showError('请至少选择一个前置会话');
        return;
      }
      // 按候选清单顺序输出已选上游；候选之外的既有上游（编辑场景）保序追加。
      const watchIds = [];
      candidates.forEach((item) => {
        const id = String(item.id);
        if (selected.has(id) && !watchIds.includes(id)) watchIds.push(id);
      });
      selected.forEach((id) => { if (!watchIds.includes(id)) watchIds.push(id); });
      const payload = {
        prompt: promptText,
        trigger_on: triggerOn,
        auto_accept_recommended: autoAccept,
        handoff_mode: handoffMode,
        permission_mode: permissionMode,
        watch_thread_ids: watchIds,
      };
      let path = '';
      let method = 'POST';
      let bodyPayload = payload;
      // 四种模式统一：模型 hooks 可用或初始草稿已加载时均提交归一化五字段，即使用户未改模型。
      // 仅完全无模型 hooks、无模型草稿的旧调用保持原有精确载荷。
      if (modelPicker.isActive() || modelPicker.isModified()) Object.assign(payload, modelPicker.payload());
      if (mode === 'edit') {
        const relayId = String((relay && (relay.id || relay.relay_id)) || '');
        path = '/api/threads/' + encodeURIComponent(targetId) + '/relays/' + encodeURIComponent(relayId);
        method = 'PATCH';
      } else if (blankTarget) {
        // 空白新对话：全局创建入口，create_target=true 由后端新建下游会话并返回 target_thread。
        path = '/api/relays';
        // 执行模式始终以弹窗受控值为准，避免空白新对话的旧草稿覆盖用户新选择。
        bodyPayload = Object.assign({ create_target: true }, payload, draftExtras(),
          { permission_mode: permissionMode });
      } else if (mode === 'from_upstream') {
        // 快捷接力：thread_id 为上游，create_target=true 由后端新建下游会话。
        path = '/api/threads/' + encodeURIComponent(targetId) + '/relays';
        bodyPayload = Object.assign({ create_target: true }, payload);
      } else {
        path = '/api/threads/' + encodeURIComponent(targetId) + '/relays';
      }
      busy = true;
      submitBtn.disabled = true;
      cancelBtn.disabled = true;
      submitBtn.setAttribute('aria-busy', 'true');
      submitBtn.textContent = '提交中…';
      try {
        const newFiles = attachments.filter((item) => !item.existing && item.file).map((item) => item.file);
        if (mode === 'edit') {
          // 初始有附件或队列发生过变化时，才发送附件字段，保持旧 PATCH 单测载荷兼容。
          const kept = attachments.filter((item) => item.existing).map((item) => item.rel_path).filter(Boolean);
          if (initialExistingPaths.length || attachmentsDirty) {
            payload.keep_attachments = kept;
            payload.new_attachments = [];
          }
        }
        let body = JSON.stringify(bodyPayload);
        if (newFiles.length) {
          const FormDataCtor = typeof FormData === 'function' ? FormData
            : (typeof window !== 'undefined' && typeof window.FormData === 'function' ? window.FormData : null);
          if (!FormDataCtor) throw new Error('当前环境不支持 FormData 附件上传');
          const form = new FormDataCtor();
          form.append('payload', JSON.stringify(bodyPayload));
          for (const file of newFiles) form.append('files', file, file.name || 'attachment');
          body = form;
        }
        const result = await apiCall(path, { method, body });
        close();
        const savedRelay = result && result.relay ? result.relay : result;
        const newThread = result && result.target_thread ? result.target_thread : null;
        if ((mode === 'edit' || mode === 'for_target') && newThread
          && typeof hooks.onTargetThreadUpdated === 'function') {
          try { hooks.onTargetThreadUpdated(newThread); } catch (_) { /* 宿主同步失败不影响保存结果 */ }
        }
        toast(blankTarget || mode === 'from_upstream'
          ? '接力已创建，已新建下游会话并开始等待'
          : (mode === 'edit' ? '接力配置已保存' : '接力已创建，开始零耗等待'), 'ok', hooks);
        if (typeof o.onSaved === 'function') {
          try { o.onSaved(savedRelay, newThread); } catch (_) { /* 回调异常不影响提交结果 */ }
        }
      } catch (error) {
        busy = false;
        submitBtn.disabled = false;
        cancelBtn.disabled = false;
        submitBtn.removeAttribute('aria-busy');
        submitBtn.textContent = meta.submit;
        const reason = error && error.message ? String(error.message) : '';
        showError('保存失败' + (reason ? '：' + reason : '') + '，请稍后重试');
      }
    }
    submitBtn.addEventListener('click', submit);
    return mask;
  }

  // ===== 4. 单会话「跑完推我」开关：POST /api/threads/{tid}/reminder =====
  async function togglePushWhenDone(threadId, currentVal, hooks) {
    const hk = hooks && typeof hooks === 'object' ? hooks : {};
    const tid = String(threadId == null ? '' : threadId).trim();
    const current = currentVal === true || String(currentVal) === 'true';
    if (!tid) {
      toast('会话不存在，无法切换推送', 'err', hk);
      return current;
    }
    const next = !current;
    try {
      const data = await apiCall('/api/threads/' + encodeURIComponent(tid) + '/reminder', {
        method: 'POST',
        body: JSON.stringify({ push_when_done: next }),
      });
      // 以后端回包为准，失败时保持原值不变。
      const finalVal = data && data.reminder && typeof data.reminder.push_when_done === 'boolean'
        ? data.reminder.push_when_done : next;
      toast(finalVal ? '已开启「跑完推我」，任务完成时会推送提醒' : '已关闭「跑完推我」', 'ok', hk);
      if (typeof hk.onChanged === 'function') { try { hk.onChanged(finalVal, tid); } catch (_) {} }
      if (typeof hk.onRefresh === 'function') { try { hk.onRefresh('push_when_done', tid); } catch (_) {} }
      return finalVal;
    } catch (error) {
      const reason = error && error.message ? String(error.message) : '';
      toast('切换推送失败' + (reason ? '：' + reason : '') + '，请稍后重试', 'err', hk);
      return current;
    }
  }

  function parseMinutes(raw, low, high) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text || !/^-?\d+$/.test(text)) return NaN;
    const num = Math.floor(Number(text));
    if (!Number.isFinite(num) || num < low || num > high) return NaN;
    return num;
  }

  // ===== 5. 提醒设置：全局长任务阈值 30 分钟 + 可选单会话覆盖；待回答出现即催办 =====
  async function openReminderSettingsModal(hooks, threadIdArg) {
    const hk = hooks && typeof hooks === 'object' ? hooks : {};
    ensureStyles();
    closeModalById(REMINDER_MODAL_ID);
    const threadId = String(threadIdArg || hk.threadId || '').trim();

    // 读取当前全局设置与单会话覆盖；读取失败也按默认值打开，保存时再如实报错。
    let threshold = DEFAULT_THRESHOLD_MIN;
    let threadThreshold = 0;
    let loadHint = '';
    try {
      const data = await apiCall('/api/reminders/settings', { method: 'GET' });
      if (data && typeof data === 'object') {
        if (data.long_task_threshold_min != null) {
          threshold = clampInt(data.long_task_threshold_min, 5, 240, DEFAULT_THRESHOLD_MIN);
        }
      }
    } catch (error) {
      const reason = error && error.message ? String(error.message) : '';
      loadHint = reason ? '读取当前设置失败：' + reason + '，已按默认值展示。' : '';
    }
    if (threadId) {
      try {
        const threadData = await apiCall('/api/threads/' + encodeURIComponent(threadId) + '/reminder', { method: 'GET' });
        if (threadData && threadData.reminder && threadData.reminder.long_task_threshold_min != null) {
          threadThreshold = clampInt(threadData.reminder.long_task_threshold_min, 0, 240, 0);
        }
      } catch (_) { /* 单会话读取失败时保持跟随全局，不阻断全局设置 */ }
    }

    const mask = makeElement('div', 'wr-mask wr-modal-mask');
    mask.id = REMINDER_MODAL_ID;
    const dialog = makeElement('div', 'wr-modal');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', '提醒设置');
    mask.appendChild(dialog);

    const head = makeElement('div', 'wr-modal-head');
    const headText = makeElement('div', 'wr-modal-head-text');
    headText.appendChild(makeElement('h2', 'wr-modal-title', threadId ? '本会话提醒设置' : '提醒设置'));
    headText.appendChild(makeElement('p', 'wr-modal-sub', threadId
      ? '全局默认阈值对所有会话生效；下方可为本会话单独覆盖。'
      : '长任务运行中与完工提醒阈值，对所有会话生效；待回答提问出现后立即催办。'));
    head.appendChild(headText);
    const closeBtn = makeElement('button', 'wr-modal-close');
    closeBtn.type = 'button';
    closeBtn.setAttribute('data-wr-action', 'close');
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.textContent = '✕';
    head.appendChild(closeBtn);
    dialog.appendChild(head);

    const body = makeElement('div', 'wr-modal-body');
    dialog.appendChild(body);

    const errorBox = makeElement('div', 'wr-modal-error');
    errorBox.hidden = true;
    errorBox.setAttribute('role', 'alert');
    if (loadHint) {
      errorBox.textContent = loadHint;
      errorBox.hidden = false;
    }
    body.appendChild(errorBox);
    function showError(text) {
      errorBox.textContent = String(text || '');
      errorBox.hidden = !text;
    }

    // —— 长任务阈值：紧凑分区，左侧快捷胶囊 15/30/60 + 右侧带单位后缀数字输入 ——
    const fieldThreshold = makeElement('div', 'wr-remind-section');
    fieldThreshold.appendChild(makeElement('span', 'wr-field-label', '长任务阈值'));
    const controlRow = makeElement('div', 'wr-threshold-control-row');
    const pillGroup = makeElement('div', 'wr-pill-group');
    pillGroup.setAttribute('role', 'group');
    pillGroup.setAttribute('aria-label', '长任务阈值快捷选项');
    const thresholdInput = makeElement('input', 'wr-num wr-num-threshold');
    thresholdInput.type = 'number';
    thresholdInput.inputMode = 'numeric';
    thresholdInput.value = String(threshold);
    thresholdInput.setAttribute('min', '5');
    thresholdInput.setAttribute('max', '240');
    thresholdInput.setAttribute('aria-label', '长任务阈值（分钟）');
    const thresholdWrap = makeElement('div', 'wr-num-unit-wrap');
    thresholdWrap.appendChild(thresholdInput);
    thresholdWrap.appendChild(makeElement('span', 'wr-num-unit', '分钟'));
    function syncPills() {
      const value = String(thresholdInput.value || '').trim();
      Array.from(pillGroup.children || []).forEach((btn) => {
        const pillValue = btn.getAttribute('data-wr-pill');
        btn.classList.toggle('is-selected', pillValue === value);
      });
    }
    [15, 30, 60].forEach((minutes) => {
      const pill = makeElement('button', 'wr-pill-btn');
      pill.type = 'button';
      pill.setAttribute('data-wr-pill', String(minutes));
      pill.textContent = minutes + ' 分钟';
      pill.addEventListener('click', () => {
        thresholdInput.value = String(minutes);
        threshold = minutes;
        syncPills();
        syncThreadPlaceholder();
        showError('');
      });
      pillGroup.appendChild(pill);
    });
    thresholdInput.addEventListener('input', () => {
      syncPills();
      syncThreadPlaceholder();
      showError('');
    });
    controlRow.appendChild(pillGroup);
    controlRow.appendChild(thresholdWrap);
    fieldThreshold.appendChild(controlRow);
    fieldThreshold.appendChild(makeElement('p', 'wr-field-hint',
      '任务运行超过该时长且完成时推送提醒，5–240 分钟（默认 30 分钟）。'));
    body.appendChild(fieldThreshold);
    syncPills();

    // —— 待回答提问：出现即催办，收拢为一条低调提示条 ——
    const answerNote = makeElement('div', 'wr-remind-note-bar');
    const answerDot = makeElement('span', 'wr-remind-dot');
    answerDot.setAttribute('aria-hidden', 'true');
    answerNote.appendChild(answerDot);
    answerNote.appendChild(makeElement('span', 'wr-remind-note-text',
      '待回答提问出现后立即催办；可在「设置 → 通知」统一管理全部开关与全局阈值。'));
    body.appendChild(answerNote);

    // —— 单会话覆盖：0 或留空表示跟随全局默认阈值，可一键恢复跟随全局 ——
    let threadThresholdInput = null;
    let threadResetBtn = null;
    function syncThreadPlaceholder() {
      if (!threadThresholdInput) return;
      const next = parseMinutes(thresholdInput.value, 5, 240);
      if (Number.isFinite(next)) threshold = next;
      const text = '跟随全局（' + threshold + ' 分钟）';
      threadThresholdInput.setAttribute('placeholder', text);
      threadThresholdInput.placeholder = text;
    }
    if (threadId) {
      const fieldThread = makeElement('div', 'wr-remind-section');
      fieldThread.appendChild(makeElement('span', 'wr-field-label', '本会话长任务阈值'));
      const threadRow = makeElement('div', 'wr-threshold-control-row');
      threadThresholdInput = makeElement('input', 'wr-num wr-num-thread-threshold');
      threadThresholdInput.type = 'number';
      threadThresholdInput.inputMode = 'numeric';
      threadThresholdInput.value = threadThreshold > 0 ? String(threadThreshold) : '';
      threadThresholdInput.setAttribute('min', '0');
      threadThresholdInput.setAttribute('max', '240');
      const followText = '跟随全局（' + threshold + ' 分钟）';
      threadThresholdInput.setAttribute('placeholder', followText);
      threadThresholdInput.placeholder = followText;
      threadThresholdInput.setAttribute('aria-label', '本会话长任务阈值（分钟）');
      const threadWrap = makeElement('div', 'wr-num-unit-wrap');
      threadWrap.appendChild(threadThresholdInput);
      threadWrap.appendChild(makeElement('span', 'wr-num-unit', '分钟'));
      threadResetBtn = makeElement('button', 'wr-quick-btn');
      threadResetBtn.type = 'button';
      threadResetBtn.textContent = '恢复跟随全局';
      threadResetBtn.disabled = !String(threadThresholdInput.value || '').trim();
      threadResetBtn.addEventListener('click', () => {
        threadThresholdInput.value = '';
        syncThreadPlaceholder();
        threadResetBtn.disabled = true;
        showError('');
      });
      threadThresholdInput.addEventListener('input', () => {
        threadResetBtn.disabled = !String(threadThresholdInput.value || '').trim();
        showError('');
      });
      threadRow.appendChild(threadWrap);
      threadRow.appendChild(threadResetBtn);
      fieldThread.appendChild(threadRow);
      fieldThread.appendChild(makeElement('p', 'wr-field-hint',
        '仅对当前会话生效，5–240 分钟；留空或填 0 表示跟随全局默认。'));
      body.appendChild(fieldThread);
    }

    const foot = makeElement('div', 'wr-modal-foot');
    const cancelBtn = makeElement('button', 'wr-btn');
    cancelBtn.type = 'button';
    cancelBtn.setAttribute('data-wr-action', 'close');
    cancelBtn.textContent = '取消';
    const submitBtn = makeElement('button', 'wr-btn wr-btn-primary');
    submitBtn.type = 'button';
    submitBtn.setAttribute('data-wr-action', 'submit');
    submitBtn.textContent = '保存设置';
    foot.appendChild(cancelBtn);
    foot.appendChild(submitBtn);
    dialog.appendChild(foot);

    document.body.appendChild(mask);

    function close() {
      if (mask.parentNode === document.body && typeof document.body.removeChild === 'function') {
        document.body.removeChild(mask);
      } else if (typeof mask.remove === 'function') {
        mask.remove();
      }
    }
    closeBtn.addEventListener('click', close);
    cancelBtn.addEventListener('click', close);
    mask.addEventListener('click', (ev) => {
      if (ev && ev.target === mask) close();
    });

    let busy = false;
    async function save() {
      if (busy) return;
      const nextThreshold = parseMinutes(thresholdInput.value, 5, 240);
      if (!Number.isFinite(nextThreshold)) {
        showError('长任务阈值需为 5–240 的整数分钟');
        return;
      }
      let nextThreadThreshold = 0;
      if (threadThresholdInput) {
        const raw = String(threadThresholdInput.value == null ? '' : threadThresholdInput.value).trim();
        if (raw) {
          nextThreadThreshold = parseMinutes(raw, 0, 240);
          if (!Number.isFinite(nextThreadThreshold)) {
            showError('本会话阈值需为 0–240 的整数分钟，留空或 0 表示跟随全局');
            return;
          }
          if (nextThreadThreshold > 0 && nextThreadThreshold < 5) {
            showError('本会话阈值需为 5–240 的整数分钟，或填 0 跟随全局');
            return;
          }
        }
      }
      busy = true;
      submitBtn.disabled = true;
      cancelBtn.disabled = true;
      submitBtn.setAttribute('aria-busy', 'true');
      submitBtn.textContent = '保存中…';
      try {
        const data = await apiCall('/api/reminders/settings', {
          method: 'POST',
          body: JSON.stringify({ long_task_threshold_min: nextThreshold }),
        });
        if (threadId && threadThresholdInput) {
          await apiCall('/api/threads/' + encodeURIComponent(threadId) + '/reminder', {
            method: 'POST',
            body: JSON.stringify({ long_task_threshold_min: nextThreadThreshold }),
          });
        }
        close();
        try {
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('tailai:reminder-settings-updated', {
              detail: data && typeof data === 'object' ? data : { long_task_threshold_min: nextThreshold },
            }));
          }
        } catch (_) { /* 沙箱或宿主缺少 CustomEvent/dispatchEvent 时静默降级 */ }
        toast('提醒设置已保存', 'ok', hk);
        if (typeof hk.onSaved === 'function') {
          try { hk.onSaved(data && typeof data === 'object' ? data : {}); } catch (_) { /* 回调异常不影响保存结果 */ }
        }
        if (typeof hk.onRefresh === 'function') { try { hk.onRefresh('reminder_settings', threadId); } catch (_) {} }
      } catch (error) {
        busy = false;
        submitBtn.disabled = false;
        cancelBtn.disabled = false;
        submitBtn.removeAttribute('aria-busy');
        submitBtn.textContent = '保存设置';
        const reason = error && error.message ? String(error.message) : '';
        showError('保存失败' + (reason ? '：' + reason : '') + '，请稍后重试');
      }
    }
    submitBtn.addEventListener('click', save);
    return mask;
  }

  // ===== 6. 全局事件响应：relay_updated / thread_state 按需触发轻刷新 =====
  function handleGlobalEvent(ev, hooks) {
    if (!ev || typeof ev !== 'object') return false;
    const hk = hooks && typeof hooks === 'object' ? hooks : {};
    const detail = ev.detail && typeof ev.detail === 'object' ? ev.detail : null;
    // 顶层 type 是接力/会话事件时直接采用；否则允许 CustomEvent 形态把真实类型藏在 detail。
    let type = String(ev.type || '');
    if (type !== 'relay_updated' && type !== 'thread_state'
      && detail && (detail.type === 'relay_updated' || detail.type === 'thread_state')) {
      type = String(detail.type);
    }
    if (!type) return false;
    if (type === 'relay_updated') {
      const relay = Array.isArray(ev.relays) ? ev.relays
        : (ev.relays ? [ev.relays] : (ev.relay || (detail && (detail.relays || detail.relay)) || null));
      if (typeof hk.onRelayUpdated === 'function') {
        try { hk.onRelayUpdated(relay, ev); } catch (_) { /* 回调异常不阻断刷新 */ }
      }
      if (typeof hk.onRefresh === 'function') {
        try { hk.onRefresh('relay_updated', relay); } catch (_) { /* 刷新失败由宿主兜底 */ }
      }
      return true;
    }
    if (type === 'thread_state') {
      const thread = ev.thread || (detail && detail.thread) || null;
      if (typeof hk.onThreadState === 'function') {
        try { hk.onThreadState(thread, ev); } catch (_) { /* 回调异常不阻断 */ }
      }
      return true;
    }
    return false;
  }

  // Escape 关闭最上层弹层；输入法组合态的 Escape（取消选词）一律放行不关窗。
  function onDocKeydown(ev) {
    if (!ev || isComposing(ev)) return;
    if (ev.key !== 'Escape') return;
    const masks = typeof document.querySelectorAll === 'function'
      ? document.querySelectorAll('.wr-modal-mask') : [];
    if (masks && masks.length) {
      const top = masks[masks.length - 1];
      if (top && typeof top.__wrClose === 'function') top.__wrClose();
      else if (top && typeof top.remove === 'function') top.remove();
    }
  }

  const api = {
    ensureStyles,
    renderSidebarBadge,
    renderWaitingBanner,
    openRelayModal,
    togglePushWhenDone,
    openReminderSettingsModal,
    handleGlobalEvent,
    // 内存态同步辅助：供 60/90/10 模块并行对接的固定对外接口。
    buildWaitingRelaySummary,
    applySavedRelayToState,
    applyReminderToState,
    __waitRelayReady: true,
  };
  ensureStyles();
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', onDocKeydown);
  }
  window.TailAIWaitRelay = api;
  return api;
}

// 直接加载时安全挂载；没有 DOM 的 Node 环境保持无副作用。
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  try { initWaitRelay(); } catch (_) { /* 加载期 DOM 尚不完整时由后续初始化重试 */ }
}
