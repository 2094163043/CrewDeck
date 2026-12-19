// 97 右侧工作台浏览器观察窗（Playwright Live View）独立前端模块。
// 独立 IIFE、自注入样式、window 导出与 WS 事件入口；不改动 index.html / app.css / build_app_js.mjs。
// 后端契约（modules/workspace_preview.py）：
//   GET    /api/browser-preview/{thread_id} -> { latest, history }
//   DELETE /api/browser-preview/{thread_id} -> { thread_id, deleted }
// WS 事件：{ type: 'browser_preview_update', thread_id, snapshot: {
//   snapshot_id, thread_id, url, title, viewport: { width, height, label }, image_url, thumb_url,
//   created_at, console_errors: [{level,message,source,ts}],
//   network_failures: [{url,method,status,error,ts}], history_count } }
// 安全约束：不嵌入外部页面框架，只展示后端落盘的截图 <img>；所有动态文本一律 HTML 转义。
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.TailAIBrowserPreview && window.TailAIBrowserPreview.__browserPreviewReady) {
    return window.TailAIBrowserPreview;
  }

  // ---------- 常量 ----------
  const STYLE_ID = 'tailai-browser-preview-styles'; // 自注入样式 id，幂等只注入一次
  const LIGHTBOX_ID = 'tbpLightbox';                // 全屏灯箱遮罩 id
  const MAX_HISTORY = 10;                           // 历史快照缩略条最多展示 10 张
  const MAX_CONSOLE = 20;                           // Console 报错最多展示最近 20 条
  const MAX_NETWORK = 20;                           // 失败网络请求最多展示最近 20 条
  const LIGHTBOX_LEAVE_MS = 180;                    // 灯箱退场动画时长（期间 pointer-events:none）

  const VIEWPORT_LABEL = { desktop: '桌面', ipad: 'iPad', mobile: '手机' };

  // ---------- 单色线性微图标（颜色跟随 currentColor，禁用彩色 Emoji） ----------
  const ICON_GLOBE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
    + '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/>'
    + '<path d="M12 3.5c2.4 2.3 3.7 5.2 3.7 8.5s-1.3 6.2-3.7 8.5c-2.4-2.3-3.7-5.2-3.7-8.5S9.6 5.8 12 3.5z"/></svg>';
  const ICON_MONITOR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
    + '<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8.5 20h7"/><path d="M12 16.5V20"/></svg>';
  const ICON_EXPAND = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
    + '<path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/></svg>';
  const ICON_CHEVRON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
    + '<path d="M6 9l6 6 6-6"/></svg>';
  const ICON_TRASH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
    + '<path d="M4.5 7h15M9.5 7V4.5h5V7M7 7l.8 12.5h8.4L17 7"/><path d="M10.2 10.5v5.5M13.8 10.5v5.5"/></svg>';
  const ICON_IMAGE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
    + '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/>'
    + '<circle cx="9" cy="10" r="1.5"/><path d="M4.5 17l4.8-4.6 3.4 3.2 2.5-2.3 4.3 3.9"/></svg>';
  const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"'
    + ' stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  // ---------- 小工具 ----------
  const $id = (id) => (typeof document !== 'undefined' && document.getElementById
    ? document.getElementById(id) : null);

  // HTML 转义：所有插值一律过 esc，杜绝 XSS。
  const esc = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  // 图片 URL 白名单：仅允许站内相对路径、http(s) 与 data:image；拦截 javascript: 等危险协议。
  function safeMediaUrl(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    if (raw.indexOf('//') === 0) return '';
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
      if (/^https?:\/\//i.test(raw)) return raw;
      if (/^data:image\/(?:png|jpe?g|webp|gif);/i.test(raw)) return raw;
      return '';
    }
    return raw;
  }

  // 东八区简洁时间 MM-DD HH:mm；时间戳兼容秒与毫秒，无效输入返回空串。
  function fmtTime(value) {
    const ms = Number(value);
    if (!isFinite(ms) || ms <= 0) return '';
    const d = new Date(ms * (ms > 1e12 ? 1 : 1000) + 8 * 3600 * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
  }

  // 状态：模块内单一数据源，渲染函数全部只读它。
  const state = {
    ready: false,
    destroyed: false,
    threads: {},             // thread_id -> { latest, history, selectedId }
    consoleExpanded: {},     // thread_id -> boolean（底部报错折叠状态，默认折叠）
    lightboxUrl: '',         // 当前灯箱展示的截图地址（空串表示关闭）
    lightboxCaption: '',     // 灯箱说明文字
    activeThreadId: '',      // 当前挂载的活跃会话
  };

  // ---------- 运行时私有引用 ----------
  let styleEl = null;
  let lightboxEl = null;
  let lbImgEl = null;
  let lbCapEl = null;
  let lightboxTimer = 0;
  let keydownBound = false;
  const mounted = [];           // [{ el, threadId }]
  const boundContainers = new WeakSet(); // 已绑定点击委托的容器
  const updateListeners = [];   // Dock 红点等外部回调

  // ============================================================
  // 样式自注入：复用宿主明暗 CSS 变量，hover 全部包裹在精细指针媒体查询内，
  // 只对具体属性做过渡（绝不使用全属性过渡），四端窄屏无横向溢出。
  // ============================================================
  const STYLE_CSS = `
.tbp-root{box-sizing:border-box;width:100%;max-width:100%;min-width:0;display:flex;flex-direction:column;gap:10px;color:var(--ink,#1a2030);font:13px/1.5 -apple-system,'Inter','Segoe UI',sans-serif}
.tbp-root *,.tbp-lightbox *{box-sizing:border-box}
.tbp-head{display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;min-width:0}
.tbp-head-main{flex:1 1 180px;min-width:0;display:flex;flex-direction:column;gap:6px}
.tbp-addr{display:flex;align-items:center;gap:7px;min-width:0;max-width:100%;padding:7px 10px;border:1px solid var(--line,#e2e6ee);border-radius:10px;background:var(--surface-soft,#f3f5f9)}
.tbp-addr-icon{flex:0 0 auto;display:inline-flex;width:15px;height:15px;color:var(--ink-3,#7a828f)}
.tbp-addr-icon svg{width:15px;height:15px;display:block}
.tbp-url{flex:1 1 auto;min-width:0;max-width:100%;overflow-wrap:anywhere;word-break:break-word;white-space:normal;font:12px/1.5 'JetBrains Mono',ui-monospace,monospace;color:var(--ink-2,#5b6472)}
.tbp-page-title{min-width:0;max-width:100%;font-size:12.5px;font-weight:600;line-height:1.45;color:var(--ink,#1a2030);overflow-wrap:anywhere;word-break:break-word;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.tbp-meta{flex:0 0 auto;display:flex;align-items:center;gap:6px;margin-left:auto}
.tbp-vp{flex-shrink:0;display:inline-flex;align-items:center;gap:4px;white-space:nowrap;padding:4px 9px;border-radius:999px;background:var(--accent-soft,rgba(79,99,235,.1));color:var(--accent,#4f63eb);font:600 11px/1.3 inherit}
.tbp-vp svg{width:13px;height:13px;display:block;flex:none}
.tbp-icon-btn{flex:0 0 auto;width:28px;height:28px;padding:0;border:1px solid var(--line,#e2e6ee);border-radius:8px;background:var(--surface,#fff);color:var(--ink-3,#7a828f);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:background .16s ease,color .16s ease,border-color .16s ease,transform .16s ease}
.tbp-icon-btn svg{width:14px;height:14px;display:block}
.tbp-icon-btn:active{transform:scale(.94)}

/* 历史快照缩略切换条：最多 10 张，条内横向滚动不撑破外层。 */
.tbp-thumbs{display:flex;align-items:center;gap:6px;min-width:0;max-width:100%;overflow-x:auto;overflow-y:hidden;padding:2px 1px 4px;scrollbar-width:thin;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain}
.tbp-thumb{flex:0 0 auto;width:64px;height:44px;padding:0;border:1.5px solid var(--line,#e2e6ee);border-radius:8px;overflow:hidden;background:var(--surface-soft,#f3f5f9);color:var(--ink-3,#7a828f);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;transition:border-color .16s ease,box-shadow .16s ease,transform .16s ease,opacity .16s ease}
.tbp-thumb img{width:100%;height:100%;display:block;object-fit:cover;pointer-events:none}
.tbp-thumb.is-on{border-color:var(--accent,#4f63eb);box-shadow:0 0 0 2px var(--accent-soft,rgba(79,99,235,.16))}
.tbp-thumb-ph{display:inline-flex;width:18px;height:18px}
.tbp-thumb-ph svg{width:18px;height:18px;display:block}

/* 主截图卡片 */
.tbp-shot-card{margin:0;padding:0;min-width:0;max-width:100%;border:1px solid var(--line,#e2e6ee);border-radius:12px;overflow:hidden;background:var(--surface-soft,#f3f5f9)}
.tbp-shot-btn{position:relative;display:block;width:100%;max-width:100%;min-width:0;margin:0;padding:0;border:0;background:transparent;color:inherit;cursor:zoom-in;transition:opacity .16s ease}
.tbp-shot-btn:active{opacity:.92}
.tbp-shot-img{display:block;width:100%;max-width:100%;height:auto;object-fit:contain;background:var(--surface-soft,#f3f5f9)}
.tbp-zoom-tip{position:absolute;right:8px;bottom:8px;display:inline-flex;align-items:center;gap:4px;padding:3px 7px;border:1px solid var(--line,#e2e6ee);border-radius:999px;background:var(--surface,#fff);color:var(--ink-2,#5b6472);font:600 10.5px/1.3 inherit;pointer-events:none;box-shadow:var(--card-shadow,0 1px 3px rgba(0,0,0,.12))}
.tbp-zoom-tip svg{width:11px;height:11px;display:block}
.tbp-shot-empty{padding:28px 12px;text-align:center;font-size:12.5px;color:var(--ink-3,#7a828f)}
.tbp-shot-cap{display:flex;align-items:center;gap:8px;min-width:0;padding:7px 10px;border-top:1px solid var(--line,#e2e6ee);font-size:11.5px;color:var(--ink-3,#7a828f)}
.tbp-shot-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ink-2,#5b6472)}
.tbp-shot-time{flex:0 0 auto;white-space:nowrap}

/* 底部可折叠 Console / Network 报错区 */
.tbp-errors{min-width:0;max-width:100%;border:1px solid var(--line,#e2e6ee);border-radius:10px;background:var(--surface,#fff);overflow:hidden}
.tbp-err-toggle{display:flex;align-items:center;gap:7px;flex-wrap:wrap;width:100%;min-width:0;margin:0;padding:8px 10px;border:0;background:transparent;color:var(--ink,#1a2030);font:600 12.5px/1.4 inherit;text-align:left;cursor:pointer;transition:background .16s ease}
.tbp-err-title{flex:0 0 auto}
.tbp-badge{flex:0 0 auto;display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font:600 10.5px/1.5 inherit;white-space:nowrap}
.tbp-badge.is-err{background:var(--err-soft,rgba(217,72,98,.12));color:var(--err,#d94862)}
.tbp-badge.is-ok{background:var(--ok-soft,rgba(19,150,107,.12));color:var(--ok,#13966b)}
.tbp-chevron{flex:0 0 auto;margin-left:auto;display:inline-flex;width:15px;height:15px;color:var(--ink-3,#7a828f);transition:transform .18s ease}
.tbp-chevron svg{width:15px;height:15px;display:block}
.tbp-chevron.is-open{transform:rotate(180deg)}
.tbp-err-body{min-width:0;display:flex;flex-direction:column;gap:10px;padding:8px 10px 10px;border-top:1px solid var(--line,#e2e6ee);max-height:min(42vh,320px);overflow:auto;overscroll-behavior:contain}
.tbp-err-group{min-width:0}
.tbp-err-group-title{font:600 11px/1.4 inherit;color:var(--ink-3,#7a828f);margin-bottom:5px}
.tbp-err-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;min-width:0}
.tbp-err-row,.tbp-net-row{min-width:0;max-width:100%;padding:6px 8px;border-radius:8px;background:var(--surface-soft,#f3f5f9);font-size:11.5px;line-height:1.5}
.tbp-err-row.is-error{border-left:2px solid var(--err,#d94862)}
.tbp-err-row.is-warning{border-left:2px solid var(--warn,#d48216)}
.tbp-err-row-head,.tbp-net-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;margin-bottom:2px}
.tbp-lvl{flex:0 0 auto;padding:0 5px;border-radius:4px;font:700 10px/1.6 'JetBrains Mono',ui-monospace,monospace;text-transform:uppercase}
.tbp-lvl.is-error{background:var(--err-soft,rgba(217,72,98,.14));color:var(--err,#d94862)}
.tbp-lvl.is-warning{background:var(--warn-soft,rgba(212,130,22,.16));color:var(--warn,#d48216)}
.tbp-err-src,.tbp-err-when,.tbp-net-when{min-width:0;color:var(--ink-3,#7a828f);font-size:10.5px;overflow-wrap:anywhere;word-break:break-word}
.tbp-err-msg,.tbp-net-url,.tbp-net-error{min-width:0;max-width:100%;overflow-wrap:anywhere;word-break:break-word;white-space:pre-wrap;font:11.5px/1.55 'JetBrains Mono',ui-monospace,monospace;color:var(--ink-2,#5b6472)}
.tbp-net-url{color:var(--ink,#1a2030)}
.tbp-net-error{color:var(--err,#d94862);margin-top:2px}
.tbp-net-method{flex:0 0 auto;font:700 10.5px/1.5 'JetBrains Mono',ui-monospace,monospace;color:var(--ink-2,#5b6472)}
.tbp-net-status{flex:0 0 auto;font:700 10.5px/1.5 'JetBrains Mono',ui-monospace,monospace;color:var(--err,#d94862)}
.tbp-err-none{padding:4px 2px;font-size:12px;color:var(--ink-3,#7a828f)}

/* 干净紧凑空状态 */
.tbp-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;min-width:0;padding:22px 14px;border:1px dashed var(--line-strong,rgba(120,127,140,.24));border-radius:12px;background:var(--surface-soft,#f3f5f9);color:var(--ink-3,#7a828f);text-align:center}
.tbp-empty-icon{display:inline-flex;width:26px;height:26px;opacity:.75;color:var(--ink-3,#7a828f)}
.tbp-empty-icon svg{width:26px;height:26px;display:block}
.tbp-empty b{font-size:13px;font-weight:600;color:var(--ink-2,#5b6472)}
.tbp-empty p{margin:0;max-width:100%;font-size:12px;line-height:1.6;overflow-wrap:anywhere}

/* 全屏灯箱：纯色暗遮罩（无毛玻璃），退场首帧 pointer-events:none。 */
.tbp-lightbox{position:fixed;inset:0;z-index:10100;display:flex;align-items:center;justify-content:center;padding:max(12px,env(safe-area-inset-top)) max(12px,env(safe-area-inset-right)) max(12px,env(safe-area-inset-bottom)) max(12px,env(safe-area-inset-left));background:rgba(8,10,16,.86);opacity:1;transition:opacity .18s ease;animation:tbpLbIn .2s ease both}
.tbp-lightbox[hidden]{display:none}
.tbp-lightbox.is-leaving{opacity:0;pointer-events:none}
@keyframes tbpLbIn{from{opacity:0}to{opacity:1}}
.tbp-lb-close{position:absolute;top:calc(10px + env(safe-area-inset-top));right:calc(10px + env(safe-area-inset-right));z-index:1;width:36px;height:36px;padding:0;border:1px solid rgba(255,255,255,.28);border-radius:999px;background:rgba(15,18,26,.92);color:#fff;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:background .16s ease,transform .16s ease}
.tbp-lb-close svg{width:16px;height:16px;display:block}
.tbp-lb-close:active{transform:scale(.94)}
.tbp-lb-figure{margin:0;display:flex;flex-direction:column;align-items:center;gap:8px;min-width:0;min-height:0;max-width:100%;max-height:100%}
.tbp-lb-img{display:block;width:auto;height:auto;max-width:100%;max-height:calc(100vh - 96px);max-height:calc(100dvh - 96px);object-fit:contain;border-radius:10px;background:#0b0d12;box-shadow:0 24px 60px rgba(0,0,0,.42)}
.tbp-lb-cap{max-width:100%;color:#f1f5f9;font-size:12px;line-height:1.5;text-align:center;overflow-wrap:anywhere;word-break:break-word}

/* hover 仅作用于精细指针设备，触屏不粘滞。 */
@media (hover: hover) and (pointer: fine){
  .tbp-icon-btn:hover{background:var(--hover,rgba(120,127,140,.1));color:var(--ink,#1a2030);border-color:var(--line-strong,rgba(120,127,140,.24))}
  .tbp-thumb:hover{border-color:var(--accent,#4f63eb)}
  .tbp-shot-btn:hover .tbp-shot-img{opacity:.96}
  .tbp-err-toggle:hover{background:var(--hover,rgba(120,127,140,.08))}
  .tbp-lb-close:hover{background:rgba(30,35,48,.96)}
}

/* 四端窄屏适配 */
@media (max-width:520px){
  .tbp-root{gap:8px}
  .tbp-head{gap:6px}
  .tbp-addr{padding:6px 8px}
  .tbp-vp{padding:3px 7px;font-size:10.5px}
  .tbp-thumb{width:56px;height:40px}
  .tbp-err-body{max-height:min(36vh,260px)}
}
@media (max-width:360px){
  .tbp-thumb{width:50px;height:36px}
  .tbp-shot-cap{flex-wrap:wrap;gap:2px 8px}
  .tbp-page-title{font-size:12px}
}

@media (prefers-reduced-motion: reduce){
  .tbp-icon-btn,.tbp-thumb,.tbp-shot-btn,.tbp-err-toggle,.tbp-chevron,.tbp-lightbox,.tbp-lb-close{animation:none!important;transition:none!important}
}
`;

  function injectStyle() {
    if (styleEl || $id(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE_CSS;
    const parent = document.head || document.documentElement;
    if (parent && typeof parent.appendChild === 'function') parent.appendChild(style);
    styleEl = style;
  }

  // ============================================================
  // 数据规范化
  // ============================================================
  function normalizeViewport(viewport) {
    const src = viewport && typeof viewport === 'object' ? viewport : {};
    const width = Math.max(0, Math.floor(Number(src.width) || 0));
    const height = Math.max(0, Math.floor(Number(src.height) || 0));
    let label = src.label == null ? '' : String(src.label).trim().toLowerCase();
    if (label === 'tablet') label = 'ipad';
    else if (label === 'phone') label = 'mobile';
    if (!VIEWPORT_LABEL[label]) {
      label = width && width <= 480 ? 'mobile' : (width && width <= 1100 ? 'ipad' : 'desktop');
    }
    return { width, height, label };
  }

  function normalizeConsoleErrors(items) {
    if (!Array.isArray(items)) return [];
    const list = [];
    for (const raw of items) {
      if (typeof raw === 'string') {
        list.push({ level: 'error', message: raw, source: '', ts: '' });
        continue;
      }
      if (!raw || typeof raw !== 'object') continue;
      let level = raw.level == null ? 'error' : String(raw.level).trim().toLowerCase();
      if (level === 'warn') level = 'warning';
      if (level !== 'error' && level !== 'warning') continue;
      list.push({
        level,
        message: String(raw.message == null ? (raw.text == null ? '' : raw.text) : raw.message),
        source: String(raw.source == null ? '' : raw.source),
        ts: raw.ts == null ? '' : raw.ts,
      });
    }
    return list.slice(-MAX_CONSOLE);
  }

  function normalizeNetworkFailures(items) {
    if (!Array.isArray(items)) return [];
    const list = [];
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      let status = raw.status;
      if (status === '' || status == null) status = null;
      else {
        const num = Number(status);
        status = isFinite(num) ? Math.floor(num) : null;
      }
      list.push({
        url: String(raw.url == null ? '' : raw.url),
        method: String(raw.method == null ? '' : raw.method).toUpperCase(),
        status,
        error: String(raw.error == null ? '' : raw.error),
        ts: raw.ts == null ? '' : raw.ts,
      });
    }
    return list.slice(-MAX_NETWORK);
  }

  function normalizeSnapshot(raw, fallbackThreadId) {
    if (!raw || typeof raw !== 'object') return null;
    const threadId = String(raw.thread_id || fallbackThreadId || '');
    if (!threadId) return null;
    const rawCount = Number(raw.history_count);
    return {
      snapshot_id: raw.snapshot_id == null ? '' : String(raw.snapshot_id),
      thread_id: threadId,
      url: raw.url == null ? '' : String(raw.url),
      title: raw.title == null ? '' : String(raw.title),
      viewport: normalizeViewport(raw.viewport),
      image_url: raw.image_url == null ? '' : String(raw.image_url),
      thumb_url: raw.thumb_url == null ? '' : String(raw.thumb_url),
      created_at: raw.created_at == null ? 0 : raw.created_at,
      console_errors: normalizeConsoleErrors(raw.console_errors),
      network_failures: normalizeNetworkFailures(raw.network_failures),
      history_count: isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0,
    };
  }

  function ensureEntry(threadId) {
    let entry = state.threads[threadId];
    if (!entry) {
      entry = { latest: null, history: [], selectedId: '' };
      state.threads[threadId] = entry;
    }
    if (!Array.isArray(entry.history)) entry.history = [];
    return entry;
  }

  function hasActivity(threadId) {
    const tid = String(threadId == null ? '' : threadId);
    const entry = state.threads[tid];
    if (!entry || !entry.latest) return false;
    const snap = entry.latest;
    return Boolean(snap.snapshot_id || snap.url || snap.title || snap.image_url || snap.thumb_url
      || (snap.console_errors && snap.console_errors.length)
      || (snap.network_failures && snap.network_failures.length));
  }

  function currentSnapshot(tid) {
    const entry = state.threads[tid];
    if (!entry) return null;
    if (entry.selectedId) {
      for (const item of entry.history) {
        if (item && item.snapshot_id === entry.selectedId) return item;
      }
    }
    return entry.latest;
  }

  // ============================================================
  // 回调通知（通知右侧 Dock 显示/高亮观察窗红点）
  // ============================================================
  function emitUpdate(threadId, snapshot) {
    const payload = { thread_id: threadId, snapshot: snapshot || null, hasActivity: hasActivity(threadId) };
    for (const fn of updateListeners.slice()) {
      try { fn(payload); } catch (_) { /* 外部回调异常不影响面板渲染 */ }
    }
  }

  function onUpdate(fn) {
    if (typeof fn !== 'function') return function () {};
    if (updateListeners.indexOf(fn) === -1) updateListeners.push(fn);
    return function () { offUpdate(fn); };
  }

  function offUpdate(fn) {
    const idx = updateListeners.indexOf(fn);
    if (idx >= 0) updateListeners.splice(idx, 1);
  }

  // ============================================================
  // 网络请求
  // ============================================================
  async function loadThread(threadId) {
    const tid = String(threadId == null ? '' : threadId).trim();
    if (!tid) return null;
    let data = null;
    try {
      const res = await fetch('/api/browser-preview/' + encodeURIComponent(tid), {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 0));
      data = await res.json();
    } catch (_) {
      return null; // 拉取失败保留旧缓存，不打断主流程
    }
    const entry = ensureEntry(tid);
    const history = [];
    const seen = {};
    const push = (item) => {
      const snap = normalizeSnapshot(item, tid);
      if (!snap) return;
      const key = snap.snapshot_id || ('idx-' + history.length);
      if (seen[key]) return;
      seen[key] = true;
      history.push(snap);
    };
    if (data && data.latest) push(data.latest);
    if (data && Array.isArray(data.history)) {
      for (const item of data.history) push(item);
    }
    entry.history = history.slice(0, MAX_HISTORY);
    entry.latest = history[0] || null;
    entry.selectedId = entry.latest ? (entry.latest.snapshot_id || '') : '';
    if (entry.latest) {
      entry.latest.history_count = Math.max(Number(entry.latest.history_count) || 0, entry.history.length);
    }
    renderThread(tid);
    if (state.activeThreadId === tid) emitUpdate(tid, entry.latest);
    return { latest: entry.latest, history: entry.history.slice() };
  }

  async function clearThread(threadId) {
    const tid = String(threadId == null ? '' : threadId).trim();
    if (!tid) return false;
    let ok = false;
    try {
      const res = await fetch('/api/browser-preview/' + encodeURIComponent(tid), { method: 'DELETE' });
      ok = Boolean(res && res.ok);
    } catch (_) {
      ok = false;
    }
    delete state.threads[tid];
    delete state.consoleExpanded[tid];
    if (state.activeThreadId === tid && state.lightboxUrl) closeLightbox();
    renderThread(tid);
    emitUpdate(tid, null);
    return ok;
  }

  // ============================================================
  // WS 事件入口：仅接收 browser_preview_update
  // ============================================================
  function handleWsEvent(msg) {
    if (!msg || typeof msg !== 'object' || msg.type !== 'browser_preview_update') return false;
    const rawSnap = msg.snapshot;
    if (!rawSnap || typeof rawSnap !== 'object') return false;
    const fallbackTid = msg.thread_id == null ? '' : String(msg.thread_id);
    const snap = normalizeSnapshot(rawSnap, fallbackTid);
    if (!snap) return false;
    const tid = snap.thread_id;
    const entry = ensureEntry(tid);
    const history = [snap];
    for (const item of entry.history) {
      if (!item) continue;
      if (snap.snapshot_id && item.snapshot_id === snap.snapshot_id) continue;
      history.push(item);
    }
    entry.history = history.slice(0, MAX_HISTORY);
    entry.latest = snap;
    entry.selectedId = snap.snapshot_id || '';
    snap.history_count = Math.max(Number(snap.history_count) || 0, entry.history.length);
    // 仅当前活跃会话需要局部增量更新画面并通知 Dock。
    if (state.activeThreadId === tid || isMountedThread(tid)) {
      renderThread(tid);
      emitUpdate(tid, snap);
    }
    return true;
  }

  function isMountedThread(threadId) {
    return mounted.some((item) => item && item.threadId === threadId);
  }

  // ============================================================
  // 渲染（全部字符串插值严格过 esc）
  // ============================================================
  function renderEmptyHtml(tid) {
    return '<section class="tbp-root" data-thread-id="' + esc(tid) + '">'
      + '<div class="tbp-empty" role="status">'
      + '<span class="tbp-empty-icon" aria-hidden="true">' + ICON_GLOBE + '</span>'
      + '<b>暂无浏览器观察画面</b>'
      + '<p>智能体按需截图时会自动展示在此，不占用主对话空间。</p>'
      + '</div>'
      + '</section>';
  }

  function renderThumbs(entry, current) {
    const history = Array.isArray(entry.history) ? entry.history.slice(0, MAX_HISTORY) : [];
    if (!history.length) return '';
    return '<div class="tbp-thumbs" role="group" aria-label="历史快照">'
      + history.map((item, idx) => {
        if (!item) return '';
        const on = Boolean(current && item.snapshot_id && item.snapshot_id === current.snapshot_id);
        const src = safeMediaUrl(item.thumb_url) || safeMediaUrl(item.image_url);
        const label = fmtTime(item.created_at) || ('#' + (idx + 1));
        return '<button type="button" class="tbp-thumb' + (on ? ' is-on' : '') + '"'
          + ' data-tbp-action="select" data-tbp-snap="' + esc(item.snapshot_id || '') + '"'
          + ' title="' + esc(label) + '" aria-label="查看历史快照 ' + esc(label) + '"'
          + (on ? ' aria-current="true"' : '') + '>'
          + (src
            ? '<img src="' + esc(src) + '" alt="历史截图" loading="lazy" decoding="async">'
            : '<span class="tbp-thumb-ph" aria-hidden="true">' + ICON_IMAGE + '</span>')
          + '</button>';
      }).join('')
      + '</div>';
  }

  function renderErrorLists(consoleErrors, netFailures) {
    let out = '';
    if (consoleErrors.length) {
      out += '<div class="tbp-err-group">'
        + '<div class="tbp-err-group-title">Console 报错（最近 ' + consoleErrors.length + ' 条）</div>'
        + '<ul class="tbp-err-list">'
        + consoleErrors.map((item) => {
          const lv = item.level === 'warning' ? 'warning' : 'error';
          const lvLabel = lv === 'warning' ? 'warn' : 'error';
          const when = fmtTime(item.ts);
          return '<li class="tbp-err-row is-' + lv + '">'
            + '<div class="tbp-err-row-head">'
            + '<span class="tbp-lvl is-' + lv + '">' + lvLabel + '</span>'
            + (item.source ? '<span class="tbp-err-src">' + esc(item.source) + '</span>' : '')
            + (when ? '<span class="tbp-err-when">' + esc(when) + '</span>' : '')
            + '</div>'
            + '<div class="tbp-err-msg">' + esc(item.message) + '</div>'
            + '</li>';
        }).join('')
        + '</ul></div>';
    }
    if (netFailures.length) {
      out += '<div class="tbp-err-group">'
        + '<div class="tbp-err-group-title">失败网络请求（最近 ' + netFailures.length + ' 条）</div>'
        + '<ul class="tbp-err-list">'
        + netFailures.map((item) => {
          const status = item.status == null ? 'ERR' : String(item.status);
          const when = fmtTime(item.ts);
          return '<li class="tbp-net-row">'
            + '<div class="tbp-net-head">'
            + '<span class="tbp-net-method">' + esc(item.method || 'GET') + '</span>'
            + '<span class="tbp-net-status">' + esc(status) + '</span>'
            + (when ? '<span class="tbp-net-when">' + esc(when) + '</span>' : '')
            + '</div>'
            + '<div class="tbp-net-url">' + esc(item.url) + '</div>'
            + (item.error ? '<div class="tbp-net-error">' + esc(item.error) + '</div>' : '')
            + '</li>';
        }).join('')
        + '</ul></div>';
    }
    return out;
  }

  function renderHtml(threadId) {
    const tid = String(threadId == null ? '' : threadId);
    const snap = currentSnapshot(tid);
    if (!snap) return renderEmptyHtml(tid);
    const entry = state.threads[tid] || { latest: snap, history: [snap], selectedId: snap.snapshot_id || '' };
    const viewport = normalizeViewport(snap.viewport);
    const vpLabel = VIEWPORT_LABEL[viewport.label] || '桌面';
    const dims = viewport.width > 0 && viewport.height > 0
      ? ' ' + viewport.width + '×' + viewport.height : '';
    const urlText = snap.url || 'about:blank';
    const captionText = snap.title || snap.url || '未命名页面';
    const shotUrl = safeMediaUrl(snap.image_url) || safeMediaUrl(snap.thumb_url);
    const shotAlt = snap.title
      ? ('页面截图：' + snap.title)
      : (snap.url ? ('页面截图：' + snap.url) : '页面截图');
    const timeText = fmtTime(snap.created_at);
    const consoleErrors = normalizeConsoleErrors(snap.console_errors);
    const netFailures = normalizeNetworkFailures(snap.network_failures);
    const totalErrors = consoleErrors.length + netFailures.length;
    const expanded = Boolean(state.consoleExpanded[tid]);

    let badges = '';
    if (consoleErrors.length) {
      badges += '<span class="tbp-badge is-err">Console ' + consoleErrors.length + '</span>';
    }
    if (netFailures.length) {
      badges += '<span class="tbp-badge is-err">Network ' + netFailures.length + '</span>';
    }
    if (!badges) badges = '<span class="tbp-badge is-ok">无报错</span>';

    let html = '<section class="tbp-root" data-thread-id="' + esc(tid) + '">'
      + '<div class="tbp-head">'
      + '<div class="tbp-head-main">'
      + '<div class="tbp-addr" title="' + esc(urlText) + '">'
      + '<span class="tbp-addr-icon" aria-hidden="true">' + ICON_GLOBE + '</span>'
      + '<span class="tbp-url">' + esc(urlText) + '</span>'
      + '</div>'
      + (snap.title
        ? '<div class="tbp-page-title" title="' + esc(snap.title) + '">' + esc(snap.title) + '</div>'
        : '')
      + '</div>'
      + '<div class="tbp-meta">'
      + '<span class="tbp-vp" title="当前视口">' + ICON_MONITOR
      + '<span>' + esc(vpLabel) + esc(dims) + '</span></span>'
      + '<button type="button" class="tbp-icon-btn" data-tbp-action="clear" title="清除观察记录" aria-label="清除观察记录">'
      + ICON_TRASH + '</button>'
      + '</div>'
      + '</div>'
      + renderThumbs(entry, snap)
      + '<figure class="tbp-shot-card">'
      + (shotUrl
        ? '<button type="button" class="tbp-shot-btn" data-tbp-action="zoom"'
          + ' data-tbp-url="' + esc(shotUrl) + '" data-tbp-caption="' + esc(captionText) + '"'
          + ' title="点击放大查看" aria-label="点击放大查看页面截图">'
          + '<img class="tbp-shot-img" src="' + esc(shotUrl) + '" alt="' + esc(shotAlt) + '"'
          + ' loading="lazy" decoding="async">'
          + '<span class="tbp-zoom-tip" aria-hidden="true">' + ICON_EXPAND + '点击放大</span>'
          + '</button>'
        : '<div class="tbp-shot-empty">该快照暂无可展示的截图</div>')
      + '<figcaption class="tbp-shot-cap">'
      + '<span class="tbp-shot-name">' + esc(captionText) + '</span>'
      + (timeText ? '<time class="tbp-shot-time">' + esc(timeText) + '</time>' : '')
      + '</figcaption></figure>'
      + '<section class="tbp-errors">'
      + '<button type="button" class="tbp-err-toggle" data-tbp-action="toggle-errors"'
      + ' aria-expanded="' + (expanded ? 'true' : 'false') + '">'
      + '<span class="tbp-err-title">Console / Network</span>'
      + badges
      + '<span class="tbp-chevron' + (expanded ? ' is-open' : '') + '" aria-hidden="true">' + ICON_CHEVRON + '</span>'
      + '</button>'
      + (expanded
        ? '<div class="tbp-err-body">'
          + (totalErrors === 0
            ? '<div class="tbp-err-none">当前没有 Console 报错或失败的网络请求</div>'
            : renderErrorLists(consoleErrors, netFailures))
          + '</div>'
        : '')
      + '</section>'
      + '</section>';
    return html;
  }

  // ============================================================
  // 挂载与局部重绘
  // ============================================================
  function renderThread(threadId) {
    const tid = String(threadId == null ? '' : threadId);
    for (const item of mounted) {
      if (!item || item.threadId !== tid || !item.el) continue;
      if (item.el.isConnected === false) continue;
      item.el.innerHTML = renderHtml(tid);
    }
  }

  function findThreadId(el, fallback) {
    let node = el;
    let guard = 0;
    while (node && guard < 8) {
      if (node.dataset && node.dataset.threadId) return node.dataset.threadId;
      node = node.parentElement || null;
      guard++;
    }
    return fallback || state.activeThreadId || '';
  }

  function onContainerClick(e) {
    const target = e && e.target;
    if (!target || typeof target.closest !== 'function') return;
    const btn = target.closest('[data-tbp-action]');
    if (!btn || !btn.dataset) return;
    const action = btn.dataset.tbpAction || '';
    const tid = findThreadId(btn, state.activeThreadId);
    switch (action) {
      case 'select': {
        if (!tid) break;
        const entry = ensureEntry(tid);
        const snapId = btn.dataset.tbpSnap || '';
        if (snapId && entry.history.some((item) => item && item.snapshot_id === snapId)) {
          entry.selectedId = snapId;
          renderThread(tid);
        }
        break;
      }
      case 'toggle-errors': {
        if (!tid) break;
        state.consoleExpanded[tid] = !state.consoleExpanded[tid];
        renderThread(tid);
        break;
      }
      case 'zoom': {
        if (btn.dataset.tbpUrl) openLightbox(btn.dataset.tbpUrl, btn.dataset.tbpCaption || '');
        break;
      }
      case 'clear': {
        if (tid) clearThread(tid);
        break;
      }
      default: break;
    }
  }

  function bindContainer(containerEl) {
    if (!containerEl || typeof containerEl.addEventListener !== 'function') return;
    if (boundContainers.has(containerEl)) return;
    boundContainers.add(containerEl);
    containerEl.addEventListener('click', onContainerClick);
  }

  function mount(containerEl, threadId) {
    if (!containerEl || threadId == null) return false;
    const tid = String(threadId).trim();
    if (!tid) return false;
    init();
    const found = mounted.find((item) => item.el === containerEl);
    if (found) found.threadId = tid;
    else mounted.push({ el: containerEl, threadId: tid });
    state.activeThreadId = tid;
    bindContainer(containerEl);
    containerEl.innerHTML = renderHtml(tid);
    return true;
  }

  // ============================================================
  // 全屏灯箱：关闭按钮 / 点遮罩 / Esc 均可关闭，退场首帧 pointer-events:none
  // ============================================================
  function ensureLightbox() {
    if (lightboxEl) return lightboxEl;
    const el = document.createElement('div');
    el.id = LIGHTBOX_ID;
    el.className = 'tbp-lightbox';
    el.hidden = true;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', '截图放大预览');
    el.innerHTML = '<button type="button" class="tbp-lb-close" data-tbp-action="close-lightbox"'
      + ' aria-label="关闭预览" title="关闭 (Esc)">' + ICON_CLOSE + '</button>'
      + '<figure class="tbp-lb-figure">'
      + '<img class="tbp-lb-img" alt="">'
      + '<figcaption class="tbp-lb-cap"></figcaption>'
      + '</figure>';
    el.addEventListener('click', (e) => {
      const target = e && e.target;
      if (target === el) { closeLightbox(); return; } // 点遮罩关闭
      if (target && typeof target.closest === 'function') {
        const btn = target.closest('[data-tbp-action]');
        if (btn && btn.dataset && btn.dataset.tbpAction === 'close-lightbox') closeLightbox();
      }
    });
    if (typeof el.querySelector === 'function') {
      lbImgEl = el.querySelector('.tbp-lb-img');
      lbCapEl = el.querySelector('.tbp-lb-cap');
    }
    const parent = document.body || document.documentElement;
    if (parent && typeof parent.appendChild === 'function') parent.appendChild(el);
    lightboxEl = el;
    return el;
  }

  function openLightbox(imageUrl, caption) {
    const safe = safeMediaUrl(imageUrl);
    if (!safe) return false;
    init(); // 确保 Esc 关闭监听已绑定
    const el = ensureLightbox();
    if (lightboxTimer) { clearTimeout(lightboxTimer); lightboxTimer = 0; }
    state.lightboxUrl = safe;
    state.lightboxCaption = String(caption == null ? '' : caption);
    el.hidden = false;
    if (el.style) el.style.pointerEvents = '';
    if (el.classList && el.classList.remove) el.classList.remove('is-leaving');
    if (lbImgEl) {
      lbImgEl.src = safe;
      lbImgEl.alt = state.lightboxCaption || '页面截图';
    }
    if (lbCapEl) lbCapEl.textContent = state.lightboxCaption;
    return true;
  }

  function closeLightbox() {
    const el = lightboxEl;
    if (!state.lightboxUrl && (!el || el.hidden)) return false;
    state.lightboxUrl = '';
    state.lightboxCaption = '';
    if (el && !el.hidden) {
      // 退场首帧立即关闭命中，防止快速连点落到正在淡出的遮罩上。
      if (el.style) el.style.pointerEvents = 'none';
      if (el.classList && el.classList.add) el.classList.add('is-leaving');
      if (lightboxTimer) clearTimeout(lightboxTimer);
      lightboxTimer = setTimeout(() => {
        lightboxTimer = 0;
        if (state.lightboxUrl) return; // 期间已重新打开则不隐藏
        el.hidden = true;
        if (el.style) el.style.pointerEvents = '';
        if (el.classList && el.classList.remove) el.classList.remove('is-leaving');
      }, LIGHTBOX_LEAVE_MS);
    }
    return true;
  }

  function onKeyDown(e) {
    if (!e || e.key !== 'Escape') return;
    if (!state.lightboxUrl) return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    closeLightbox();
  }

  // ============================================================
  // 生命周期
  // ============================================================
  function init() {
    if (state.destroyed) return window.TailAIBrowserPreview;
    injectStyle();
    if (!keydownBound && typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', onKeyDown, true);
      keydownBound = true;
    }
    state.ready = true;
    return window.TailAIBrowserPreview;
  }

  function destroy() {
    state.destroyed = true;
    state.ready = false;
    if (keydownBound && typeof document.removeEventListener === 'function') {
      document.removeEventListener('keydown', onKeyDown, true);
      keydownBound = false;
    }
    if (lightboxTimer) { clearTimeout(lightboxTimer); lightboxTimer = 0; }
    if (lightboxEl && lightboxEl.parentNode && typeof lightboxEl.parentNode.removeChild === 'function') {
      lightboxEl.parentNode.removeChild(lightboxEl);
    }
    if (styleEl && styleEl.parentNode && typeof styleEl.parentNode.removeChild === 'function') {
      styleEl.parentNode.removeChild(styleEl);
    }
    lightboxEl = null;
    lbImgEl = null;
    lbCapEl = null;
    styleEl = null;
    mounted.length = 0;
    updateListeners.length = 0;
  }

  // ---------- 导出 ----------
  window.TailAIBrowserPreview = {
    __browserPreviewReady: true,
    state,
    init,
    loadThread,
    handleWsEvent,
    hasActivity,
    mount,
    renderHtml,
    openLightbox,
    closeLightbox,
    clearThread,
    onUpdate,
    offUpdate,
    destroy,
  };
  return window.TailAIBrowserPreview;
})();
