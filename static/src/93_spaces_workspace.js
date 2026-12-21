/**
 * 93_spaces_workspace.js
 * 动态项目空间（类 Meta Muse Spaces）：主区覆盖式 Spaces 视图。
 * 范式沿用：
 *  - 86_multi_chat_board.js：把浮层 section 挂进 #mainStage，hidden 切换显隐，WS 增量只刷新命中面板；
 *  - 91_wait_relay.js：样式自注入（<style id>），顶栏按钮自挂载，init 幂等防重入。
 * 后端契约（已核对 modules/agent_os_routes.py 组 3 与 modules/spaces_core.py 真实实现）：
 *   GET  /api/spaces                       -> {ok, items:[space+card_count/thread_count/pending_approvals], meta}
 *   POST /api/spaces                       -> {ok, space, cards}；入参 name/goal/icon/color_token/description/
 *                                             workspace_dir/default_engine/default_model/auto_cards（默认 true）
 *   GET  /api/spaces/{id}                  -> {ok, detail:{space, cards, threads, memories, triggers, pending_approvals}}
 *   PATCH/DELETE /api/spaces/{id}          -> {ok, space} / {ok, deleted}
 *   POST /api/spaces/{id}/cards            -> 入参 {title, card_type, data:{...}}，返回 {ok, card}
 *   PATCH/DELETE /api/spaces/{id}/cards/{cid} -> PATCH 入参 title/subtitle/pinned/sort_order/data 等，返回 {ok, card}
 *   POST /api/spaces/{id}/cards/{cid}/checklist-toggle -> 入参 {item_id, done}，返回 {ok, card}
 *   POST/DELETE /api/spaces/{id}/threads/{tid} -> {ok, bound} / {ok, unbound}
 * 卡片存储结构：{id, space_id, card_type, title, data:{...}}；前端经 normalizeCard 归一化为扁平渲染结构，
 * 并向后兼容旧扁平载荷（WS 局部增量差异兜底）。
 * 错误口径：FastAPI HTTPException 返回 {"detail": "..."}；apiCall 非 2xx 一律抛错，绝不静默吞错。
 * WS 事件：space_card_update / action_approval_update / event_trigger_update（打开态局部刷新）。
 * 安全约定：全部用户内容经 escapeHtml 后再拼 HTML；绝不使用 backdrop-filter 与彩色 Emoji。
 */
(() => {
  'use strict';

  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.TailAISpacesWorkspace && window.TailAISpacesWorkspace.__spacesReady) return;

  /* ==================== 常量 ==================== */

  const VIEW_ID = 'tailaiSpacesView';
  const STYLE_ID = 'spws-style';
  const TOPBTN_ID = 'spwsTopBtn';
  const STORE_KEY = 'tailai_spaces_v1';
  const CARD_TYPES = ['status', 'metrics', 'checklist', 'feed', 'digest', 'web_watch'];
  const CARD_TYPE_LABELS = {
    status: '状态总览', metrics: '指标翻牌', checklist: '待办清单',
    feed: '最新动态', digest: '进展摘要', web_watch: '网页监控'
  };
  const WS_TYPES = ['space_card_update', 'action_approval_update', 'event_trigger_update'];
  const DEBOUNCE_MS = 180;

  /* ==================== 宿主防御工具 ==================== */

  const hostState = () => (typeof state !== 'undefined' && state ? state : null);
  const hostToast = (msg) => {
    if (typeof showToast === 'function') { try { showToast(msg); } catch (err) {} }
  };
  // 宿主会话跳转：先切会话再关 Spaces，回到原对话区
  const hostJump = (id) => {
    if (typeof selectThread === 'function') { try { selectThread(id); return true; } catch (err) {} }
    return false;
  };

  // 严格 HTML 转义：卡片、列表、弹窗里的所有用户内容必须走这里
  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // 网络请求：优先宿主 apiFetch（带鉴权），否则原生 fetch 兜底
  function resolveFetch() {
    if (typeof apiFetch === 'function') {
      return (url, opt) => apiFetch(url, opt);
    }
    if (typeof fetch === 'function') return (url, opt) => fetch(url, opt);
    return null;
  }

  // 加固版 apiCall：非 2xx 一律抛出后端 detail / error（如 HTTP 404 {"detail":"Not Found"}），
  // 响应体安全解析 JSON / 文本，绝不静默吞错导致面板卡在空白态无法恢复。
  async function apiCall(url, opt) {
    const fn = resolveFetch();
    if (!fn) throw new Error('fetch 不可用');
    const res = await fn(url, opt);
    // 宿主 apiFetch 直接返回已解析对象：ok===false 时同样抛错
    if (!res || typeof res.json !== 'function') {
      const data = res || {};
      if (data && data.ok === false) {
        throw new Error(String(data.detail || data.error || '请求失败'));
      }
      return data;
    }
    // 原生 fetch 兜底：必须检查 res.ok
    if (!res.ok) {
      let detail = '';
      try {
        const text = await res.text();
        if (text) {
          try {
            const parsed = JSON.parse(text);
            detail = String((parsed && (parsed.detail || parsed.error)) || text);
          } catch (parseErr) {
            detail = String(text);
          }
        }
      } catch (readErr) {
        // 响应体不可读时退回状态码口径
      }
      throw new Error(detail.slice(0, 300) || ('HTTP ' + res.status));
    }
    // 2xx：安全解析 JSON / 文本
    let data = {};
    try {
      const text = await res.text();
      if (text) data = JSON.parse(text);
    } catch (err) {
      throw new Error('响应不是有效 JSON：' + (err && err.message ? err.message : ''));
    }
    if (data && data.ok === false) {
      throw new Error(String(data.detail || data.error || '请求失败'));
    }
    if (data && data.error) throw new Error(String(data.error));
    return data || {};
  }

  const post = (url, body) => apiCall(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  const patch = (url, body) => apiCall(url, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  const del = (url) => apiCall(url, { method: 'DELETE' });

  // 秒级时间戳 -> "MM-DD HH:mm"；无效输入原样返回
  function fmtTime(sec) {
    if (sec == null || sec === '') return '';
    const n = Number(sec);
    if (!isFinite(n) || n <= 0) return String(sec);
    const d = new Date(n * 1000);
    const p = (x) => String(x).padStart(2, '0');
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function svgIcon(name, size) {
    const s = Number(size) || 16;
    const bodies = {
      spaces: '<rect x="3.5" y="3.5" width="7" height="7" rx="2"/><rect x="13.5" y="3.5" width="7" height="7" rx="2"/><rect x="3.5" y="13.5" width="7" height="7" rx="2"/><rect x="13.5" y="13.5" width="7" height="7" rx="2"/>',
      plus: '<path d="M12 5.5v13M5.5 12h13"/>',
      back: '<path d="M14.5 5.5L8 12l6.5 6.5"/>',
      chat: '<path d="M4.5 6.5h15v9h-8l-4 3.5v-3.5h-3z"/>',
      memory: '<path d="M12 4.5a5.5 5.5 0 0 1 5.5 5.5c0 4-3 4.6-3 7.5h-5c0-2.9-3-3.5-3-7.5A5.5 5.5 0 0 1 12 4.5z"/><path d="M10 20.5h4"/>',
      trigger: '<path d="M13 3.5L6 13.5h5l-1 7 7-10h-5z"/>',
      shield: '<path d="M12 3.5l7 2.5v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9v-6z"/>',
      dir: '<path d="M4 7.5h6l1.5 2H20v9H4z"/><path d="M4 7.5V6h5l1.5 1.5"/>',
      edit: '<path d="M5 19l2.5-1 10-10-1.5-1.5-10 10z"/>',
      trash: '<path d="M5.5 7.5h13M9.5 7.5V5.5h5v2M7 7.5l1 12h8l1-12"/>',
      link: '<path d="M10.5 13.5l3-3M8 11l-2.5 2.5a3 3 0 0 0 4 4L12 15M13 8l2.5-2.5a3 3 0 0 1 4 4L17 12"/>',
      eye: '<path d="M3.5 12s3-5.5 8.5-5.5S20.5 12 20.5 12s-3 5.5-8.5 5.5S3.5 12 3.5 12z"/><circle cx="12" cy="12" r="2.4"/>',
      check: '<path d="M5 12.5l4.5 4.5L19 7"/>'
    };
    return '<svg viewBox="0 0 24 24" width="' + s + '" height="' + s + '" fill="none" stroke="currentColor" ' +
      'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
      (bodies[name] || '') + '</svg>';
  }

  /* ==================== 卡片归一化 ==================== */

  // 后端存储 {id, card_type, title, data:{...}} -> 渲染扁平结构；
  // 兼容旧扁平载荷（WS 局部增量可能仍是 {id, type, ...}），避免字段缺失渲染空白。
  function normalizeCard(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = raw.id != null ? String(raw.id) : '';
    if (!id) return null;
    const type = String(raw.card_type || raw.type || 'status');
    const known = CARD_TYPES.includes(type) ? type : 'status';
    const data = raw.data && typeof raw.data === 'object' ? raw.data : {};
    const flat = { id: id, type: known, title: raw.title != null ? String(raw.title) : '' };
    if (known === 'status') {
      flat.status = raw.status != null ? raw.status : data.state;
      flat.summary = raw.summary != null ? raw.summary : data.summary;
      flat.next_hint = raw.next_hint != null ? raw.next_hint : data.next_step;
    } else if (known === 'metrics') {
      flat.metricsItems = Array.isArray(data.items) ? data.items : [];
      if (raw.value != null) { flat.value = raw.value; flat.unit = raw.unit; flat.trend = raw.trend; }
    } else if (known === 'checklist') {
      flat.items = Array.isArray(raw.items) && raw.items.length ? raw.items
        : (Array.isArray(data.items) ? data.items : []);
    } else if (known === 'feed') {
      if (Array.isArray(raw.entries)) {
        flat.entries = raw.entries;
      } else {
        flat.entries = (Array.isArray(data.items) ? data.items : []).map((it) => ({
          text: it && it.title != null ? String(it.title) : '',
          detail: it && it.detail != null ? String(it.detail) : '',
          level: it && it.level ? String(it.level) : 'info',
          timeText: it && it.time != null ? String(it.time) : ''
        }));
      }
    } else if (known === 'digest') {
      flat.points = Array.isArray(raw.points) ? raw.points
        : (Array.isArray(data.highlights) ? data.highlights : []);
      flat.digestSummary = data.summary != null ? String(data.summary) : '';
    } else {
      flat.url = raw.url != null ? raw.url : data.url;
      flat.state = raw.state != null ? raw.state : data.status;
      flat.last_changed = raw.last_changed != null ? raw.last_changed : data.last_change;
      flat.diff = raw.diff != null ? raw.diff : data.excerpt;
    }
    return flat;
  }

  /* ==================== 自注入样式（仅 opacity/transform 过渡，禁 backdrop-filter） ==================== */

  const CSS = [
    '/* 93_spaces_workspace 自注入样式：变量全部取自 app.css 主题 token */',
    /* 顶部让位 .floating-header：JS 实测头部高度写入 --spws-top，CSS 提供四端兜底值与 1px 分隔线 */
    '#' + VIEW_ID + '{position:absolute;top:var(--spws-top,calc(54px + env(safe-area-inset-top,0px)));left:0;right:0;bottom:0;',
    'z-index:46;background:var(--bg,#f6f7fa);border-top:1px solid var(--line,rgba(15,23,42,.08));',
    'opacity:0;transform:translateY(14px) scale(.992);transition:opacity .26s ease,transform .26s ease;',
    'will-change:opacity,transform;pointer-events:none;display:flex;flex-direction:column;overflow:hidden}',
    '#' + VIEW_ID + '.is-open{opacity:1;transform:none;pointer-events:auto}',
    /* 空间打开时隐藏对话区悬浮停靠条，避免其 fixed/z-index:70 压住头部右上角返回按钮；关闭即恢复 */
    'body:has(#' + VIEW_ID + '.is-open) #rightDockTabs{display:none!important}',
    '#' + VIEW_ID + '[hidden]{display:none!important}',
    '.spws-shell{flex:1;min-height:0;display:flex;overflow:hidden}',
    '.spws-side{width:240px;flex:none;border-right:1px solid var(--line,rgba(15,23,42,.08));display:flex;flex-direction:column;min-height:0;background:var(--surface-soft,#f3f5f9)}',
    '.spws-side-head{padding:12px 14px 8px;font-size:12px;font-weight:600;color:var(--ink-3,#667085);display:flex;align-items:center;gap:8px}',
    '.spws-side-list{flex:1;overflow-y:auto;padding:4px 8px;display:flex;flex-direction:column;gap:4px}',
    '.spws-side-item{display:flex;flex-direction:column;gap:2px;padding:9px 10px;border-radius:10px;border:1px solid transparent;cursor:pointer;background:none;text-align:left;font:inherit;color:var(--ink,#141824)}',
    '.spws-side-item:hover{background:var(--hover,rgba(15,23,42,.045))}',
    '.spws-side-item.is-active{background:var(--accent-soft,rgba(79,99,235,.1));border-color:var(--line-strong,rgba(15,23,42,.14))}',
    '.spws-side-name{font-size:13px;font-weight:600;display:flex;align-items:center;gap:6px;min-width:0}',
    '.spws-side-goal{font-size:11px;color:var(--ink-3,#667085);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.spws-side-err{display:flex;flex-direction:column;gap:8px;padding:10px 4px}',
    '.spws-side-err .spws-info-empty{color:var(--err,#d94862)}',
    '.spws-side-err .spws-btn{justify-content:center}',
    '.spws-side-foot{padding:10px;border-top:1px solid var(--line,rgba(15,23,42,.08))}',
    '.spws-main{flex:1;min-width:0;display:flex;flex-direction:column;overflow:hidden}',
    '.spws-head{flex:none;padding:10px 16px;border-bottom:1px solid var(--line,rgba(15,23,42,.08));display:flex;align-items:center;gap:10px;flex-wrap:wrap;background:var(--surface,#fff)}',
    '.spws-head-ic{width:30px;height:30px;border-radius:9px;background:var(--accent-soft,rgba(79,99,235,.1));color:var(--accent,#4f63eb);display:flex;align-items:center;justify-content:center;flex:none}',
    '.spws-head-name{font-size:15px;font-weight:700;color:var(--ink,#141824);display:flex;align-items:center;gap:8px;min-width:0}',
    '.spws-head-goal{font-size:12px;color:var(--ink-3,#667085);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:420px}',
    '.spws-dir-badge{font-size:11px;padding:2px 7px;border-radius:999px;background:var(--surface-soft,#f3f5f9);border:1px solid var(--line,rgba(15,23,42,.08));color:var(--ink-2,#475467);font-family:ui-monospace,monospace;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.spws-head-acts{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-left:auto}',
    '.spws-btn{display:inline-flex;align-items:center;gap:5px;padding:5px 10px;border-radius:8px;border:1px solid var(--line-strong,rgba(15,23,42,.14));background:var(--surface,#fff);color:var(--ink-2,#475467);font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap}',
    '.spws-btn:hover{background:var(--hover,rgba(15,23,42,.045));color:var(--ink,#141824)}',
    /* 返回对话：关闭按钮醒目态（描边 + 淡底），任何状态都保证可见可点 */
    '.spws-btn.is-back{color:var(--accent,#4f63eb);border-color:rgba(79,99,235,.4);background:var(--accent-soft,rgba(79,99,235,.08));font-weight:600}',
    '.spws-btn.is-primary{background:var(--accent,#4f63eb);border-color:var(--accent,#4f63eb);color:#fff}',
    '.spws-btn.is-primary:hover{opacity:.9;background:var(--accent,#4f63eb)}',
    '.spws-approve-badge{display:inline-flex;align-items:center;gap:5px;padding:5px 10px;border-radius:999px;border:1px solid var(--warn,#d48216);color:var(--warn,#d48216);background:transparent;font-size:12px;font-weight:600;cursor:pointer}',
    '.spws-approve-badge[hidden]{display:none!important}',
    '.spws-body{flex:1;min-height:0;overflow-y:auto;padding:14px 16px 84px}',
    '.spws-strip{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:14px}',
    '.spws-info{border:1px solid var(--line,rgba(15,23,42,.08));border-radius:12px;background:var(--surface,#fff);box-shadow:var(--card-shadow,none);padding:10px 12px;min-width:0}',
    '.spws-info.is-flash{outline:2px solid var(--accent,#4f63eb);outline-offset:2px}',
    '.spws-info h4{margin:0 0 8px;font-size:12px;color:var(--ink-3,#667085);display:flex;align-items:center;gap:6px}',
    '.spws-info-row{display:flex;align-items:center;gap:8px;padding:6px 4px;border-radius:8px;font-size:12px;color:var(--ink-2,#475467);min-width:0}',
    '.spws-info-row:hover{background:var(--hover,rgba(15,23,42,.045))}',
    '.spws-info-row .spws-row-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;color:var(--ink,#141824)}',
    '.spws-info-empty{font-size:12px;color:var(--ink-3,#667085);padding:6px 4px}',
    '.spws-mini-btn{flex:none;display:inline-flex;align-items:center;padding:3px 8px;border-radius:7px;border:1px solid var(--line,rgba(15,23,42,.08));background:none;color:var(--ink-3,#667085);font-size:11px;cursor:pointer}',
    '.spws-mini-btn:hover{color:var(--ink,#141824);background:var(--hover,rgba(15,23,42,.045))}',
    '.spws-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,290px),1fr));gap:12px}',
    '.spws-card{border:1px solid var(--line,rgba(15,23,42,.08));border-radius:14px;background:var(--surface,#fff);box-shadow:var(--card-shadow,none);padding:12px 14px;display:flex;flex-direction:column;gap:8px;min-width:0;position:relative}',
    '.spws-card-top{display:flex;align-items:center;gap:8px}',
    '.spws-card-type{font-size:10px;font-weight:700;letter-spacing:.06em;padding:2px 7px;border-radius:999px;background:var(--surface-soft,#f3f5f9);color:var(--ink-3,#667085);flex:none}',
    '.spws-card-title{flex:1;min-width:0;font-size:13px;font-weight:600;color:var(--ink,#141824);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.spws-card-acts{flex:none;display:flex;gap:2px}',
    '.spws-icon-btn{display:inline-flex;padding:4px;border-radius:7px;border:none;background:none;color:var(--ink-3,#667085);cursor:pointer}',
    '.spws-icon-btn:hover{background:var(--hover,rgba(15,23,42,.045));color:var(--ink,#141824)}',
    '.spws-pill{display:inline-flex;align-items:center;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:600}',
    '.spws-pill.is-ok{background:rgba(19,150,107,.12);color:var(--ok,#13966b)}',
    '.spws-pill.is-warn{background:rgba(212,130,22,.13);color:var(--warn,#d48216)}',
    '.spws-pill.is-err{background:rgba(217,72,98,.12);color:var(--err,#d94862)}',
    '.spws-pill.is-info{background:var(--accent-soft,rgba(79,99,235,.1));color:var(--accent,#4f63eb)}',
    '.spws-summary{font-size:12px;color:var(--ink-2,#475467);line-height:1.55;margin:0}',
    '.spws-next-hint{font-size:12px;color:var(--accent,#4f63eb);display:flex;gap:6px;align-items:flex-start;margin:0}',
    '.spws-metric-row{display:flex;align-items:baseline;gap:6px}',
    '.spws-metric-label{flex:none;max-width:42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--ink-3,#667085)}',
    '.spws-metric-value{font-size:26px;font-weight:700;color:var(--ink,#141824);font-variant-numeric:tabular-nums;font-feature-settings:"tnum";letter-spacing:-.01em}',
    '.spws-metric-unit{font-size:12px;color:var(--ink-3,#667085)}',
    '.spws-trend{margin-left:auto;font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;padding:2px 8px;border-radius:999px}',
    '.spws-trend.is-up{color:var(--ok,#13966b);background:rgba(19,150,107,.12)}',
    '.spws-trend.is-down{color:var(--err,#d94862);background:rgba(217,72,98,.12)}',
    '.spws-check-list{display:flex;flex-direction:column;gap:4px}',
    '.spws-check-item{display:flex;align-items:flex-start;gap:9px;padding:5px 6px;border-radius:8px;cursor:pointer;border:none;background:none;font:inherit;text-align:left;width:100%;color:var(--ink-2,#475467)}',
    '.spws-check-item:hover{background:var(--hover,rgba(15,23,42,.045))}',
    '.spws-check-box{flex:none;width:16px;height:16px;margin-top:1px;border-radius:5px;border:1.6px solid var(--line-strong,rgba(15,23,42,.14));display:flex;align-items:center;justify-content:center;color:#fff;transition:background .15s ease,border-color .15s ease}',
    '.spws-check-item.is-done .spws-check-box{background:var(--accent,#4f63eb);border-color:var(--accent,#4f63eb)}',
    '.spws-check-item.is-done .spws-check-text{color:var(--ink-3,#667085);text-decoration:line-through}',
    '.spws-check-text{font-size:12.5px;line-height:1.45;min-width:0}',
    '.spws-feed{display:flex;flex-direction:column;gap:0;position:relative;padding-left:6px}',
    '.spws-feed-item{display:flex;gap:10px;align-items:flex-start;position:relative;padding:4px 0 4px 4px}',
    '.spws-feed-item::before{content:"";position:absolute;left:8px;top:22px;bottom:-6px;width:1px;background:var(--line,rgba(15,23,42,.08))}',
    '.spws-feed-item:last-child::before{display:none}',
    '.spws-feed-dot{flex:none;width:8px;height:8px;border-radius:50%;margin-top:5px;position:relative;z-index:1}',
    '.spws-feed-dot.is-ok{background:var(--ok,#13966b)}.spws-feed-dot.is-warn{background:var(--warn,#d48216)}',
    '.spws-feed-dot.is-err{background:var(--err,#d94862)}.spws-feed-dot.is-info{background:var(--accent,#4f63eb)}',
    '.spws-feed-time{flex:none;font-size:11px;color:var(--ink-3,#667085);font-variant-numeric:tabular-nums;margin-top:3px;width:64px}',
    '.spws-feed-text{flex:1;font-size:12.5px;color:var(--ink-2,#475467);line-height:1.5;min-width:0}',
    '.spws-points{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px}',
    '.spws-points li{font-size:12.5px;color:var(--ink-2,#475467);line-height:1.5}',
    '.spws-url{font-size:11.5px;color:var(--accent,#4f63eb);word-break:break-all;font-family:ui-monospace,monospace}',
    '.spws-diff{margin:0;font-size:11.5px;color:var(--ink-2,#475467);background:var(--code-bg,#f4f6fb);border:1px solid var(--code-border,rgba(15,23,42,.09));border-radius:8px;padding:8px 10px;white-space:pre-wrap;word-break:break-word;max-height:96px;overflow-y:auto;font-family:ui-monospace,monospace;line-height:1.5}',
    '.spws-last-changed{font-size:11px;color:var(--ink-3,#667085);font-variant-numeric:tabular-nums}',
    '.spws-empty{display:flex;flex-direction:column;align-items:center;gap:10px;padding:56px 16px;color:var(--ink-3,#667085);font-size:13px}',
    '.spws-empty-ic{color:var(--ink-3,#667085);opacity:.7}',
    /* 报错态：醒目红字 + 可恢复的重试按钮 */
    '.spws-empty.is-error{color:var(--err,#d94862)}',
    '.spws-empty.is-error .spws-btn{color:var(--ink,#141824)}',
    '.spws-onboarding{width:min(100%,460px);display:flex;flex-direction:column;align-items:center;gap:12px;padding:32px 28px;border:1px solid var(--line,rgba(15,23,42,.08));border-radius:18px;background:var(--surface,#fff);box-shadow:var(--card-shadow,none);text-align:center;box-sizing:border-box}',
    '.spws-onboarding-ic{display:grid;place-items:center;width:52px;height:52px;border-radius:15px;color:var(--accent,#4f63eb);background:var(--accent-soft,rgba(79,99,235,.1))}',
    '.spws-onboarding h3{margin:2px 0 0;font-size:18px;line-height:1.4;color:var(--ink,#141824)}',
    '.spws-onboarding p{margin:0;max-width:34em;font-size:13px;line-height:1.7;color:var(--ink-3,#667085)}',
    '.spws-onboarding-acts{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin-top:6px}',
    '.spws-onboarding-acts .spws-btn{justify-content:center;min-height:36px;padding:7px 14px}',
    '#' + VIEW_ID + '.is-empty .spws-side{display:none}',
    '.spws-side-head{display:none}',
    '#' + VIEW_ID + '.has-spaces .spws-side-head{display:flex}',
    '#spwsHead{position:relative;z-index:2}',
    '#spwsHead[hidden]{display:none!important}',
    '#' + VIEW_ID + '.is-empty .spws-body{display:grid;place-items:center;padding:24px 16px 84px}',
    /* iPad / 手机：侧栏折叠为顶部水平可滚动胶囊条 */
    '@media(max-width:1180px){',
    '.spws-shell{flex-direction:column}',
    '.spws-side{width:100%;flex:none;border-right:none;border-bottom:1px solid var(--line,rgba(15,23,42,.08))}',
    '.spws-side-head{padding:8px 12px 2px}',
    '.spws-side-list{flex:none;flex-direction:row;overflow-x:auto;overflow-y:hidden;padding:4px 10px 8px;gap:6px;scrollbar-width:none}',
    '.spws-side-list::-webkit-scrollbar{display:none}',
    '.spws-side-item{flex:none;flex-direction:row;align-items:center;gap:8px;padding:6px 12px;border-radius:999px}',
    '.spws-side-goal{display:none}',
    '.spws-side-foot{padding:0 10px 8px;border-top:none}',
    '.spws-strip{grid-template-columns:1fr}',
    '.spws-head-goal{max-width:180px}',
    '}',
    '@media(max-width:640px){',
    /* 手机兜底：顶栏按 44px + 安全区让位（正常情况由 JS 实测写入 --spws-top） */
    '#' + VIEW_ID + '{top:var(--spws-top,calc(44px + var(--safe-t,env(safe-area-inset-top,0px))))}',
    '.spws-top-lbl{display:none}',
    '#' + TOPBTN_ID + '{padding:5px 7px}',
    '.spws-head{padding:8px 10px;gap:6px}',
    '.spws-head-goal{max-width:none;width:100%;order:5}',
    '.spws-head-acts{margin-left:0;width:100%;order:6;flex-wrap:wrap;gap:5px}',
    '.spws-body{padding:10px 10px 84px}',
    '#' + VIEW_ID + '.is-empty .spws-body{padding:16px 12px 72px}',
    '.spws-onboarding{padding:26px 18px;border-radius:16px}',
    '.spws-grid{grid-template-columns:1fr}',
    '.spws-btn{padding:4px 8px;font-size:11.5px}',
    '}',
    /* 顶栏按钮：视觉与 .top-usage-btn 对齐但完全自持样式 */
    '#' + TOPBTN_ID + '{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:999px;border:1px solid var(--line,rgba(15,23,42,.08));background:var(--surface,#fff);color:var(--ink-2,#475467);font-size:12.5px;font-weight:500;cursor:pointer;flex:none;min-width:0}',
    '#' + TOPBTN_ID + ':hover{background:var(--hover,rgba(15,23,42,.045));color:var(--ink,#141824)}',
    '#' + TOPBTN_ID + '.is-open{background:var(--accent-soft,rgba(79,99,235,.1));color:var(--accent,#4f63eb);border-color:var(--accent-soft,rgba(79,99,235,.1))}',
    /* 弹窗：居中卡片，手机端贴底 */
    '.spws-mask{position:fixed;inset:0;z-index:80;background:rgba(9,12,20,.44);display:flex;align-items:center;justify-content:center;padding:18px;opacity:0;transition:opacity .18s ease;pointer-events:none}',
    '.spws-mask.is-open{opacity:1;pointer-events:auto}',
    '.spws-modal{width:440px;max-width:100%;max-height:calc(88dvh - 36px - env(safe-area-inset-bottom,0px));box-sizing:border-box;overflow-y:auto;overscroll-behavior:contain;background:var(--surface,#fff);border:1px solid var(--line,rgba(15,23,42,.08));border-radius:16px;box-shadow:var(--sheet-shadow,none);padding:16px 18px calc(16px + env(safe-area-inset-bottom,0px));transform:translateY(10px);transition:transform .18s ease;display:flex;flex-direction:column;gap:10px}',
    '.spws-mask.is-open .spws-modal{transform:none}',
    '@media(max-width:640px){.spws-mask{align-items:flex-end;padding:0}.spws-modal{width:100%;border-radius:16px 16px 0 0;max-height:calc(86dvh - env(safe-area-inset-bottom,0px))}}',
    '.spws-modal h3{margin:0;font-size:15px;color:var(--ink,#141824);display:flex;align-items:center;gap:8px}',
    '.spws-modal label{display:flex;flex-direction:column;gap:5px;font-size:12px;color:var(--ink-3,#667085)}',
    '.spws-modal input[type=text],.spws-modal textarea,.spws-modal select{font:inherit;font-size:13px;color:var(--ink,#141824);background:var(--surface-soft,#f3f5f9);border:1px solid var(--line,rgba(15,23,42,.08));border-radius:9px;padding:8px 10px;min-width:0;width:100%}',
    '.spws-modal textarea{font-size:13px;resize:vertical;min-height:56px}',
    '@media (pointer:coarse){:root:not(.is-apple-touch) .spws-modal :is(input[type=text],textarea){font-size:13.5px}}',
    ':root.is-apple-touch .spws-modal :is(input[type=text],textarea){font-size:16px}',
    '.spws-modal .spws-check-inline{flex-direction:row;align-items:center;gap:8px;min-height:36px;padding:4px 0;cursor:pointer;color:var(--ink-2,#475467);font-size:12.5px}',
    '.spws-modal .spws-check-inline input{flex:none;width:18px;height:18px;accent-color:var(--accent,#4f63eb)}',
    '.spws-type-pick{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}',
    '.spws-type-opt{padding:7px 4px;border-radius:9px;border:1px solid var(--line,rgba(15,23,42,.08));background:none;font-size:12px;color:var(--ink-2,#475467);cursor:pointer;text-align:center}',
    '.spws-type-opt.is-active{border-color:var(--accent,#4f63eb);color:var(--accent,#4f63eb);background:var(--accent-soft,rgba(79,99,235,.1));font-weight:600}',
    '.spws-modal-acts{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;align-items:center;margin-top:2px}',
    '.spws-modal-acts .spws-btn{min-height:36px}',
    '.spws-modal-acts .spws-danger{margin-right:auto;color:var(--err,#d94862);border-color:rgba(217,72,98,.4)}',
    '.spws-bind-list{display:flex;flex-direction:column;gap:4px;max-height:280px;overflow-y:auto}',
    '.spws-bind-row{display:flex;align-items:center;gap:8px;padding:7px 8px;border-radius:9px;border:1px solid var(--line,rgba(15,23,42,.08));background:none;font-size:12.5px;color:var(--ink,#141824);cursor:pointer;text-align:left;min-width:0}',
    '.spws-bind-row:hover{background:var(--hover,rgba(15,23,42,.045))}',
    '.spws-bind-row .spws-row-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.spws-hint{font-size:11.5px;color:var(--ink-3,#667085);margin:0}',
    /* 勾选顺滑反馈：轻微缩放脉冲 */
    '@keyframes spwsCheckPulse{0%{transform:scale(1)}40%{transform:scale(1.28)}100%{transform:scale(1)}}',
    '.spws-check-box.is-pulse{animation:spwsCheckPulse .28s ease}'
  ].join('');

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const tag = document.createElement('style');
    tag.id = STYLE_ID;
    tag.textContent = CSS;
    document.head.appendChild(tag);
  }

  /* ==================== 内部状态 ==================== */

  const box = {
    mounted: false,
    open: false,
    el: null,          // #tailaiSpacesView 主区浮层
    sideList: null,
    grid: null,
    strip: null,
    spaces: [],        // 空间列表（GET /api/spaces -> data.items）
    spaceId: '',       // 当前空间
    detail: null,      // 当前空间详情 { space, cards, threads, memories, triggers, pendingApprovals }
    listError: '',
    spaceError: '',
    listLoading: false,
    spaceLoading: false,
    modalEl: null,     // 当前弹窗节点
    refreshTimer: null,
    cardModalType: 'status'
  };

  /* ==================== 持久化（记住上次浏览的空间） ==================== */

  function readStore() {
    try { return JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch (err) { return null; }
  }
  function writeStore() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify({ spaceId: box.spaceId })); } catch (err) {}
  }

  /* ==================== 顶栏高度让位与导航联动 ==================== */

  // 实测 #mainStage > .floating-header 高度写入 --spws-top，保证四端都不遮挡顶栏；
  // CSS 兜底：桌面 calc(54px + safe-area)，<=640px calc(44px + safe-area)。
  function syncTopOffset() {
    if (!box.el) return;
    const stage = document.getElementById('mainStage');
    const head = stage
      ? (stage.querySelector(':scope > .floating-header') || stage.querySelector('.floating-header'))
      : null;
    let top = 0;
    if (head) {
      const stageRect = stage.getBoundingClientRect();
      const headRect = head.getBoundingClientRect();
      top = Math.max(0, Math.round(headRect.bottom - stageRect.top));
    }
    if (top > 0) box.el.style.setProperty('--spws-top', top + 'px');
    else box.el.style.removeProperty('--spws-top');
  }

  // 打开期间点侧栏会话 / 顶栏新建对话等导航入口：自动关闭 Spaces，避免盖住对话。
  // 只绑定一次（document 级委托），不影响宿主原有事件。
  function bindNavCloseGuard() {
    if (document.__spwsNavBound) return;
    document.__spwsNavBound = true;
    document.addEventListener('click', (ev) => {
      if (!box.open) return;
      const t = ev.target;
      if (!t || !t.closest) return;
      // 自家视图、顶栏开关与弹窗内部的点击不处理
      if (t.closest('#' + VIEW_ID) || t.closest('#' + TOPBTN_ID) || t.closest('.spws-mask')) return;
      if (t.closest('.thread-row, .thread-item, #newChatTopBtn, .new-chat-btn')) {
        close();
      }
    }, true);
  }

  /* ==================== 挂载 ==================== */

  // 顶栏克制挂载「空间」按钮：优先 .fh-right，找不到则挂 .floating-header
  function mountTopButton() {
    let btn = document.getElementById(TOPBTN_ID);
    if (btn) return btn;
    const dock = document.querySelector('.fh-right') || document.querySelector('.floating-header');
    if (!dock) return null;
    btn = document.createElement('button');
    btn.id = TOPBTN_ID;
    btn.type = 'button';
    btn.title = '动态项目空间';
    btn.setAttribute('aria-label', '动态项目空间');
    btn.innerHTML = svgIcon('spaces', 15) + '<span class="spws-top-lbl">空间</span>';
    btn.addEventListener('click', () => toggle());
    dock.appendChild(btn);
    return btn;
  }

  // 主区覆盖浮层：挂进 #mainStage（与 86_multi_chat_board 同范式）
  function mountView() {
    if (box.el && box.mounted) return box.el;
    let el = document.getElementById(VIEW_ID);
    if (!el) {
      const stage = document.getElementById('mainStage') || document.body;
      el = document.createElement('section');
      el.id = VIEW_ID;
      el.hidden = true;
      el.setAttribute('role', 'region');
      el.setAttribute('aria-label', '动态项目空间');
      el.innerHTML = [
        '<div class="spws-shell">',
        '<aside class="spws-side">',
        '<div class="spws-side-head">' + svgIcon('spaces', 14) + '<span>项目空间</span></div>',
        '<div class="spws-side-list" id="spwsSideList"></div>',
        '<div class="spws-side-foot"><button type="button" class="spws-btn is-primary" data-spws-act="new-space">' +
          svgIcon('plus', 13) + '<span>新建空间</span></button></div>',
        '</aside>',
        '<section class="spws-main">',
        '<header class="spws-head" id="spwsHead"></header>',
        '<div class="spws-body" id="spwsBody"></div>',
        '</section>',
        '</div>'
      ].join('');
      if (stage && stage.appendChild) stage.appendChild(el);
    }
    box.el = el;
    box.sideList = el.querySelector('#spwsSideList');
    const body = el.querySelector('#spwsBody');
    bindShell(el, body);
    bindNavCloseGuard();
    if (!el.__spwsResizeBound) {
      el.__spwsResizeBound = true;
      window.addEventListener('resize', () => { if (box.open) syncTopOffset(); });
    }
    box.mounted = true;
    return el;
  }

  // 只绑定一次的外壳事件（空间头部/卡片/信息条全部走事件委托）
  function bindShell(el, body) {
    if (!el || el.__spwsBound) return;
    el.__spwsBound = true;

    // 侧栏：切换空间 / 新建空间 / 重试
    el.addEventListener('click', (ev) => {
      const item = ev.target && ev.target.closest ? ev.target.closest('[data-space-id]') : null;
      if (item) { loadSpace(item.getAttribute('data-space-id')); return; }
      const act = ev.target && ev.target.closest ? ev.target.closest('[data-spws-act]') : null;
      if (!act) return;
      handleAct(act.getAttribute('data-spws-act'), act);
    });

    // 侧栏：直接点名称文字也视为选择（title 有悬停提示）
    // 卡片区：卡片操作按钮与清单勾选
    if (body) {
      body.addEventListener('click', (ev) => {
        const t = ev.target;
        if (!t || !t.closest) return;
        // 清单勾选：直接调 POST checklist-toggle，带顺滑反馈
        const check = t.closest('[data-check-item]');
        if (check) {
          const cardEl = check.closest('[data-card-id]');
          if (cardEl) toggleChecklist(cardEl.getAttribute('data-card-id'), check.getAttribute('data-check-item'), check);
          return;
        }
        const cardBtn = t.closest('[data-card-act]');
        if (cardBtn) {
          const cardEl = cardBtn.closest('[data-card-id]');
          handleCardAct(cardBtn.getAttribute('data-card-act'), cardEl ? cardEl.getAttribute('data-card-id') : '');
          return;
        }
        // 信息条：会话跳转 / 解绑
        const rowJump = t.closest('[data-thread-jump]');
        if (rowJump) {
          close(); // 先关 Spaces 恢复原对话区
          hostJump(rowJump.getAttribute('data-thread-jump'));
          return;
        }
        const rowUnbind = t.closest('[data-thread-unbind]');
        if (rowUnbind) {
          unbindThread(rowUnbind.getAttribute('data-thread-unbind'));
          return;
        }
        const act = t.closest('[data-spws-act]');
        if (act) handleAct(act.getAttribute('data-spws-act'), act);
      });
    }

    // Esc：先关弹窗，再退 Spaces
    el.addEventListener('keydown', (ev) => {
      if (!ev || ev.key !== 'Escape' || ev.isComposing) return;
      if (box.modalEl) { closeModal(); return; }
      if (box.open) { if (ev.preventDefault) ev.preventDefault(); close(); }
    });
    document.addEventListener('keydown', (ev) => {
      if (!ev || ev.key !== 'Escape' || ev.isComposing) return;
      if (!box.open) return;
      if (box.modalEl) { closeModal(); return; }
      if (ev.preventDefault) ev.preventDefault();
      close();
    });
  }

  /* ==================== 动作分发 ==================== */

  function handleAct(act, node) {
    switch (act) {
      case 'new-space': openSpaceWizard(); break;
      case 'new-card': openCardModal(''); break;
      case 'new-thread': createOwnedThread(); break;
      case 'bind-thread': openBindModal(); break;
      case 'retry-list': loadList(); break;
      case 'retry-space': if (box.spaceId) loadSpace(box.spaceId); else loadList(); break;
      case 'memories': {
        // 管理空间记忆：交给宿主记忆面板（带空间上下文），模块未就绪时回退高亮分区。
        const M = window.TailAIMemoryApprovals;
        if (M && typeof M.openMemorySheet === 'function') {
          try { M.openMemorySheet({ spaceId: box.spaceId }); } catch (err) { hostToast('记忆面板打开失败'); }
        } else {
          flashInfo('spwsMemSection');
        }
        break;
      }
      case 'triggers': {
        // 管理触发器：交给宿主事件触发与连接器面板，未就绪时回退高亮分区。
        const E = window.TailAIEventsConnectors;
        if (E && typeof E.openEventsSheet === 'function') {
          try { E.openEventsSheet({ spaceId: box.spaceId }); } catch (err) { hostToast('触发器面板打开失败'); }
        } else {
          flashInfo('spwsTrigSection');
        }
        break;
      }
      case 'back': close(); break;
      case 'approvals': {
        // 待审批徽章：优先交给宿主审批面板模块
        const M = window.TailAIMemoryApprovals;
        if (M && typeof M.openApprovalsSheet === 'function') {
          try { M.openApprovalsSheet(box.spaceId); } catch (err) { hostToast('审批面板打开失败'); }
        } else {
          hostToast('审批面板模块未就绪');
        }
        break;
      }
      default: break;
    }
  }

  function handleCardAct(act, cardId) {
    if (act === 'edit') openCardModal(cardId);
    if (act === 'del') removeCard(cardId);
  }

  function flashInfo(id) {
    const node = box.el && box.el.querySelector('#' + id);
    if (!node) return;
    if (node.scrollIntoView) node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    node.classList.add('is-flash');
    setTimeout(() => node.classList.remove('is-flash'), 1200);
  }

  /* ==================== 数据加载 ==================== */

  async function loadList() {
    box.listLoading = true;
    box.listError = '';
    renderSide();
    try {
      const data = await apiCall('/api/spaces');
      // 后端契约：{ok, items:[...]}；兼容旧 spaces 字段兜底
      box.spaces = Array.isArray(data.items) ? data.items
        : (Array.isArray(data.spaces) ? data.spaces : []);
      const exists = box.spaces.some((s) => s && String(s.id) === String(box.spaceId));
      if (!box.spaceId || !exists) {
        const stored = readStore();
        const prefer = stored && stored.spaceId && box.spaces.some((s) => s && String(s.id) === String(stored.spaceId))
          ? stored.spaceId : (box.spaces[0] && box.spaces[0].id) || '';
        if (prefer && box.spaceId !== String(prefer)) {
          box.spaceId = String(prefer);
          writeStore();
          if (box.open) loadSpace(prefer);
        } else if (!prefer && box.spaceId) {
          // 上次选中的空间已不存在（列表为空）：清空选中并刷新空态
          box.spaceId = '';
          box.detail = null;
          writeStore();
        }
      }
    } catch (err) {
      box.listError = '加载空间列表失败：' + (err && err.message ? err.message : String(err));
    } finally {
      box.listLoading = false;
      renderSide();
      // 无选中空间或列表报错时也必须刷新头部与主区：头部关闭按钮任何状态都立即可见
      if (!box.spaceId || box.listError) { renderHead(); renderBody(); }
    }
  }

  async function loadSpace(id) {
    const sid = String(id || box.spaceId || '');
    if (!sid) return;
    box.spaceId = sid;
    writeStore();
    renderSide();
    renderHead();
    box.spaceLoading = true;
    box.spaceError = '';
    renderBody();
    try {
      const payload = await apiCall('/api/spaces/' + encodeURIComponent(sid));
      // 后端契约：{ok, detail:{space, cards, threads, memories, triggers, pending_approvals}}；
      // 兼容无 detail 包裹的旧响应
      const d = payload && typeof payload === 'object' && payload.detail && typeof payload.detail === 'object'
        ? payload.detail : payload;
      box.detail = {
        space: d.space || null,
        cards: (Array.isArray(d.cards) ? d.cards : []).map(normalizeCard).filter(Boolean),
        threads: Array.isArray(d.threads) ? d.threads : [],
        memories: Array.isArray(d.memories) ? d.memories : [],
        triggers: Array.isArray(d.triggers) ? d.triggers : [],
        pendingApprovals: Number(d.pending_approvals) || 0
      };
    } catch (err) {
      box.spaceError = '加载空间失败：' + (err && err.message ? err.message : String(err));
    } finally {
      box.spaceLoading = false;
      // 当前空间已加载完成时刷新；请求中途选中被清空（如列表为空）时也要刷新空态，
      // 否则主区会永远卡在「加载中…」无法恢复。
      if (box.spaceId === sid || !box.spaceId) { renderHead(); renderBody(); }
    }
  }

  // WS 局部刷新：把单张卡片（可能为后端存储结构或旧扁平结构）归一化后合并进当前空间
  function applyCard(card) {
    const flat = normalizeCard(card);
    if (!flat || !box.detail) return false;
    const list = box.detail.cards;
    const idx = list.findIndex((c) => c && c.id === flat.id);
    if (idx >= 0) list[idx] = flat;
    else list.push(flat);
    renderCards();
    return true;
  }

  function scheduleSpaceRefresh() {
    if (box.refreshTimer) clearTimeout(box.refreshTimer);
    box.refreshTimer = setTimeout(() => {
      box.refreshTimer = null;
      if (box.open && box.spaceId && !document.hidden) loadSpace(box.spaceId);
    }, DEBOUNCE_MS);
  }

  /* ==================== 渲染：侧栏 ==================== */

  function renderSide() {
    if (!box.sideList) return;
    if (box.listLoading && !box.spaces.length) {
      box.sideList.innerHTML = '<div class="spws-info-empty">加载中…</div>';
      return;
    }
    if (box.listError) {
      box.sideList.innerHTML = '<div class="spws-side-err">' +
        '<div class="spws-info-empty">' + escapeHtml(box.listError) + '</div>' +
        '<button type="button" class="spws-btn" data-spws-act="retry-list">' + svgIcon('check', 12) +
        '<span>重试</span></button></div>';
      return;
    }
    if (!box.spaces.length) {
      box.sideList.innerHTML = '<div class="spws-info-empty">还没有项目空间，点击下方新建</div>';
      return;
    }
    box.sideList.innerHTML = box.spaces.map((s) => {
      const on = s.id === box.spaceId;
      const pending = Number(s.pending_approvals) || 0;
      return '<button type="button" class="spws-side-item' + (on ? ' is-active' : '') + '" data-space-id="' +
        escapeHtml(s.id) + '" title="' + escapeHtml(s.goal || s.name) + '">' +
        '<span class="spws-side-name">' + escapeHtml(s.name || s.id) +
        (pending ? '<span class="spws-pill is-warn">' + pending + '</span>' : '') + '</span>' +
        '<span class="spws-side-goal">' + escapeHtml(s.goal || '') + '</span>' +
        '</button>';
    }).join('');
  }

  /* ==================== 渲染：空间头部 ==================== */

  // 头部任何状态（加载中 / 空列表 / 报错 / 已选中）都立即渲染，
  // 且始终包含醒目可点的「返回对话」关闭按钮。
  function syncEmptyState() {
    const empty = !box.spaceId && !box.spaces.length && !box.listLoading && !box.listError;
    box.el?.classList.toggle('is-empty', empty);
    box.el?.classList.toggle('has-spaces', box.spaces.length > 0);
    return empty;
  }

  function renderHead() {
    const head = box.el && box.el.querySelector('#spwsHead');
    if (!head) return;
    const d = box.detail;
    const sp = d && d.space;
    const empty = syncEmptyState();
    head.hidden = false;
    if (empty || !sp) {
      const heading = empty ? '' : '<span class="spws-head-name">' + svgIcon('spaces', 16) + '<span>项目空间</span></span>';
      head.innerHTML = heading +
        '<div class="spws-head-acts"><button type="button" class="spws-btn is-back" data-spws-act="back">' +
        svgIcon('back', 13) + '<span>返回对话</span></button></div>';
      return;
    }
    // 待审批数：优先详情聚合顶层 pending_approvals，退回空间自带字段
    const pending = Number(d && d.pendingApprovals != null ? d.pendingApprovals : sp.pending_approvals) || 0;
    head.innerHTML = [
      '<span class="spws-head-ic">' + svgIcon('spaces', 16) + '</span>',
      '<span class="spws-head-name">' + escapeHtml(sp.name || sp.id) + '</span>',
      '<span class="spws-head-goal" title="' + escapeHtml(sp.goal || '') + '">' + escapeHtml(sp.goal || '') + '</span>',
      sp.workspace_dir ? '<span class="spws-dir-badge" title="' + escapeHtml(sp.workspace_dir) + '">' +
        svgIcon('dir', 12) + escapeHtml(sp.workspace_dir) + '</span>' : '',
      '<div class="spws-head-acts">',
      '<button type="button" class="spws-approve-badge" data-spws-act="approvals"' + (pending ? '' : ' hidden') + '>' +
        svgIcon('shield', 13) + '<span>待审批 ' + pending + '</span></button>',
      '<button type="button" class="spws-btn is-primary" data-spws-act="new-card">' + svgIcon('plus', 13) + '<span>新建卡片</span></button>',
      '<button type="button" class="spws-btn" data-spws-act="new-thread">' + svgIcon('chat', 13) + '<span>新建归属对话</span></button>',
      '<button type="button" class="spws-btn" data-spws-act="bind-thread">' + svgIcon('link', 13) + '<span>绑定已有会话</span></button>',
      '<button type="button" class="spws-btn" data-spws-act="memories">' + svgIcon('memory', 13) + '<span>空间记忆</span></button>',
      '<button type="button" class="spws-btn" data-spws-act="triggers">' + svgIcon('trigger', 13) + '<span>触发器</span></button>',
      '<button type="button" class="spws-btn is-back" data-spws-act="back">' + svgIcon('back', 13) + '<span>返回对话</span></button>',
      '</div>'
    ].join('');
  }

  /* ==================== 渲染：卡片区与信息条 ==================== */

  function pillOf(state, okWords) {
    const s = String(state || '').toLowerCase();
    if (/(ok|done|normal|passed|healthy)/.test(s) || okWords.includes(s)) return '<span class="spws-pill is-ok">' + escapeHtml(state) + '</span>';
    if (/(warn|pending|degraded|changed)/.test(s)) return '<span class="spws-pill is-warn">' + escapeHtml(state) + '</span>';
    if (/(err|fail|down|error)/.test(s)) return '<span class="spws-pill is-err">' + escapeHtml(state) + '</span>';
    return '<span class="spws-pill is-info">' + escapeHtml(state || '—') + '</span>';
  }

  // feed 级别（后端白名单 info/success/warn/error + 旧 kind 口径）-> 圆点样式
  function feedDotClass(level) {
    const kind = String(level || 'info').toLowerCase();
    if (kind === 'ok' || kind === 'success') return 'is-ok';
    if (kind === 'warn') return 'is-warn';
    if (kind === 'error' || kind === 'err') return 'is-err';
    return 'is-info';
  }

  // 单张卡片正文（全部经 escapeHtml，绝不注入原始用户内容）
  function cardBody(c) {
    const t = c.type;
    if (t === 'status') {
      return pillOf(c.status, ['运行中', '正常']) +
        (c.summary ? '<p class="spws-summary">' + escapeHtml(c.summary) + '</p>' : '') +
        (c.next_hint ? '<p class="spws-next-hint">' + svgIcon('trigger', 12) + '<span>下一步：' + escapeHtml(c.next_hint) + '</span></p>' : '');
    }
    if (t === 'metrics') {
      // 后端契约：data.items=[{label, value, delta}]；兼容旧单值 value/unit/trend 扁平结构
      const rows = Array.isArray(c.metricsItems) && c.metricsItems.length
        ? c.metricsItems
        : (c.value != null ? [{ label: '', value: c.value, unit: c.unit, delta: c.trend }] : []);
      if (!rows.length) return '<p class="spws-summary">暂无指标</p>';
      return rows.map((it) => {
        const trend = String(it.delta || '');
        const up = /^[+]/.test(trend) || /升|增|up/i.test(trend);
        const down = /^[-−]/.test(trend) || /降|减|down/i.test(trend);
        return '<div class="spws-metric-row">' +
          (it.label ? '<span class="spws-metric-label">' + escapeHtml(it.label) + '</span>' : '') +
          '<span class="spws-metric-value">' + escapeHtml(it.value != null ? it.value : '—') + '</span>' +
          (it.unit ? '<span class="spws-metric-unit">' + escapeHtml(it.unit) + '</span>' : '') +
          (trend ? '<span class="spws-trend ' + (up ? 'is-up' : (down ? 'is-down' : '')) + '">' + escapeHtml(trend) + '</span>' : '') +
          '</div>';
      }).join('');
    }
    if (t === 'checklist') {
      const items = Array.isArray(c.items) ? c.items : [];
      if (!items.length) return '<p class="spws-summary">清单为空</p>';
      return '<div class="spws-check-list">' + items.map((it) => {
        const done = Boolean(it && it.done);
        return '<button type="button" class="spws-check-item' + (done ? ' is-done' : '') + '" data-check-item="' +
          escapeHtml(it.id) + '" role="checkbox" aria-checked="' + (done ? 'true' : 'false') + '">' +
          '<span class="spws-check-box">' + (done ? svgIcon('check', 10) : '') + '</span>' +
          '<span class="spws-check-text">' + escapeHtml(it.text) + '</span></button>';
      }).join('') + '</div>';
    }
    if (t === 'feed') {
      const entries = Array.isArray(c.entries) ? c.entries.slice(0, 8) : [];
      if (!entries.length) return '<p class="spws-summary">暂无动态</p>';
      return '<div class="spws-feed">' + entries.map((e) => {
        const text = e.text && e.detail ? (e.text + '：' + e.detail) : (e.text || e.detail || '');
        return '<div class="spws-feed-item"><span class="spws-feed-dot ' + feedDotClass(e.level || e.kind) + '"></span>' +
          '<span class="spws-feed-time">' + escapeHtml(e.timeText || fmtTime(e.at || e.time)) + '</span>' +
          '<span class="spws-feed-text">' + escapeHtml(text) + '</span></div>';
      }).join('') + '</div>';
    }
    if (t === 'digest') {
      const points = Array.isArray(c.points) ? c.points : [];
      const sum = c.digestSummary || '';
      if (!points.length && !sum) return '<p class="spws-summary">暂无摘要</p>';
      return (sum ? '<p class="spws-summary">' + escapeHtml(sum) + '</p>' : '') +
        (points.length ? '<ul class="spws-points">' + points.map((p) => '<li>' + escapeHtml(p) + '</li>').join('') + '</ul>' : '');
    }
    if (t === 'web_watch') {
      return (c.url ? '<div class="spws-url">' + escapeHtml(c.url) + '</div>' : '') +
        pillOf(c.state, ['无变化', '正常']) +
        (c.last_changed ? '<div class="spws-last-changed">上次变化：' + escapeHtml(fmtTime(c.last_changed)) + '</div>' : '') +
        (c.diff ? '<pre class="spws-diff">' + escapeHtml(String(c.diff).slice(0, 400)) + '</pre>' : '');
    }
    return '<p class="spws-summary">' + escapeHtml(c.summary || '') + '</p>';
  }

  function renderCards() {
    const grid = box.el && box.el.querySelector('#spwsGrid');
    if (!grid) return;
    const cards = (box.detail && box.detail.cards) || [];
    if (!cards.length) {
      grid.innerHTML = '<div class="spws-empty"><span class="spws-empty-ic">' + svgIcon('spaces', 30) + '</span>' +
        '<span>还没有卡片，点击「新建卡片」开始</span></div>';
      return;
    }
    grid.innerHTML = cards.map((c) => {
      const type = CARD_TYPES.includes(c.type) ? c.type : 'status';
      return '<article class="spws-card" data-card-id="' + escapeHtml(c.id) + '" data-card-type="' + escapeHtml(type) + '">' +
        '<div class="spws-card-top"><span class="spws-card-type">' + escapeHtml(CARD_TYPE_LABELS[type] || type) + '</span>' +
        '<span class="spws-card-title" title="' + escapeHtml(c.title || '') + '">' + escapeHtml(c.title || '') + '</span>' +
        '<span class="spws-card-acts">' +
        '<button type="button" class="spws-icon-btn" data-card-act="edit" title="编辑卡片">' + svgIcon('edit', 13) + '</button>' +
        '<button type="button" class="spws-icon-btn" data-card-act="del" title="删除卡片">' + svgIcon('trash', 13) + '</button>' +
        '</span></div>' + cardBody(c) + '</article>';
    }).join('');
  }

  function renderInfo() {
    const strip = box.el && box.el.querySelector('#spwsStrip');
    if (!strip) return;
    const d = box.detail;
    const threads = (d && d.threads) || [];
    const memories = (d && d.memories) || [];
    const triggers = (d && d.triggers) || [];

    const threadRows = threads.length ? threads.map((th) =>
      '<div class="spws-info-row">' +
      '<span class="spws-row-title" data-thread-jump="' + escapeHtml(th.thread_id || th.id) + '" title="点击跳转到该对话">' +
      escapeHtml(th.title || th.thread_id || th.id) + '</span>' +
      '<button type="button" class="spws-mini-btn" data-thread-unbind="' + escapeHtml(th.thread_id || th.id) + '">解绑</button></div>'
    ).join('') : '<div class="spws-info-empty">暂无归属会话</div>';

    const memRows = memories.length ? memories.map((m) =>
      '<div class="spws-info-row"><span class="spws-row-title" title="' + escapeHtml(m.summary || m.content || '') + '">' +
      escapeHtml(m.title || m.id) + '</span></div>' +
      ((m.summary || m.content) ? '<div class="spws-info-row"><span class="spws-summary">' + escapeHtml(m.summary || m.content) + '</span></div>' : '')
    ).join('') : '<div class="spws-info-empty">暂无空间记忆</div>';

    const trigRows = triggers.length ? triggers.map((tg) => {
      const on = tg.enabled !== false && tg.status !== 'disabled';
      return '<div class="spws-info-row">' + svgIcon('trigger', 12) +
        '<span class="spws-row-title">' + escapeHtml(tg.name || tg.id) + '</span>' +
        '<span class="spws-pill ' + (on ? 'is-ok' : 'is-warn') + '">' + (on ? '启用' : '停用') + '</span></div>';
    }).join('') : '<div class="spws-info-empty">暂无关联触发器</div>';

    strip.innerHTML = [
      '<section class="spws-info" id="spwsThreadsSection"><h4>' + svgIcon('chat', 13) + '<span>归属会话</span></h4>' +
        threadRows + '<div class="spws-info-row"><button type="button" class="spws-mini-btn" data-spws-act="new-thread">+ 新建归属会话</button>' +
        '<button type="button" class="spws-mini-btn" data-spws-act="bind-thread">绑定已有会话</button></div></section>',
      '<section class="spws-info" id="spwsMemSection"><h4>' + svgIcon('memory', 13) + '<span>空间记忆</span></h4>' + memRows + '</section>',
      '<section class="spws-info" id="spwsTrigSection"><h4>' + svgIcon('trigger', 13) + '<span>事件触发器</span></h4>' + trigRows + '</section>'
    ].join('');
  }

  function renderBody() {
    const body = box.el && box.el.querySelector('#spwsBody');
    if (!body) return;
    const empty = syncEmptyState();
    if (box.spaceLoading && !box.detail) {
      body.innerHTML = '<div class="spws-empty"><span>加载中…</span></div>';
      return;
    }
    if (box.spaceError) {
      body.innerHTML = '<div class="spws-empty is-error"><span>' + escapeHtml(box.spaceError) + '</span>' +
        '<button type="button" class="spws-btn" data-spws-act="retry-space">' + svgIcon('check', 13) +
        '<span>重试</span></button></div>';
      return;
    }
    if (!box.spaceId) {
      if (box.listError) {
        body.innerHTML = '<div class="spws-empty is-error"><span>' + escapeHtml(box.listError) + '</span>' +
          '<button type="button" class="spws-btn" data-spws-act="retry-list">' + svgIcon('check', 13) +
          '<span>重试</span></button></div>';
        return;
      }
      if (empty) {
        body.innerHTML = '<section class="spws-onboarding" aria-labelledby="spwsEmptyTitle">' +
          '<span class="spws-onboarding-ic">' + svgIcon('spaces', 26) + '</span>' +
          '<h3 id="spwsEmptyTitle">项目空间</h3>' +
          '<p>把目标、任务卡片、会话与自动化收拢到一个独立工作区，持续跟踪进展。</p>' +
          '<div class="spws-onboarding-acts">' +
          '<button type="button" class="spws-btn is-primary" data-spws-act="new-space">' + svgIcon('plus', 13) + '<span>新建空间</span></button>' +
          '</div></section>';
        return;
      }
      body.innerHTML = '<div class="spws-empty"><span class="spws-empty-ic">' + svgIcon('spaces', 30) + '</span>' +
        '<span>选择一个项目空间，或新建项目空间</span></div>';
      return;
    }
    body.innerHTML = '<div class="spws-grid" id="spwsGrid"></div><div class="spws-strip" id="spwsStrip"></div>';
    renderCards();
    renderInfo();
  }

  /* ==================== REST 动作 ==================== */

  async function toggleChecklist(cardId, itemId, btnEl) {
    if (!box.spaceId || !cardId || !itemId) return;
    // 乐观更新：先翻转本地状态给出顺滑反馈，再以服务端返回的卡片为准
    const card = (box.detail && box.detail.cards || []).find((c) => c && c.id === cardId);
    let newDone = true;
    if (card && Array.isArray(card.items)) {
      const item = card.items.find((it) => it && it.id === itemId);
      if (item) { item.done = !item.done; newDone = Boolean(item.done); }
      renderCards();
    }
    if (btnEl) {
      const boxEl = btnEl.querySelector('.spws-check-box');
      if (boxEl) { boxEl.classList.remove('is-pulse'); void boxEl.offsetWidth; boxEl.classList.add('is-pulse'); }
    }
    try {
      // 后端契约入参：{item_id, done}（done 为期望的新状态）
      const data = await post('/api/spaces/' + encodeURIComponent(box.spaceId) +
        '/cards/' + encodeURIComponent(cardId) + '/checklist-toggle',
        { item_id: itemId, done: newDone });
      if (data && data.card) applyCard(data.card);
    } catch (err) {
      hostToast('勾选失败：' + (err && err.message ? err.message : ''));
      loadSpace(box.spaceId); // 回滚到服务端状态
    }
  }

  async function removeCard(cardId) {
    if (!box.spaceId || !cardId) return;
    if (!window.confirm('确定删除这张卡片？')) return;
    try {
      await del('/api/spaces/' + encodeURIComponent(box.spaceId) + '/cards/' + encodeURIComponent(cardId));
      if (box.detail) box.detail.cards = box.detail.cards.filter((c) => c && c.id !== cardId);
      renderCards();
      hostToast('卡片已删除');
    } catch (err) {
      hostToast('删除失败：' + (err && err.message ? err.message : ''));
    }
  }

  async function unbindThread(threadId) {
    if (!box.spaceId || !threadId) return;
    try {
      await del('/api/spaces/' + encodeURIComponent(box.spaceId) + '/threads/' + encodeURIComponent(threadId));
      if (box.detail) box.detail.threads = (box.detail.threads || []).filter(
        (th) => String(th.thread_id || th.id) !== String(threadId));
      renderInfo();
      hostToast('已解绑会话');
    } catch (err) {
      hostToast('解绑失败：' + (err && err.message ? err.message : ''));
    }
  }

  // 一键新建归属会话：借助宿主 newThread 建新对话，随后自动绑定到当前空间
  async function createOwnedThread() {
    if (!box.spaceId) return;
    if (typeof newThread !== 'function') { hostToast('宿主不支持一键新建会话，请手动新建后绑定'); return; }
    const before = (hostState() && hostState().activeThreadId) || '';
    try { newThread(); } catch (err) { hostToast('新建会话失败'); return; }
    // 轮询等待宿主完成新会话创建（最多 4 秒）
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const now = (hostState() && hostState().activeThreadId) || '';
      if (now && now !== before) {
        try {
          await post('/api/spaces/' + encodeURIComponent(box.spaceId) + '/threads/' + encodeURIComponent(now), {});
          hostToast('已归属新会话');
          loadSpace(box.spaceId);
        } catch (err) { hostToast('绑定失败：' + (err && err.message ? err.message : '')); }
        return;
      }
    }
    hostToast('未检测到新会话，请稍后手动绑定');
  }

  /* ==================== 弹窗骨架 ==================== */

  function openModal(title, innerHtml) {
    // 打开新弹窗前同步移除旧弹窗，避免短暂同屏导致查询命中旧节点
    if (box.modalEl) {
      const old = box.modalEl;
      box.modalEl = null;
      if (old.parentNode) old.parentNode.removeChild(old);
    }
    const mask = document.createElement('div');
    mask.className = 'spws-mask';
    mask.innerHTML = '<div class="spws-modal" role="dialog" aria-modal="true"><h3>' + title + '</h3>' + innerHtml + '</div>';
    // 点遮罩关闭；点弹窗本体不关
    mask.addEventListener('click', (ev) => { if (ev.target === mask) closeModal(); });
    document.body.appendChild(mask);
    box.modalEl = mask;
    requestAnimationFrame(() => mask.classList.add('is-open'));
    return mask;
  }

  function closeModal() {
    if (!box.modalEl) return;
    const m = box.modalEl;
    box.modalEl = null;
    // 立即移除节点：避免淡出窗口期内 querySelector 命中旧弹窗（测试与自动化更可靠）
    if (m.parentNode) m.parentNode.removeChild(m);
  }

  /* ==================== 新建空间向导 ==================== */

  function openSpaceWizard() {
    const mask = openModal(svgIcon('spaces', 16) + '新建项目空间', [
      '<label><span>空间名称</span><input type="text" id="spwsNsName" placeholder="输入空间名称" maxlength="60"></label>',
      '<label><span>一句话目标</span><input type="text" id="spwsNsGoal" placeholder="输入空间目标" maxlength="120"></label>',
      '<label class="spws-check-inline"><input type="checkbox" id="spwsNsAuto" checked><span>按目标自动生成初始卡片</span></label>',
      '<div class="spws-modal-acts"><button type="button" class="spws-btn" data-spws-modal-cancel>取消</button>' +
        '<button type="button" class="spws-btn is-primary" id="spwsNsGo">创建空间</button></div>'
    ].join(''));
    const cancel = mask.querySelector('[data-spws-modal-cancel]');
    if (cancel) cancel.addEventListener('click', closeModal);
    const go = mask.querySelector('#spwsNsGo');
    if (go) go.addEventListener('click', async () => {
      const name = String(mask.querySelector('#spwsNsName').value || '').trim();
      const goal = String(mask.querySelector('#spwsNsGoal').value || '').trim();
      const auto = Boolean(mask.querySelector('#spwsNsAuto').checked);
      if (!name) { hostToast('请先填写空间名称'); return; }
      go.disabled = true;
      try {
        // 后端契约入参：name / goal / auto_cards（icon / color_token / workspace_dir 等走默认值）
        const data = await post('/api/spaces', { name: name, goal: goal, auto_cards: auto });
        closeModal();
        await loadList();
        if (data && data.space && data.space.id) loadSpace(data.space.id);
        hostToast('空间已创建');
      } catch (err) {
        go.disabled = false;
        hostToast('创建失败：' + (err && err.message ? err.message : ''));
      }
    });
    const first = mask.querySelector('#spwsNsName');
    if (first && first.focus) first.focus();
  }

  /* ==================== 新建 / 编辑卡片弹窗（6 类型动态表单） ==================== */

  function fieldsForType(type, c) {
    c = c || {};
    if (type === 'status') return [
      '<label><span>状态（进行中 / 正常 / 注意 / 异常）</span><input type="text" data-f="state" value="' + escapeHtml(c.status || '进行中') + '"></label>',
      '<label><span>摘要</span><textarea data-f="summary">' + escapeHtml(c.summary || '') + '</textarea></label>',
      '<label><span>下一步提示</span><input type="text" data-f="next_step" value="' + escapeHtml(c.next_hint || '') + '"></label>'
    ].join('');
    if (type === 'metrics') {
      // 后端契约：data.items=[{label, value, delta}]，逐行「标签 | 数值 | 增减」
      const lines = Array.isArray(c.metricsItems) ? c.metricsItems.map((it) => {
        const seg = [it.label || '', it.value != null ? it.value : '', it.delta || ''];
        return seg.map((v) => String(v == null ? '' : v).trim()).filter((v, i) => i < 2 || v).join(' | ').replace(/\s*\|\s*$/, '');
      }) : [];
      return '<label><span>指标（每行一条：标签 | 数值 | 增减）</span><textarea data-f="metrics_lines" rows="4">' +
        escapeHtml(lines.join('\n')) + '</textarea></label>';
    }
    if (type === 'checklist') {
      const lines = Array.isArray(c.items) ? c.items.map((it) => (it && it.text) || '') : [];
      return '<label><span>清单项（每行一条）</span><textarea data-f="items_lines" rows="4">' + escapeHtml(lines.join('\n')) + '</textarea></label>';
    }
    if (type === 'feed') {
      const lines = Array.isArray(c.entries) ? c.entries.map((e) => (e && (e.text || e.detail)) || '') : [];
      return '<label><span>动态条目（每行一条）</span><textarea data-f="feed_lines" rows="4">' + escapeHtml(lines.join('\n')) + '</textarea></label>';
    }
    if (type === 'digest') return [
      '<label><span>摘要</span><input type="text" data-f="digest_summary" value="' + escapeHtml(c.digestSummary || '') + '"></label>',
      '<label><span>要点（每行一条）</span><textarea data-f="highlights_lines" rows="4">' + escapeHtml((c.points || []).join('\n')) + '</textarea></label>'
    ].join('');
    // web_watch：后端契约 data={url, status, last_change, excerpt}
    return [
      '<label><span>监控 URL</span><input type="text" data-f="url" value="' + escapeHtml(c.url || '') + '"></label>',
      '<label><span>状态（无变化 / 有变化 / 异常）</span><input type="text" data-f="status" value="' + escapeHtml(c.state || '未配置') + '"></label>',
      '<label><span>差异摘录</span><textarea data-f="excerpt">' + escapeHtml(c.diff || '') + '</textarea></label>'
    ].join('');
  }

  // 组装后端契约载荷：{title, card_type, data:{...}}；
  // data 字段严格按 spaces_core.normalize_card_data 各类型白名单组装。
  function collectCardPayload(mask, type, title) {
    const val = (name) => {
      const node = mask.querySelector('[data-f="' + name + '"]');
      return String((node && node.value) || '').trim();
    };
    const lines = (name) => val(name) ? val(name).split('\n').map((s) => s.trim()).filter(Boolean) : [];
    const data = {};
    if (type === 'status') {
      data.state = val('state') || '进行中';
      data.summary = val('summary');
      data.next_step = val('next_step');
    } else if (type === 'metrics') {
      data.items = lines('metrics_lines').map((line) => {
        const parts = line.split('|').map((s) => s.trim());
        return { label: parts[0] || '', value: parts[1] || '', delta: parts[2] || '' };
      });
    } else if (type === 'checklist') {
      const stamp = Date.now().toString(36);
      data.items = lines('items_lines').map((text, i) => ({ id: 'ci-' + stamp + '-' + i, text: text, done: false }));
    } else if (type === 'feed') {
      const nowText = fmtTime(Math.floor(Date.now() / 1000));
      data.items = lines('feed_lines').map((text) => ({ time: nowText, title: text, detail: '', level: 'info' }));
    } else if (type === 'digest') {
      data.summary = val('digest_summary');
      data.highlights = lines('highlights_lines');
    } else {
      data.url = val('url');
      data.status = val('status') || '未配置';
      data.last_change = '';
      data.excerpt = val('excerpt');
    }
    return { title: title, card_type: type, data: data };
  }

  function openCardModal(cardId) {
    if (!box.spaceId) { hostToast('请先选择一个空间'); return; }
    const editing = Boolean(cardId);
    const exist = editing ? ((box.detail && box.detail.cards) || []).find((c) => c && c.id === cardId) : null;
    // 编辑模式锁定类型：后端 PATCH 以卡片已有 card_type 归一化 data，不允许改类型
    let curType = editing && exist ? exist.type : 'status';
    box.cardModalType = curType;

    const mask = openModal(svgIcon('edit', 15) + (editing ? '编辑卡片' : '新建卡片'), [
      editing ? '' : '<div class="spws-type-pick" id="spwsTypePick"></div>',
      '<label><span>卡片标题</span><input type="text" id="spwsCardTitle" value="' + escapeHtml(exist ? exist.title || '' : '') + '" placeholder="输入卡片标题"></label>',
      '<div id="spwsCardFields"></div>',
      editing ? '<p class="spws-hint">编辑保持原卡片类型，PATCH 仅更新标题与数据</p>' : '<p class="spws-hint">不同类型呈现不同字段</p>',
      '<div class="spws-modal-acts">' + (editing ? '<button type="button" class="spws-btn spws-danger" id="spwsCardDel">' + svgIcon('trash', 13) + '删除</button>' : '') +
        '<button type="button" class="spws-btn" data-spws-modal-cancel>取消</button>' +
        '<button type="button" class="spws-btn is-primary" id="spwsCardGo">' + (editing ? '保存' : '创建') + '</button></div>'
    ].join(''));

    const typePick = mask.querySelector('#spwsTypePick');
    const fieldsBox = mask.querySelector('#spwsCardFields');

    function drawTypes() {
      if (!typePick) return;
      typePick.innerHTML = CARD_TYPES.map((t) =>
        '<button type="button" class="spws-type-opt' + (t === curType ? ' is-active' : '') + '" data-type="' + t + '">' +
        escapeHtml(CARD_TYPE_LABELS[t]) + '</button>').join('');
    }
    function drawFields() {
      fieldsBox.innerHTML = fieldsForType(curType, exist);
    }
    drawTypes();
    drawFields();
    if (typePick) {
      typePick.addEventListener('click', (ev) => {
        const opt = ev.target && ev.target.closest ? ev.target.closest('[data-type]') : null;
        if (!opt) return;
        curType = opt.getAttribute('data-type');
        box.cardModalType = curType;
        drawTypes();
        drawFields();
      });
    }

    const cancel = mask.querySelector('[data-spws-modal-cancel]');
    if (cancel) cancel.addEventListener('click', closeModal);
    const delBtn = mask.querySelector('#spwsCardDel');
    if (delBtn) delBtn.addEventListener('click', async () => {
      closeModal();
      await removeCard(cardId);
    });
    const go = mask.querySelector('#spwsCardGo');
    if (go) go.addEventListener('click', async () => {
      const title = String(mask.querySelector('#spwsCardTitle').value || '').trim();
      if (!title) { hostToast('请填写卡片标题'); return; }
      const payload = collectCardPayload(mask, curType, title);
      go.disabled = true;
      try {
        const base = '/api/spaces/' + encodeURIComponent(box.spaceId) + '/cards';
        const data = editing ? await patch(base + '/' + encodeURIComponent(cardId), payload)
          : await post(base, payload);
        if (data && data.card) applyCard(data.card); else await loadSpace(box.spaceId);
        closeModal();
        hostToast(editing ? '卡片已保存' : '卡片已创建');
      } catch (err) {
        go.disabled = false;
        hostToast('保存失败：' + (err && err.message ? err.message : ''));
      }
    });
    const first = mask.querySelector('#spwsCardTitle');
    if (first && first.focus) first.focus();
  }

  /* ==================== 绑定已有会话弹窗 ==================== */

  function openBindModal() {
    if (!box.spaceId) return;
    const s = hostState();
    const pool = (s && Array.isArray(s.threads) ? s.threads : []).filter(Boolean).slice(0, 50);
    const bound = new Set(((box.detail && box.detail.threads) || []).map(
      (th) => String(th.thread_id || th.id)));
    const rows = pool.filter((th) => th && th.id && !bound.has(String(th.id)));
    const listHtml = rows.length ? rows.map((th) =>
      '<button type="button" class="spws-bind-row" data-bind-thread="' + escapeHtml(th.id) + '">' +
      '<span class="spws-row-title">' + escapeHtml(th.title || th.id) + '</span>' +
      '<span class="spws-mini-btn">绑定</span></button>').join('')
      : '<div class="spws-info-empty">没有可绑定的会话（或均已绑定）</div>';
    const mask = openModal(svgIcon('link', 15) + '绑定已有会话',
      '<div class="spws-bind-list" id="spwsBindList">' + listHtml + '</div>');
    mask.querySelector('#spwsBindList').addEventListener('click', async (ev) => {
      const row = ev.target && ev.target.closest ? ev.target.closest('[data-bind-thread]') : null;
      if (!row) return;
      const tid = row.getAttribute('data-bind-thread');
      try {
        await post('/api/spaces/' + encodeURIComponent(box.spaceId) + '/threads/' + encodeURIComponent(tid), {});
        closeModal();
        hostToast('已绑定会话');
        loadSpace(box.spaceId);
      } catch (err) {
        hostToast('绑定失败：' + (err && err.message ? err.message : ''));
      }
    });
  }

  /* ==================== 对外 API ==================== */

  function init() {
    ensureStyles();
    mountTopButton();
    mountView();
    return window.TailAISpacesWorkspace;
  }

  async function open(spaceId) {
    init();
    if (!box.el) return false;
    // 打开瞬间先同步顶栏让位高度，再立即渲染头部与主区骨架：
    // 「返回对话」关闭按钮在任何状态（加载中 / 空列表 / 404 / 500 / 正常）都立即可见可点。
    syncTopOffset();
    box.open = true;
    const btn = document.getElementById(TOPBTN_ID);
    if (btn && btn.classList) btn.classList.add('is-open');
    box.el.hidden = false;
    // 强制回流后再加 is-open，保证 opacity/transform 过渡生效（纯 GPU 合成）
    void box.el.offsetWidth;
    box.el.classList.add('is-open');
    requestAnimationFrame(() => { if (box.open) syncTopOffset(); });
    renderHead();
    renderBody();
    renderSide();
    if (spaceId) { box.spaceId = String(spaceId); writeStore(); }
    loadList();
    if (box.spaceId) loadSpace(box.spaceId);
    return true;
  }

  function close() {
    box.open = false;
    const btn = document.getElementById(TOPBTN_ID);
    if (btn && btn.classList) btn.classList.remove('is-open');
    closeModal();
    if (box.el) {
      box.el.classList.remove('is-open');
      // 过渡结束后再 hidden，期间 pointer-events 已关闭不挡交互
      setTimeout(() => { if (!box.open && box.el) box.el.hidden = true; }, 280);
    }
    if (box.refreshTimer) { clearTimeout(box.refreshTimer); box.refreshTimer = null; }
    return true;
  }

  function toggle() { return box.open ? close() : open(); }
  function isOpen() { return Boolean(box.open); }
  function refresh() {
    loadList();
    if (box.spaceId) loadSpace(box.spaceId);
    return true;
  }

  // WS 分发：仅打开态处理本空间相关事件；space_card_update 带卡片载荷时只重绘卡片区（局部刷新）
  function handleWsEvent(ev) {
    if (!box.open || !box.el) return false;
    const type = String((ev && ev.type) || '');
    if (!WS_TYPES.includes(type)) return false;
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {};
    const sid = String(ev.space_id || data.space_id || (data.space && data.space.id) || '');
    if (sid && box.spaceId && sid !== box.spaceId) return true; // 其他空间：静默忽略
    if (type === 'space_card_update' && data.card && data.card.id) { applyCard(data.card); return true; }
    scheduleSpaceRefresh();
    return true;
  }

  // 供测试与调试读取内部快照
  function getState() {
    return {
      open: box.open, spaceId: box.spaceId, mounted: box.mounted,
      spaces: box.spaces.length, cards: box.detail ? box.detail.cards.length : 0,
      spaceLoading: Boolean(box.spaceLoading), listLoading: Boolean(box.listLoading)
    };
  }

  const api = {
    init, open, close, toggle, isOpen, handleWsEvent, refresh, getState,
    __spacesReady: true
  };
  window.TailAISpacesWorkspace = api;

  // 脚本加载完成即完成注入（样式 + 顶栏按钮 + 浮层骨架），视图保持隐藏
  if (typeof document.createElement !== 'function') {
    // 非完整 DOM 环境（如单测 VM 沙箱）跳过自动挂载，由宿主按需显式调用 init。
  } else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
