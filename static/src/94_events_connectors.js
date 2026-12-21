// ===== 94 事件触发引擎与连接器（Webhook 入站 / 网页变化巡检 / 邮箱只读监听 + 安全凭据隔离库）=====
// 独立 IIFE 前端模块（W3-C）：自注入样式（id=tailai-events-conn-styles，幂等只注入一次），
// 严格引用宿主浅/深色 CSS 变量；零毛玻璃滤镜（backdrop 类）、零系统彩色 Emoji、零明文凭据回显。
// 弹层优先复用宿主 openSheet(title, html, true)，无宿主或宿主异常时降级自带响应式弹窗。
// 页签切换使用纯 GPU 分段槽（translate3d 位移轨道），不触发布局重排。
// 后端契约（modules/event_connectors.py + modules/connector_vault.py）：
//   GET/POST     /api/events/triggers                  触发器列表（含 chromium_available）/ 新建
//   PATCH/DELETE /api/events/triggers/{id}             编辑 / 删除
//   POST         /api/events/triggers/{id}/test        立即测试（返回结构化 checks）
//   GET          /api/events/runs                      运行历史时间线
//   GET          /api/connectors/secrets               凭据状态（仅脱敏提示 + configured，绝不回值）
//   PUT/DELETE   /api/connectors/secrets/{key}         覆盖保存（只写，保存后立即清空输入框）/ 删除
//   POST         /api/connectors/send-email-request    受控发信申请（提交动作审批闸门，返回审批短码）
function initTailAIEventsConnectors() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  if (window.TailAIEventsConnectors && window.TailAIEventsConnectors.__eventsConnReady) {
    return window.TailAIEventsConnectors;
  }

  const STYLE_ID = 'tailai-events-conn-styles';
  const MASK_ID = 'ec-events-mask';

  // 页签定义：轨道内 3 个分段槽，按 index 位移切换。
  const TABS = [
    { key: 'triggers', label: '事件触发器' },
    { key: 'runs', label: '运行历史' },
    { key: 'connectors', label: '连接器与安全凭据' },
  ];
  const TAB_INDEX = { triggers: 0, runs: 1, connectors: 2 };

  // 触发器类型展示口径（与后端 VALID_TRIGGER_TYPES 对齐）。
  const TYPE_META = {
    webhook: { label: 'Webhook 入站', hint: '外部服务按回调地址 POST 事件，HMAC/Bearer 恒定时间验签。' },
    web_watch: { label: '网页变化巡检', hint: '定时抓取目标页并与基线对比，检测到变化才触发。' },
    email_imap: { label: '邮箱只读监听', hint: 'IMAP 只读模式按 UID 增量拉新，绝不删改邮件。' },
    relay_hook: { label: '接力钩子', hint: '由接力引擎在会话里程碑回调触发。' },
  };

  // 凭据库支持的键与展示口径（只展示脱敏提示，绝不回显明文）。
  const SECRET_META = {
    imap_email: { label: 'IMAP 邮箱凭据', hint: '供邮箱只读监听触发器引用（username/password）。' },
    smtp_email: { label: 'SMTP 发信凭据', hint: '供审批后的受控代发执行器引用（host/username/password）。' },
    resend_email: { label: 'Resend API Key', hint: '供 Resend HTTP API 代发引用（api_key）。' },
    webhook_secret: { label: 'Webhook 验签密钥', hint: '供 Webhook 入站验签引用（webhook_secret/bearer_token）。' },
  };

  // 模块级单例状态：弹层打开期间缓存列表数据与 DOM 引用。
  const state = {
    sheetOpen: false,
    sheetMode: 'own', // 'host' 复用宿主 openSheet；'own' 降级自带弹窗
    root: null,       // .ec-root 根节点
    track: null,      // 分段槽轨道
    viewport: null,   // 轨道视口：切页时在其真实内容高度之间过渡
    paneTransitionTimer: null,
    panes: {},        // key -> pane 节点
    segButtons: {},
    activeTab: 'triggers',
    triggers: [],
    runs: [],
    secrets: [],
    chromiumAvailable: null,
    opts: {},
    editingId: null, // 当前编辑的触发器 id；null 表示新建
  };

  // ---------- 基础工具 ----------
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

  function toast(text, kind) {
    const hooks = state.opts || {};
    if (typeof hooks.onToast === 'function') {
      try { hooks.onToast(String(text || ''), kind || 'info'); } catch (_) { /* 提示失败不影响主流程 */ }
      return;
    }
    try { if (typeof showToast === 'function') { showToast(String(text || '')); return; } } catch (_) {}
    try { if (typeof window.showToast === 'function') window.showToast(String(text || '')); } catch (_) {}
  }

  // ---------- 时间与状态口径 ----------
  function fmtTime(raw) {
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) return '—';
    // 兼容秒级时间戳与毫秒级时间戳。
    const ms = num > 1e12 ? num : num * 1000;
    const date = new Date(ms);
    if (isNaN(date.getTime())) return '—';
    const pad = (n) => String(n).padStart(2, '0');
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
      + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  }

  function fmtDuration(ms) {
    const num = Number(ms);
    if (!Number.isFinite(num) || num < 0) return '';
    if (num < 1000) return Math.round(num) + 'ms';
    return (num / 1000).toFixed(1) + 's';
  }

  function statusChip(status) {
    const key = String(status || '').toLowerCase();
    if (key === 'ok' || key === 'done') return { label: '正常', cls: 'is-done' };
    if (key === 'triggered') return { label: '已触发', cls: 'is-run' };
    if (key === 'error' || key === 'failed') return { label: '异常', cls: 'is-fail' };
    if (key === 'rejected') return { label: '已拒绝', cls: 'is-fail' };
    return { label: '待巡检', cls: 'is-wait' };
  }

  function runStatusChip(status) {
    const key = String(status || '').toLowerCase();
    if (key === 'ok' || key === 'done') return { label: '完成', cls: 'is-done' };
    if (key === 'triggered') return { label: '已触发', cls: 'is-run' };
    if (key === 'error' || key === 'failed') return { label: '失败', cls: 'is-fail' };
    if (key === 'rejected') return { label: '已拒绝', cls: 'is-fail' };
    return { label: '运行中', cls: 'is-run' };
  }

  // ---------- 样式注入（幂等一次；严格引用宿主变量；零 backdrop-filter） ----------
  function ensureStyles() {
    if (typeof document.getElementById !== 'function' || typeof document.createElement !== 'function') return;
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    if (!style) return;
    style.id = STYLE_ID;
    style.textContent = `
/* ===== 根容器与分段槽轨道（纯 GPU 位移切换，overflow 裁切防横向溢出） ===== */
.ec-root{max-width:100%;min-width:0;overflow-x:hidden;color:var(--ink,#172033);font-size:12.5px;line-height:1.55}
.ec-root *{box-sizing:border-box}
.ec-tabs{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 12px}
.ec-tab-btn{display:inline-flex;align-items:center;min-height:38px;padding:7px 13px;border:1px solid var(--line,#e5e7eb);border-radius:9px;background:var(--surface,#fff);color:var(--ink-2,#455166);font-family:inherit;font-size:12.5px;font-weight:600;line-height:1.3;cursor:pointer;white-space:nowrap;transition:background-color .15s ease,border-color .15s ease,color .15s ease}
.ec-tab-btn:hover{border-color:var(--line-strong,rgba(15,23,42,.14))}
.ec-tab-btn.is-selected{border-color:var(--accent,#4f63eb);background:var(--accent-soft,rgba(79,99,235,.1));color:var(--accent,#4f63eb)}
.ec-viewport{position:relative;max-width:100%;overflow:hidden;transition:height .28s cubic-bezier(.32,.72,.28,1)}
.ec-track{display:flex;align-items:flex-start;width:300%;min-width:0;transform:translate3d(0,0,0);will-change:transform;transition:transform .28s cubic-bezier(.32,.72,.28,1)}
.ec-pane{flex:0 0 33.3333%;min-width:0;max-width:100%;padding:1px;transition:max-height .28s cubic-bezier(.32,.72,.28,1),opacity .2s ease}
.ec-pane.is-active{max-height:none;opacity:1}
.ec-pane[aria-hidden="true"]{max-height:0;overflow:hidden;opacity:0;pointer-events:none}
/* ===== 自带降级弹窗：桌面居中，手机窄屏切底部抽屉 ===== */
.ec-mask{position:fixed;inset:0;z-index:99992;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(15,18,25,.52)}
.ec-modal{box-sizing:border-box;display:flex;flex-direction:column;width:100%;max-width:640px;max-height:min(88vh,720px);border:1px solid var(--line,#e5e7eb);border-radius:16px;background:var(--surface,#fff);color:var(--ink,#172033);box-shadow:0 24px 64px -18px rgba(15,23,42,.35);overflow:hidden}
.ec-modal *{box-sizing:border-box}
.ec-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex:none;padding:14px 16px 10px;border-bottom:1px solid var(--line,#e5e7eb)}
.ec-head-text{min-width:0;flex:1 1 auto}
.ec-title{min-width:0;margin:0;font-size:14.5px;font-weight:650;line-height:1.4;overflow-wrap:anywhere}
.ec-sub{min-width:0;margin:3px 0 0;font-size:11.5px;color:var(--ink-3,#7b8494);line-height:1.5;overflow-wrap:anywhere}
.ec-close{flex:none;display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;margin:-6px -8px -6px 0;border:0;border-radius:9px;background:transparent;color:var(--ink-3,#7b8494);font-family:inherit;font-size:15px;line-height:1;cursor:pointer}
.ec-close:hover{background:var(--surface-soft,#f3f5f9);color:var(--ink,#172033)}
.ec-modal-body{flex:1 1 auto;min-height:0;max-width:100%;padding:12px 16px;overflow-y:auto;overflow-x:hidden;scrollbar-gutter:stable}
.ec-own .ec-viewport{flex:0 1 auto;min-height:0}
.ec-own .ec-pane{height:auto;overflow:visible}
/* ===== 通用按钮 / 表单控件 ===== */
.ec-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:38px;max-width:100%;padding:7px 12px;border:1px solid var(--line,#e5e7eb);border-radius:9px;background:var(--surface-soft,#f3f5f9);color:var(--ink-2,#455166);font-family:inherit;font-size:12.5px;font-weight:600;line-height:1.3;white-space:nowrap;cursor:pointer;transition:background-color .15s ease,border-color .15s ease,color .15s ease}
.ec-btn:hover:not(:disabled){border-color:var(--line-strong,rgba(15,23,42,.14));background:var(--surface,#fff);color:var(--ink,#172033)}
.ec-btn:disabled{cursor:not-allowed;opacity:.55}
.ec-btn-primary{border-color:var(--accent,#4f63eb);background:var(--accent,#4f63eb);color:#fff}
.ec-btn-primary:hover:not(:disabled){border-color:var(--accent,#4f63eb);background:var(--accent,#4f63eb);color:#fff;filter:brightness(.97)}
.ec-btn-danger{border-color:color-mix(in srgb,var(--err,#d94862) 34%,var(--line,#e5e7eb));background:color-mix(in srgb,var(--err,#d94862) 7%,var(--surface,#fff));color:var(--err,#d94862)}
.ec-btn-mini{min-height:32px;padding:4px 10px;font-size:11.5px;border-radius:8px}
.ec-field{margin:0 0 12px;min-width:0;max-width:100%}
.ec-label{display:block;margin:0 0 6px;color:var(--ink-2,#455166);font-size:12px;font-weight:650;line-height:1.4}
.ec-hint{margin:6px 0 0;color:var(--ink-3,#7b8494);font-size:11px;line-height:1.5;overflow-wrap:anywhere}
.ec-input,.ec-select,.ec-textarea{display:block;width:100%;min-width:0;min-height:38px;margin:0;padding:8px 11px;border:1px solid var(--line,#e5e7eb);border-radius:9px;outline:0;background:var(--surface-soft,#f3f5f9);color:var(--ink,#172033);font-family:inherit;font-size:12.5px;line-height:1.45}
.ec-root input,.ec-root textarea,.ec-root select{font-size:13px}
.ec-textarea{min-height:88px;resize:vertical;overflow-wrap:anywhere}
.ec-input::placeholder,.ec-textarea::placeholder{color:var(--ink-3,#7b8494);opacity:1}
.ec-input:focus,.ec-select:focus,.ec-textarea:focus{border-color:var(--accent,#4f63eb);box-shadow:0 0 0 3px var(--accent-soft,rgba(79,99,235,.1))}
.ec-form-grid{display:grid;grid-template-columns:1fr 1fr;gap:0 12px}
.ec-form-grid .ec-field{grid-column:auto}
.ec-form-grid .ec-span2{grid-column:1 / -1}
.ec-check-row{display:flex;align-items:flex-start;gap:9px;min-height:38px;padding:8px 11px;border:1px solid var(--line,#e5e7eb);border-radius:9px;background:var(--surface-soft,#f3f5f9);cursor:pointer}
.ec-check-row input[type="checkbox"]{flex:none;width:16px;height:16px;margin:2px 0 0;accent-color:var(--accent,#4f63eb)}
.ec-check-label{min-width:0;font-size:12px;color:var(--ink-2,#455166);line-height:1.5;overflow-wrap:anywhere}
.ec-actions{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:9px;margin-top:4px}
/* ===== 徽章 / 状态胶囊 ===== */
.ec-badge{display:inline-flex;align-items:center;min-width:0;max-width:100%;padding:2px 8px;border:1px solid color-mix(in srgb,var(--accent,#4f63eb) 28%,var(--line,#e5e7eb));border-radius:999px;background:color-mix(in srgb,var(--accent,#4f63eb) 8%,var(--surface,#fff));color:var(--accent,#4f63eb);font-size:10.5px;font-weight:650;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ec-badge.is-space{border-color:var(--line,#e5e7eb);background:var(--surface-soft,#f3f5f9);color:var(--ink-3,#7b8494)}
.ec-pill{flex:none;display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:600;line-height:1.3;border:1px solid var(--line,#e5e7eb);background:var(--surface-soft,#f3f5f9);color:var(--ink-3,#7b8494)}
.ec-pill.is-done{border-color:color-mix(in srgb,var(--ok,#13966b) 32%,var(--line,#e5e7eb));background:color-mix(in srgb,var(--ok,#13966b) 9%,var(--surface,#fff));color:var(--ok,#13966b)}
.ec-pill.is-fail{border-color:color-mix(in srgb,var(--err,#d94862) 30%,var(--line,#e5e7eb));background:color-mix(in srgb,var(--err,#d94862) 8%,var(--surface,#fff));color:var(--err,#d94862)}
.ec-pill.is-run{border-color:color-mix(in srgb,var(--accent,#4f63eb) 30%,var(--line,#e5e7eb));background:color-mix(in srgb,var(--accent,#4f63eb) 8%,var(--surface,#fff));color:var(--accent,#4f63eb)}
.ec-pill.is-warn{border-color:color-mix(in srgb,var(--warn,#d48216) 30%,var(--line,#e5e7eb));background:color-mix(in srgb,var(--warn,#d48216) 10%,var(--surface,#fff));color:var(--warn,#d48216)}
/* ===== 触发器卡片 ===== */
.ec-section-title{margin:2px 0 10px;font-size:12.5px;font-weight:650;color:var(--ink,#172033)}
.ec-card{margin:0 0 10px;padding:11px 12px;border:1px solid var(--line,#e5e7eb);border-radius:12px;background:var(--surface,#fff);box-shadow:var(--card-shadow,0 1px 2px rgba(15,23,42,.025))}
.ec-card-top{display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap}
.ec-card-name{min-width:0;flex:1 1 auto;font-size:13px;font-weight:650;color:var(--ink,#172033);overflow-wrap:anywhere}
.ec-card-meta{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin:7px 0 0;min-width:0}
.ec-card-last{min-width:0;font-size:11.5px;color:var(--ink-3,#7b8494);overflow-wrap:anywhere}
.ec-card-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin:9px 0 0}
.ec-switch-row{flex:none;display:inline-flex;align-items:center;gap:7px;border:0;padding:4px 2px;background:transparent;color:var(--ink-3,#7b8494);font-family:inherit;font-size:11px;font-weight:600;cursor:pointer}
.ec-switch{position:relative;flex:none;width:34px;height:20px;border-radius:999px;background:var(--line,#d8dde6);transition:background-color .15s ease}
.ec-switch::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--surface,#fff);box-shadow:0 1px 3px rgba(15,23,42,.25);transition:transform .15s ease}
.ec-switch-row[aria-checked="true"] .ec-switch{background:var(--accent,#4f63eb)}
.ec-switch-row[aria-checked="true"] .ec-switch::after{transform:translateX(14px)}
/* ===== 复制按钮反馈：淡蓝高亮 + 弹簧绿勾 ===== */
.ec-copy-btn{border-color:color-mix(in srgb,var(--accent,#4f63eb) 34%,var(--line,#e5e7eb));background:color-mix(in srgb,var(--accent,#4f63eb) 6%,var(--surface,#fff));color:var(--accent,#4f63eb)}
.ec-copy-btn.is-copied{border-color:color-mix(in srgb,var(--accent,#4f63eb) 46%,var(--line,#e5e7eb));background:var(--accent-soft,rgba(79,99,235,.12))}
.ec-check{display:inline-flex;align-items:center;justify-content:center;color:var(--ok,#13966b);font-weight:700;animation:ec-spring .42s cubic-bezier(.34,1.56,.64,1)}
@keyframes ec-spring{0%{transform:scale(.3);opacity:0}55%{transform:scale(1.28);opacity:1}100%{transform:scale(1);opacity:1}}
/* ===== 结构化测试结果 / 审批结果 ===== */
.ec-result{margin:9px 0 0;padding:9px 11px;border:1px solid var(--line,#e5e7eb);border-radius:10px;background:var(--surface-soft,#f3f5f9);font-size:11.5px;color:var(--ink-2,#455166);overflow-wrap:anywhere}
.ec-result-title{margin:0 0 6px;font-weight:650;color:var(--ink,#172033)}
.ec-check-line{display:flex;align-items:flex-start;gap:6px;flex-wrap:wrap;margin:3px 0;min-width:0}
.ec-check-name{flex:none;font-weight:600;color:var(--ink-2,#455166)}
.ec-check-detail{min-width:0;flex:1 1 auto;color:var(--ink-3,#7b8494);overflow-wrap:anywhere}
.ec-approval{margin:9px 0 0;padding:10px 12px;border:1px solid color-mix(in srgb,var(--ok,#13966b) 30%,var(--line,#e5e7eb));border-radius:10px;background:color-mix(in srgb,var(--ok,#13966b) 7%,var(--surface,#fff));font-size:12px;color:var(--ink-2,#455166);overflow-wrap:anywhere}
.ec-approval-code{display:inline-flex;align-items:center;margin:6px 6px 0 0;padding:3px 9px;border:1px dashed color-mix(in srgb,var(--ok,#13966b) 44%,var(--line,#e5e7eb));border-radius:8px;color:var(--ok,#13966b);font-weight:700;letter-spacing:.04em}
.ec-error{margin:0 0 12px;padding:8px 10px;border:1px solid color-mix(in srgb,var(--err,#d94862) 28%,var(--line,#e5e7eb));border-radius:9px;background:color-mix(in srgb,var(--err,#d94862) 8%,var(--surface,#fff));color:var(--err,#d94862);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.ec-error[hidden]{display:none!important}
.ec-empty{margin:6px 0;padding:14px 12px;border:1px dashed var(--line,#e5e7eb);border-radius:12px;color:var(--ink-3,#7b8494);font-size:12px;line-height:1.6;text-align:center}
/* ===== 运行历史时间线 ===== */
.ec-timeline{display:flex;flex-direction:column;gap:0;margin:0;padding:0 0 0 14px;border-left:2px solid var(--line,#e5e7eb)}
.ec-run{position:relative;margin:0 0 10px;padding:9px 12px;border:1px solid var(--line,#e5e7eb);border-radius:11px;background:var(--surface,#fff)}
.ec-run::before{content:"";position:absolute;left:-20px;top:16px;width:8px;height:8px;border-radius:50%;background:var(--accent,#4f63eb);box-shadow:0 0 0 3px var(--surface,#fff)}
.ec-run-top{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.ec-run-time{flex:none;font-size:11px;color:var(--ink-3,#7b8494);white-space:nowrap}
.ec-run-summary{min-width:0;flex:1 1 100%;font-size:12px;color:var(--ink,#172033);overflow-wrap:anywhere}
.ec-run-meta{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:5px;min-width:0;font-size:11px;color:var(--ink-3,#7b8494)}
/* ===== 凭据隔离库 ===== */
.ec-secret-card{display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap;margin:0 0 8px;padding:10px 12px;border:1px solid var(--line,#e5e7eb);border-radius:11px;background:var(--surface,#fff)}
.ec-secret-main{min-width:0;flex:1 1 auto}
.ec-secret-name{font-size:12.5px;font-weight:650;color:var(--ink,#172033);overflow-wrap:anywhere}
.ec-secret-note{margin:4px 0 0;font-size:11px;color:var(--ink-3,#7b8494);line-height:1.5;overflow-wrap:anywhere}
.ec-divider{height:1px;margin:16px 0;background:var(--line,#e5e7eb)}
.ec-readonly-note{margin:0 0 10px;padding:8px 11px;border:1px dashed var(--line,#e5e7eb);border-radius:9px;font-size:11px;color:var(--ink-3,#7b8494);line-height:1.6;overflow-wrap:anywhere}
/* ===== 手机窄屏：底部抽屉；输入字号由智能分端规则控制 ===== */
@media (max-width:640px){
  .ec-mask{align-items:flex-end;padding:0}
  .ec-modal{max-width:100%;max-height:90vh;border:0;border-radius:16px 16px 0 0}
  .ec-head{padding:13px 14px 10px}
  .ec-modal-body{padding:10px 14px}
  .ec-btn,.ec-tab-btn{min-height:42px}
  .ec-form-grid{grid-template-columns:1fr}
}
/* 非苹果触屏文本输入 13.5px；仅苹果触屏保留 16px 防止 Safari 聚焦自动放大（下拉框不强制 16px）。 */
@media (pointer:coarse){:root:not(.is-apple-touch) .ec-root :is(input:not([type="checkbox"]):not([type="radio"]),textarea){font-size:13.5px}}
:root.is-apple-touch .ec-root :is(input:not([type="checkbox"]):not([type="radio"]),textarea){font-size:16px}
@media (pointer:coarse){.ec-btn,.ec-tab-btn{min-height:44px}}
/* 减少动态效果时关闭过渡与弹簧动画，状态变化仍以文字与颜色明确表达（全部样式零毛玻璃滤镜）。 */
@media (prefers-reduced-motion:reduce){
  .ec-track,.ec-viewport,.ec-pane,.ec-btn,.ec-tab-btn,.ec-switch,.ec-switch::after{transition:none!important;animation:none!important}
  .ec-check{animation:none!important}
}
`;
    const host = document.head || document.documentElement;
    if (host && typeof host.appendChild === 'function') host.appendChild(style);
  }

  // ---------- 简易开关组件（启停） ----------
  function buildSwitchRow(labelText, checked, onChange) {
    const row = makeElement('button', 'ec-switch-row');
    row.type = 'button';
    row.setAttribute('role', 'switch');
    row.setAttribute('aria-checked', checked ? 'true' : 'false');
    row.appendChild(makeElement('span', 'ec-switch'));
    row.appendChild(makeElement('span', '', labelText));
    row.setAttribute('aria-label', labelText);
    const track = row.firstChild;
    row.addEventListener('click', () => {
      const next = row.getAttribute('aria-checked') !== 'true';
      row.setAttribute('aria-checked', next ? 'true' : 'false');
      if (typeof onChange === 'function') onChange(next, row);
    });
    return row;
  }

  // ---------- 剪贴板：优先异步 API，被拒时回退 execCommand ----------
  async function copyText(text) {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard
        && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) { /* 权限被拒或非安全上下文，走 execCommand 兜底 */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
      if (typeof ta.remove === 'function') ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  // 复制成功反馈：淡蓝高亮 + 弹簧绿勾，1.8 秒后还原原按钮内容。
  function flashCopyFeedback(btn) {
    if (!btn || btn.__ecCopied) return;
    btn.__ecCopied = true;
    const prev = Array.prototype.slice.call(btn.childNodes);
    btn.classList.add('is-copied');
    const check = makeElement('span', 'ec-check', '✓');
    check.setAttribute('aria-hidden', 'true');
    btn.replaceChildren(check, makeElement('span', '', '已复制'));
    setTimeout(() => {
      btn.classList.remove('is-copied');
      try { btn.replaceChildren.apply(btn, prev); } catch (_) { /* 列表重绘后节点已失效，忽略 */ }
      btn.__ecCopied = false;
    }, 1800);
  }

  // ---------- 数据加载 ----------
  async function loadTriggers(silent) {
    const data = await apiCall('/api/events/triggers', { method: 'GET' });
    const list = data && Array.isArray(data.triggers) ? data.triggers : [];
    state.triggers = list.filter((item) => item && typeof item === 'object');
    // chromium_available：网页盯守「本机 Chromium 渲染」开关的状态来源。
    state.chromiumAvailable = data && typeof data === 'object'
      ? (data.chromium_available === undefined ? null : Boolean(data.chromium_available))
      : null;
    renderTriggersPane();
    if (!silent) return;
  }

  async function loadRuns() {
    const data = await apiCall('/api/events/runs', { method: 'GET' });
    const list = data && Array.isArray(data.runs) ? data.runs : [];
    state.runs = list.filter((item) => item && typeof item === 'object');
    renderRunsPane();
  }

  // 凭据状态归一化：兼容数组与 {key: {...}} 两种返回形态；只保留脱敏字段。
  function normalizeSecrets(data) {
    const out = [];
    const raw = data && typeof data === 'object' ? (data.secrets || data.items) : null;
    if (Array.isArray(raw)) {
      raw.forEach((item) => {
        if (item && typeof item === 'object' && item.key) out.push({
          key: String(item.key),
          configured: Boolean(item.configured ?? item.has_value),
          kind: String(item.kind || ''),
          updated_at: item.updated_at || null,
        });
      });
    } else if (raw && typeof raw === 'object') {
      Object.keys(raw).forEach((key) => {
        const item = raw[key];
        out.push({
          key: String(key),
          configured: typeof item === 'object' ? Boolean(item && (item.configured ?? item.has_value)) : Boolean(item),
          kind: typeof item === 'object' && item ? String(item.kind || '') : '',
          updated_at: typeof item === 'object' && item ? (item.updated_at || null) : null,
        });
      });
    }
    return out;
  }

  async function loadSecrets() {
    const data = await apiCall('/api/connectors/secrets', { method: 'GET' });
    state.secrets = normalizeSecrets(data);
    renderConnectorsPane();
  }

  // 打开状态下静默刷新触发器与运行历史（WS 推送 / 手动刷新共用）。
  async function refreshLists(silent) {
    if (!state.sheetOpen) return;
    const jobs = [loadTriggers(true), loadRuns()];
    if (state.activeTab === 'connectors') jobs.push(loadSecrets());
    try { await Promise.all(jobs); } catch (error) {
      if (!silent) toast('刷新失败' + (error && error.message ? '：' + error.message : ''), 'err');
    }
  }

  // ---------- 页签 1：事件触发器 ----------
  function ensureFormContainer(pane) {
    let form = pane.querySelector('[data-ec-trigger-form]');
    if (!form) {
      form = makeElement('div', 'ec-card');
      form.setAttribute('data-ec-trigger-form', '');
      form.hidden = true;
      const list = pane.querySelector('[data-ec-trigger-list]');
      pane.insertBefore(form, list || null);
    }
    return form;
  }

  function chromiumStatusPill() {
    // chromium_available 状态胶囊：未知 / 可用 / 未检测到。
    if (state.chromiumAvailable === true) return { text: '本机 Chromium 可用', cls: 'ec-pill is-done' };
    if (state.chromiumAvailable === false) return { text: '未检测到 Chromium', cls: 'ec-pill is-warn' };
    return { text: 'Chromium 状态未知', cls: 'ec-pill' };
  }

  function buildTriggerForm(pane, trigger) {
    // trigger 为空表示新建；否则预填编辑。
    const form = ensureFormContainer(pane);
    form.replaceChildren();
    form.hidden = false;
    const isEdit = Boolean(trigger && trigger.id);
    const type = String((trigger && (trigger.trigger_type || trigger.type)) || 'webhook');

    form.appendChild(makeElement('p', 'ec-section-title', isEdit ? '编辑触发器' : '新建触发器'));

    // 名称
    const fieldName = makeElement('div', 'ec-field');
    fieldName.appendChild(makeElement('span', 'ec-label', '名称'));
    const nameInp = makeElement('input', 'ec-input');
    nameInp.type = 'text';
    nameInp.setAttribute('data-ec-field', 'name');
    nameInp.placeholder = '输入规则名称';
    nameInp.maxLength = 80;
    nameInp.value = String((trigger && trigger.name) || '');
    fieldName.appendChild(nameInp);
    form.appendChild(fieldName);

    // 类型分段按钮
    const fieldType = makeElement('div', 'ec-field');
    fieldType.appendChild(makeElement('span', 'ec-label', '触发类型'));
    const seg = makeElement('div', 'ec-tabs');
    seg.style.margin = '0';
    let currentType = TYPE_META[type] ? type : 'webhook';
    const typeHint = makeElement('p', 'ec-hint', TYPE_META[currentType].hint);
    const paintSeg = () => {
      seg.replaceChildren();
      ['webhook', 'web_watch', 'email_imap'].forEach((key) => {
        const btn = makeElement('button', 'ec-tab-btn');
        btn.type = 'button';
        btn.setAttribute('data-ec-ttype', key);
        btn.textContent = TYPE_META[key].label;
        if (key === currentType) btn.classList.add('is-selected');
        btn.addEventListener('click', () => {
          if (currentType === key) return;
          currentType = key;
          paintSeg();
          typeHint.textContent = TYPE_META[key].hint;
          renderTypeFields();
        });
        seg.appendChild(btn);
      });
    };
    paintSeg();
    fieldType.appendChild(seg);
    fieldType.appendChild(typeHint);
    form.appendChild(fieldType);

    // 类型相关配置区（webhook 提示 / web_watch URL+Chromium / email_imap IMAP 参数）
    const typeBox = makeElement('div', '');
    form.appendChild(typeBox);

    // 网页盯守：目标 URL + Chromium 无头开关
    let urlInp = null;
    let useBrowserChk = null;
    let chromiumPill = null;
    function buildWebWatchFields(existing) {
      const fUrl = makeElement('div', 'ec-field');
      fUrl.appendChild(makeElement('span', 'ec-label', '目标页面 URL（公网 http/https）'));
      urlInp = makeElement('input', 'ec-input');
      urlInp.type = 'url';
      urlInp.setAttribute('data-ec-field', 'url');
      urlInp.placeholder = '输入监听地址';
      urlInp.value = String((existing && existing.url) || '');
      fUrl.appendChild(urlInp);
      typeBox.appendChild(fUrl);
      const fBrowser = makeElement('div', 'ec-field');
      const row = makeElement('label', 'ec-check-row');
      useBrowserChk = makeElement('input');
      useBrowserChk.type = 'checkbox';
      useBrowserChk.setAttribute('data-ec-field', 'use_browser');
      useBrowserChk.checked = Boolean(existing && existing.use_browser);
      row.appendChild(useBrowserChk);
      const label = makeElement('span', 'ec-check-label', '使用本机 Chromium 渲染动态页面（JS 渲染后再抓取）');
      row.appendChild(label);
      fBrowser.appendChild(row);
      chromiumPill = makeElement('span', chromiumStatusPill().cls, chromiumStatusPill().text);
      chromiumPill.style.marginTop = '6px';
      chromiumPill.style.display = 'inline-flex';
      fBrowser.appendChild(chromiumPill);
      typeBox.appendChild(fBrowser);
    }

    // 邮箱只读监听：IMAP 连接与过滤参数
    let imap = {};
    function buildImapFields(existing) {
      const grid = makeElement('div', 'ec-form-grid');
      const mk = (label, key, placeholder, value, type) => {
        const f = makeElement('div', 'ec-field');
        f.appendChild(makeElement('span', 'ec-label', label));
        const inp = makeElement('input', 'ec-input');
        inp.type = type || 'text';
        inp.setAttribute('data-ec-field', key);
        inp.placeholder = placeholder || '';
        inp.value = String(value == null ? '' : value);
        imap[key] = inp;
        f.appendChild(inp);
        grid.appendChild(f);
      };
      mk('IMAP 主机', 'host', '输入 IMAP 主机地址', existing && existing.host);
      mk('端口', 'port', '993', (existing && existing.port) || 993, 'number');
      const fSpan = makeElement('div', 'ec-field ec-span2');
      fSpan.appendChild(makeElement('span', 'ec-label', '邮箱文件夹'));
      imap.folder = makeElement('input', 'ec-input');
      imap.folder.type = 'text';
      imap.folder.setAttribute('data-ec-field', 'folder');
      imap.folder.placeholder = 'INBOX';
      imap.folder.value = String((existing && existing.folder) || 'INBOX');
      fSpan.appendChild(imap.folder);
      grid.appendChild(fSpan);
      mk('发件人包含（可空）', 'sender_contains', '', existing && existing.sender_contains);
      mk('主题包含（可空）', 'subject_contains', '', existing && existing.subject_contains);
      typeBox.appendChild(grid);
      typeBox.appendChild(makeElement('p', 'ec-hint',
        '凭据引用凭据隔离库中的 imap_email（只读巡检，绝不删改邮件）。'));
    }

    function renderTypeFields() {
      typeBox.replaceChildren();
      urlInp = null; useBrowserChk = null; chromiumPill = null; imap = {};
      const existing = (trigger && trigger.config && typeof trigger.config === 'object') ? trigger.config : {};
      if (currentType === 'web_watch') {
        buildWebWatchFields(existing);
      } else if (currentType === 'email_imap') {
        buildImapFields(existing);
        typeBox.appendChild(makeElement('p', 'ec-hint', 'IMAP 走只读模式按 UID 增量拉新，首次巡检仅记录基线。'));
      } else if (currentType === 'webhook') {
        typeBox.appendChild(makeElement('p', 'ec-readonly-note',
          'Webhook 入站：保存后由系统生成回调地址，可在卡片上「复制 Webhook 地址」一键获取；'
          + '已配置验签凭据时按 HMAC-SHA256 或 Bearer Token 恒定时间验签。'));
      }
    }
    renderTypeFields();

    // 关联空间
    const fieldSpace = makeElement('div', 'ec-field');
    fieldSpace.appendChild(makeElement('span', 'ec-label', '关联空间（可空）'));
    const spaceInp = makeElement('input', 'ec-input');
    spaceInp.type = 'text';
    spaceInp.setAttribute('data-ec-field', 'space_id');
    spaceInp.placeholder = '触发后优先刷新的空间标识';
    spaceInp.value = String((trigger && (trigger.space_id || (trigger.config && trigger.config.space_id))) || '');
    fieldSpace.appendChild(spaceInp);
    form.appendChild(fieldSpace);

    // 权限口径提示：只读巡检 + 写操作走审批。
    form.appendChild(makeElement('p', 'ec-hint',
      '权限口径：触发器默认只做只读巡检；新增/修改配置等写操作与代发邮件等敏感动作一律先进入动作审批闸门确认后执行。'));

    // 错误提示与操作区
    const errBox = makeElement('div', 'ec-error');
    errBox.hidden = true;
    errBox.setAttribute('role', 'alert');
    form.appendChild(errBox);
    const showError = (text) => { errBox.textContent = String(text || ''); errBox.hidden = !text; };

    const actions = makeElement('div', 'ec-actions');
    const cancelBtn = makeElement('button', 'ec-btn', '取消');
    cancelBtn.type = 'button';
    cancelBtn.setAttribute('data-ec-action', 'cancel-form');
    const saveBtn = makeElement('button', 'ec-btn ec-btn-primary', isEdit ? '保存修改' : '创建触发器');
    saveBtn.type = 'button';
    saveBtn.setAttribute('data-ec-action', 'save-trigger');
    actions.appendChild(cancelBtn);
    actions.appendChild(saveBtn);
    form.appendChild(actions);

    cancelBtn.addEventListener('click', () => {
      form.hidden = true;
      form.replaceChildren();
      state.editingId = null;
    });

    saveBtn.addEventListener('click', async () => {
      if (saveBtn.disabled) return;
      const name = String(nameInp.value || '').trim();
      if (!name) { showError('请填写触发器名称'); return; }
      const config = {};
      if (currentType === 'web_watch') {
        const url = String((urlInp && urlInp.value) || '').trim();
        if (!url) { showError('网页变化巡检需要填写目标页面 URL'); return; }
        config.url = url;
        config.use_browser = Boolean(useBrowserChk && useBrowserChk.checked);
      } else if (currentType === 'email_imap') {
        const host = String((imap.host && imap.host.value) || '').trim();
        if (!host) { showError('邮箱只读监听需要填写 IMAP 主机'); return; }
        config.host = host;
        const port = parseInt(String((imap.port && imap.port.value) || '993'), 10);
        if (Number.isFinite(port) && port > 0) config.port = port;
        config.folder = String((imap.folder && imap.folder.value) || 'INBOX').trim() || 'INBOX';
        if (imap.sender_contains) config.sender_contains = String(imap.sender_contains.value || '').trim();
        if (imap.subject_contains) config.subject_contains = String(imap.subject_contains.value || '').trim();
      }
      const spaceId = String(spaceInp.value || '').trim();
      if (spaceId) config.space_id = spaceId;
      const payload = { name, trigger_type: currentType, config, enabled: true };
      const editing = state.editingId;
      saveBtn.disabled = true;
      saveBtn.textContent = '保存中…';
      try {
        if (editing) {
          await apiCall('/api/events/triggers/' + encodeURIComponent(editing), {
            method: 'PATCH', body: JSON.stringify(payload),
          });
        } else {
          await apiCall('/api/events/triggers', { method: 'POST', body: JSON.stringify(payload) });
        }
        form.hidden = true;
        form.replaceChildren();
        state.editingId = null;
        toast(editing ? '触发器已更新' : '触发器已创建', 'ok');
        await refreshLists(true);
      } catch (error) {
        showError('保存失败' + (error && error.message ? '：' + error.message : '') + '，请稍后重试');
      } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = editing ? '保存修改' : '创建触发器';
      }
    });
    return form;
  }

  function renderTriggersPane() {
    const pane = state.panes.triggers;
    if (!pane || !state.sheetOpen) return;
    let list = pane.querySelector('[data-ec-trigger-list]');
    if (!list) return;
    list.replaceChildren();

    if (!state.triggers.length) {
      list.appendChild(makeElement('div', 'ec-empty',
        '还没有触发器。点击「新建触发器」接入 Webhook 入站、网页变化巡检或邮箱只读监听。'));
      return;
    }
    state.triggers.forEach((trigger) => {
      list.appendChild(buildTriggerCard(trigger));
    });
  }

  function buildTriggerCard(trigger) {
    const id = String(trigger.id || '');
    const type = String(trigger.trigger_type || trigger.type || '');
    const meta = TYPE_META[type] || { label: type || '未知类型' };
    const card = makeElement('div', 'ec-card');
    card.setAttribute('data-ec-trigger-id', id);

    const top = makeElement('div', 'ec-card-top');
    const name = makeElement('span', 'ec-card-name', String(trigger.name || '未命名触发器'));
    top.appendChild(name);
    top.appendChild(makeElement('span', 'ec-badge', meta.label));
    // 启停开关：切换即 PATCH enabled。
    const enabled = trigger.enabled !== false;
    const switchRow = buildSwitchRow(enabled ? '已启用' : '已停用', enabled, async (next, row) => {
      row.disabled = true;
      try {
        await apiCall('/api/events/triggers/' + encodeURIComponent(id), {
          method: 'PATCH', body: JSON.stringify({ enabled: next }),
        });
        toast(next ? '触发器已启用' : '触发器已停用', 'ok');
        await loadTriggers(true);
      } catch (error) {
        row.setAttribute('aria-checked', next ? 'false' : 'true');
        toast('切换失败' + (error && error.message ? '：' + error.message : ''), 'err');
      } finally {
        row.disabled = false;
      }
    });
    switchRow.setAttribute('data-ec-action', 'toggle');
    top.appendChild(switchRow);
    card.appendChild(top);

    const metaRow = makeElement('div', 'ec-card-meta');
    const spaceId = String(trigger.space_id || (trigger.config && trigger.config.space_id) || '');
    if (spaceId) {
      metaRow.appendChild(makeElement('span', 'ec-badge is-space', '空间 ' + spaceId));
    }
    const chip = statusChip(trigger.last_status);
    metaRow.appendChild(makeElement('span', 'ec-pill ' + chip.cls, chip.label));
    card.appendChild(metaRow);

    const lastText = trigger.last_summary
      ? ('上次巡检：' + String(trigger.last_summary))
      : (trigger.last_run_at ? ('上次巡检：' + fmtTime(trigger.last_run_at)) : '尚未巡检');
    card.appendChild(makeElement('div', 'ec-card-last', lastText));

    // 操作区：复制 Webhook 地址（webhook 专属）/ 立即测试 / 编辑 / 删除
    const actions = makeElement('div', 'ec-card-actions');
    if (type === 'webhook') {
      const copyBtn = makeElement('button', 'ec-btn ec-btn-mini ec-copy-btn', '复制 Webhook 地址');
      copyBtn.type = 'button';
      copyBtn.setAttribute('data-ec-action', 'copy-hook');
      copyBtn.addEventListener('click', async () => {
        const hookUrl = (window.location && window.location.origin ? window.location.origin : '')
          + '/api/events/triggers/' + encodeURIComponent(id) + '/hook';
        const ok = await copyText(hookUrl);
        if (ok) flashCopyFeedback(copyBtn);
        toast(ok ? 'Webhook 回调地址已复制到剪贴板' : '复制失败，请手动复制', ok ? 'ok' : 'err');
      });
      actions.appendChild(copyBtn);
    }
    const testBtn = makeElement('button', 'ec-btn ec-btn-mini', '立即测试');
    testBtn.type = 'button';
    testBtn.setAttribute('data-ec-action', 'test');
    const resultBox = makeElement('div', 'ec-result');
    resultBox.hidden = true;
    resultBox.setAttribute('data-ec-test-result', '');
    testBtn.addEventListener('click', async () => {
      if (testBtn.disabled) return;
      // loading 态：按钮禁用 + 文案切换，结果区先收起。
      testBtn.disabled = true;
      testBtn.textContent = '测试中…';
      resultBox.hidden = true;
      try {
        const data = await apiCall('/api/events/triggers/' + encodeURIComponent(id) + '/test', {
          method: 'POST', body: JSON.stringify({ dry_run: true }),
        });
        resultBox.replaceChildren();
        resultBox.appendChild(makeElement('p', 'ec-result-title',
          data && data.ok === true ? '测试通过（dry-run，不落任何状态）' : '测试未通过'));
        const checks = data && Array.isArray(data.checks) ? data.checks : [];
        checks.forEach((item) => {
          const line = makeElement('div', 'ec-check-line');
          line.appendChild(makeElement('span', 'ec-check-name', String(item.item || item.name || '检查项')));
          line.appendChild(makeElement('span', 'ec-pill ' + (item.ok ? 'is-done' : 'is-fail'), item.ok ? '通过' : '未通过'));
          line.appendChild(makeElement('span', 'ec-check-detail', String(item.detail || '')));
          resultBox.appendChild(line);
        });
        if (data && data.changed) {
          resultBox.appendChild(makeElement('p', 'ec-hint', '检测到页面变化：' + String((data.result && data.result.diff_excerpt) || '')));
        }
        resultBox.hidden = false;
      } catch (error) {
        resultBox.replaceChildren();
        resultBox.appendChild(makeElement('p', 'ec-result-title', '测试请求失败'));
        resultBox.appendChild(makeElement('p', 'ec-hint', String(error && error.message || '请稍后重试')));
        resultBox.hidden = false;
      } finally {
        testBtn.disabled = false;
        testBtn.textContent = '立即测试';
      }
    });
    actions.appendChild(testBtn);

    const editBtn = makeElement('button', 'ec-btn ec-btn-mini', '编辑');
    editBtn.type = 'button';
    editBtn.setAttribute('data-ec-action', 'edit');
    editBtn.addEventListener('click', () => {
      const pane = state.panes.triggers;
      if (!pane) return;
      state.editingId = id;
      const form = buildTriggerForm(pane, trigger);
      if (typeof form.scrollIntoView === 'function') form.scrollIntoView({ block: 'nearest' });
    });
    actions.appendChild(editBtn);

    // 删除：内联二次确认，避免误触。
    const delBtn = makeElement('button', 'ec-btn ec-btn-mini ec-btn-danger', '删除');
    delBtn.type = 'button';
    delBtn.setAttribute('data-ec-action', 'delete');
    const confirmWrap = makeElement('span', '');
    confirmWrap.hidden = true;
    const confirmBtn = makeElement('button', 'ec-btn ec-btn-mini ec-btn-danger', '确认删除？');
    confirmBtn.type = 'button';
    confirmBtn.setAttribute('data-ec-action', 'confirm-delete');
    const cancelDelBtn = makeElement('button', 'ec-btn ec-btn-mini', '取消');
    cancelDelBtn.type = 'button';
    confirmWrap.appendChild(confirmBtn);
    confirmWrap.appendChild(cancelDelBtn);
    delBtn.addEventListener('click', () => { confirmWrap.hidden = false; delBtn.disabled = true; });
    cancelDelBtn.addEventListener('click', () => { confirmWrap.hidden = true; delBtn.disabled = false; });
    confirmBtn.addEventListener('click', async () => {
      confirmBtn.disabled = true;
      try {
        await apiCall('/api/events/triggers/' + encodeURIComponent(id), { method: 'DELETE' });
        toast('触发器已删除', 'ok');
        await refreshLists(true);
      } catch (error) {
        toast('删除失败' + (error && error.message ? '：' + error.message : ''), 'err');
        confirmBtn.disabled = false;
      }
    });
    actions.appendChild(delBtn);
    actions.appendChild(confirmWrap);
    card.appendChild(actions);
    card.appendChild(resultBox);
    return card;
  }

  // ---------- 页签 2：运行历史 ----------
  function renderRunsPane() {
    const pane = state.panes.runs;
    if (!pane || !state.sheetOpen) return;
    let box = pane.querySelector('[data-ec-runs-list]');
    if (!box) return;
    box.replaceChildren();
    if (!state.runs.length) {
      box.appendChild(makeElement('div', 'ec-empty', '暂无运行记录。触发器巡检与 Webhook 回调都会在这里留下时间线。'));
      return;
    }
    const timeline = makeElement('div', 'ec-timeline');
    state.runs.forEach((run) => {
      const item = makeElement('div', 'ec-run');
      item.setAttribute('data-ec-run-id', String(run.id || ''));
      const top = makeElement('div', 'ec-run-top');
      top.appendChild(makeElement('span', 'ec-run-time', fmtTime(run.created_at || run.started_at)));
      const chip = runStatusChip(run.status);
      top.appendChild(makeElement('span', 'ec-pill ' + chip.cls, chip.label));
      const typeMeta = TYPE_META[String(run.run_type || '')];
      if (typeMeta) top.appendChild(makeElement('span', 'ec-badge', typeMeta.label));
      item.appendChild(top);
      item.appendChild(makeElement('div', 'ec-run-summary', String(run.summary || '(无摘要)')));
      const meta = makeElement('div', 'ec-run-meta');
      const duration = fmtDuration(run.duration_ms);
      if (duration) meta.appendChild(makeElement('span', '', '耗时 ' + duration));
      if (run.thread_id) meta.appendChild(makeElement('span', '', '关联会话 ' + String(run.thread_id)));
      if (run.approval_code) {
        const code = makeElement('span', 'ec-approval-code', '审批码 ' + String(run.approval_code));
        code.style.marginTop = '0';
        meta.appendChild(code);
      }
      if (meta.childNodes.length) item.appendChild(meta);
      timeline.appendChild(item);
    });
    box.appendChild(timeline);
  }

  // ---------- 页签 3：连接器与安全凭据 ----------
  function renderConnectorsPane() {
    const pane = state.panes.connectors;
    if (!pane || !state.sheetOpen) return;

    // —— 上半区：凭据隔离库卡片（只展示脱敏提示 + configured 状态）——
    const list = pane.querySelector('[data-ec-secret-list]');
    if (list) {
      list.replaceChildren();
      const configuredMap = {};
      state.secrets.forEach((item) => { configuredMap[item.key] = item; });
      Object.keys(SECRET_META).forEach((key) => {
        const meta = SECRET_META[key];
        const item = configuredMap[key] || { configured: false };
        const card = makeElement('div', 'ec-secret-card');
        card.setAttribute('data-ec-secret-key', key);
        const main = makeElement('div', 'ec-secret-main');
        const nameRow = makeElement('div', '');
        nameRow.style.display = 'flex';
        nameRow.style.alignItems = 'center';
        nameRow.style.flexWrap = 'wrap';
        nameRow.style.gap = '6px';
        nameRow.appendChild(makeElement('span', 'ec-secret-name', meta.label));
        nameRow.appendChild(makeElement('span', 'ec-pill ' + (item.configured ? 'is-done' : ''), item.configured ? '已配置' : '未配置'));
        main.appendChild(nameRow);
        main.appendChild(makeElement('p', 'ec-secret-note', meta.hint));
        main.appendChild(makeElement('p', 'ec-secret-note',
          item.configured
            ? '已配置（内容脱敏存储，前端绝不回显明文）'
            : '尚未配置。在下方表单选择该键并保存即可，保存后输入框立即清空。'));
        card.appendChild(main);
        if (item.configured) {
          // 删除凭据：内联二次确认。
          const delWrap = makeElement('div', '');
          delWrap.style.flex = 'none';
          const delBtn = makeElement('button', 'ec-btn ec-btn-mini ec-btn-danger', '删除');
          delBtn.type = 'button';
          delBtn.setAttribute('data-ec-action', 'delete-secret');
          const confirmBtn = makeElement('button', 'ec-btn ec-btn-mini ec-btn-danger', '确认删除？');
          confirmBtn.type = 'button';
          confirmBtn.hidden = true;
          delBtn.addEventListener('click', () => { delBtn.hidden = true; confirmBtn.hidden = false; });
          confirmBtn.addEventListener('click', async () => {
            confirmBtn.disabled = true;
            try {
              await apiCall('/api/connectors/secrets/' + encodeURIComponent(key), { method: 'DELETE' });
              toast('凭据已删除', 'ok');
              await loadSecrets();
            } catch (error) {
              toast('删除失败' + (error && error.message ? '：' + error.message : ''), 'err');
              confirmBtn.disabled = false;
            }
          });
          delWrap.appendChild(delBtn);
          delWrap.appendChild(confirmBtn);
          card.appendChild(delWrap);
        }
        list.appendChild(card);
      });
    }
  }

  function buildConnectorsForms(pane) {
    // —— 凭据保存表单：PUT 只写不读，保存后立即清空输入框，绝不回显 ——
    const secretForm = pane.querySelector('[data-ec-secret-form]');
    if (secretForm) {
      const keySel = makeElement('select', 'ec-select');
      keySel.setAttribute('data-ec-field', 'secret_key');
      keySel.setAttribute('aria-label', '凭据键');
      Object.keys(SECRET_META).forEach((key) => {
        const opt = makeElement('option', '', SECRET_META[key].label);
        opt.value = key;
        keySel.appendChild(opt);
      });
      const keyField = makeElement('div', 'ec-field');
      keyField.appendChild(makeElement('span', 'ec-label', '凭据键'));
      keyField.appendChild(keySel);

      const valInp = makeElement('input', 'ec-input');
      valInp.type = 'password';
      valInp.setAttribute('data-ec-field', 'secret_value');
      valInp.setAttribute('autocomplete', 'new-password');
      valInp.placeholder = '粘贴密钥或密码（保存后立即清空，绝不回显）';
      const valField = makeElement('div', 'ec-field');
      valField.appendChild(makeElement('span', 'ec-label', '凭据内容（只写）'));
      valField.appendChild(valInp);
      valField.appendChild(makeElement('p', 'ec-hint',
        '凭据加密存入隔离库；GET 接口只返回 configured 状态，前端永不缓存或回显明文。'));

      const errBox = makeElement('div', 'ec-error');
      errBox.hidden = true;
      errBox.setAttribute('role', 'alert');
      const saveBtn = makeElement('button', 'ec-btn ec-btn-primary', '保存凭据（覆盖）');
      saveBtn.type = 'button';
      saveBtn.setAttribute('data-ec-action', 'save-secret');
      const actions = makeElement('div', 'ec-actions');
      actions.style.justifyContent = 'flex-start';
      actions.appendChild(saveBtn);
      saveBtn.addEventListener('click', async () => {
        if (saveBtn.disabled) return;
        errBox.textContent = ''; errBox.hidden = true;
        const key = String(keySel.value || '');
        const value = String(valInp.value || '');
        if (!key) { errBox.textContent = '请选择凭据键'; errBox.hidden = false; return; }
        if (!value.trim()) { errBox.textContent = '请粘贴凭据内容（密码 / API Key / 密钥）'; errBox.hidden = false; return; }
        saveBtn.disabled = true;
        saveBtn.textContent = '保存中…';
        try {
          // PUT 只写：请求体只带新值；成功后立即清空输入框，页面任何位置都不回显明文。
          await apiCall('/api/connectors/secrets/' + encodeURIComponent(key), {
            method: 'PUT', body: JSON.stringify({ value }),
          });
          valInp.value = '';
          toast('凭据已保存（已脱敏，不回显）', 'ok');
          await loadSecrets();
        } catch (error) {
          errBox.textContent = '保存失败' + (error && error.message ? '：' + error.message : '') + '，请稍后重试';
          errBox.hidden = false;
        } finally {
          saveBtn.disabled = false;
          saveBtn.textContent = '保存凭据（覆盖）';
        }
      });

      secretForm.replaceChildren();
      secretForm.appendChild(makeElement('p', 'ec-section-title', '凭据隔离库（只写不回显）'));
      secretForm.appendChild(keyField);
      secretForm.appendChild(valField);
      secretForm.appendChild(errBox);
      secretForm.appendChild(actions);
    }

    // —— 受控发信申请表单：提交动作审批闸门，展示审批短码 ——
    const sendForm = pane.querySelector('[data-ec-send-form]');
    if (sendForm) {
      const toInp = makeElement('input', 'ec-input');
      toInp.type = 'email';
      toInp.setAttribute('data-ec-field', 'send_to');
      toInp.placeholder = '输入收件人邮箱';
      const toField = makeElement('div', 'ec-field');
      toField.appendChild(makeElement('span', 'ec-label', '收件人'));
      toField.appendChild(toInp);

      const subjInp = makeElement('input', 'ec-input');
      subjInp.type = 'text';
      subjInp.setAttribute('data-ec-field', 'send_subject');
      subjInp.placeholder = '邮件主题';
      const subjField = makeElement('div', 'ec-field');
      subjField.appendChild(makeElement('span', 'ec-label', '主题'));
      subjField.appendChild(subjInp);

      const bodyTa = makeElement('textarea', 'ec-textarea');
      bodyTa.setAttribute('data-ec-field', 'send_body');
      bodyTa.placeholder = '邮件正文（纯文本）';
      const bodyField = makeElement('div', 'ec-field');
      bodyField.appendChild(makeElement('span', 'ec-label', '正文'));
      bodyField.appendChild(bodyTa);

      const refSel = makeElement('select', 'ec-select');
      refSel.setAttribute('data-ec-field', 'credential_ref');
      refSel.setAttribute('aria-label', '发信凭据引用');
      [['smtp_email', '引用 smtp_email（SMTP 发信）'], ['resend_email', '引用 resend_email（Resend API）']]
        .forEach(([value, label]) => {
          const opt = makeElement('option', '', label);
          opt.value = value;
          refSel.appendChild(opt);
        });
      const refField = makeElement('div', 'ec-field');
      refField.appendChild(makeElement('span', 'ec-label', '凭据引用'));
      refField.appendChild(refSel);
      refField.appendChild(makeElement('p', 'ec-hint',
        '执行器只按凭据引用从隔离库取凭据，明文密钥全程不进入会话上下文。'));

      const errBox = makeElement('div', 'ec-error');
      errBox.hidden = true;
      errBox.setAttribute('role', 'alert');
      const submitBtn = makeElement('button', 'ec-btn ec-btn-primary', '提交发信审批');
      submitBtn.type = 'button';
      submitBtn.setAttribute('data-ec-action', 'send-email');

      // 审批结果区：提交成功后展示审批闸门提示与审批短码。
      const approvalBox = makeElement('div', 'ec-approval');
      approvalBox.hidden = true;
      approvalBox.setAttribute('data-ec-approval-result', '');

      submitBtn.addEventListener('click', async () => {
        if (submitBtn.disabled) return;
        errBox.textContent = ''; errBox.hidden = true;
        approvalBox.hidden = true;
        const to = String(toInp.value || '').trim();
        const subject = String(subjInp.value || '').trim();
        const body = String(bodyTa.value || '');
        if (!to || to.indexOf('@') < 1) { errBox.textContent = '请填写有效的收件人邮箱'; errBox.hidden = false; return; }
        if (!subject) { errBox.textContent = '请填写邮件主题'; errBox.hidden = false; return; }
        submitBtn.disabled = true;
        submitBtn.textContent = '提交中…';
        try {
          const data = await apiCall('/api/connectors/send-email-request', {
            method: 'POST',
            body: JSON.stringify({ to, subject, body, credential_ref: String(refSel.value || '') }),
          });
          approvalBox.replaceChildren();
          approvalBox.appendChild(makeElement('div', '', '发信申请已提交至动作审批闸门：审批通过后才会实际外发，未审批绝不发信。'));
          const code = String((data && (data.approval_code || data.code)) || '');
          if (code) {
            approvalBox.appendChild(makeElement('span', 'ec-approval-code', '审批码 ' + code));
          }
          const jumpBtn = makeElement('button', 'ec-btn ec-btn-mini', '前往审批中心');
          jumpBtn.type = 'button';
          jumpBtn.setAttribute('data-ec-action', 'open-approvals');
          jumpBtn.addEventListener('click', () => openApprovalCenter());
          approvalBox.appendChild(jumpBtn);
          approvalBox.hidden = false;
          toast('发信申请已提交审批', 'ok');
        } catch (error) {
          errBox.textContent = '提交失败' + (error && error.message ? '：' + error.message : '') + '，请稍后重试';
          errBox.hidden = false;
        } finally {
          submitBtn.disabled = false;
          submitBtn.textContent = '提交发信审批';
        }
      });

      sendForm.replaceChildren();
      sendForm.appendChild(makeElement('p', 'ec-section-title', '受控发信申请（经动作审批闸门）'));
      sendForm.appendChild(makeElement('p', 'ec-readonly-note',
        '外发邮件属于敏感写操作：此处只提交申请，实际发送由审批闸门批准后的受控执行器完成。'));
      sendForm.appendChild(toField);
      sendForm.appendChild(subjField);
      sendForm.appendChild(bodyField);
      sendForm.appendChild(refField);
      sendForm.appendChild(errBox);
      sendForm.appendChild(submitBtn);
      sendForm.appendChild(approvalBox);
    }
  }

  // 跳转审批中心：优先宿主回调与宿主对象，最后广播自定义事件兜底。
  function openApprovalCenter() {
    const hooks = state.opts || {};
    if (typeof hooks.onOpenApprovals === 'function') {
      try { hooks.onOpenApprovals(); return; } catch (_) { /* 宿主回调异常不影响弹层 */ }
    }
    try {
      const center = window.TailAIApprovalCenter;
      if (center && typeof center.open === 'function') { center.open(); return; }
    } catch (_) {}
    try { window.dispatchEvent(new CustomEvent('tailai-open-approval-center')); } catch (_) {}
    toast('已发出打开审批中心事件', 'info');
  }

  // ---------- 弹层骨架：宿主 openSheet 优先，降级自带响应式弹窗 ----------
  function buildSheetRoot() {
    const root = makeElement('div', 'ec-root');
    root.setAttribute('data-ec-root', '');

    const errBox = makeElement('div', 'ec-error');
    errBox.hidden = true;
    errBox.setAttribute('role', 'alert');
    root.appendChild(errBox);
    state.globalError = (text) => {
      errBox.textContent = String(text || '');
      errBox.hidden = !text;
    };

    // 页签分段按钮
    const tabs = makeElement('div', 'ec-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '事件与连接器页签');
    TABS.forEach((tab) => {
      const btn = makeElement('button', 'ec-tab-btn');
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('data-ec-tab', tab.key);
      btn.textContent = tab.label;
      btn.addEventListener('click', () => switchTab(tab.key));
      state.segButtons[tab.key] = btn;
      tabs.appendChild(btn);
    });
    root.appendChild(tabs);

    // 分段槽轨道：3 个 pane，GPU 位移切换。
    const viewport = makeElement('div', 'ec-viewport');
    const track = makeElement('div', 'ec-track');
    state.track = track;
    state.viewport = viewport;
    TABS.forEach((tab) => {
      const pane = makeElement('div', 'ec-pane');
      pane.setAttribute('role', 'tabpanel');
      pane.setAttribute('data-ec-pane', tab.key);
      pane.setAttribute('aria-hidden', 'true');
      if (tab.key === 'triggers') {
        // 触发器页签：标题 + 新建入口 + 表单容器 + 卡片列表。
        const head = makeElement('div', 'ec-card-top');
        head.style.marginBottom = '10px';
        head.appendChild(makeElement('p', 'ec-section-title', '事件触发器'));
        const newBtn = makeElement('button', 'ec-btn ec-btn-mini', '新建触发器');
        newBtn.type = 'button';
        newBtn.setAttribute('data-ec-action', 'new-trigger');
        newBtn.addEventListener('click', () => {
          state.editingId = null;
          buildTriggerForm(pane, null);
        });
        head.appendChild(newBtn);
        pane.appendChild(head);
        const list = makeElement('div', '');
        list.setAttribute('data-ec-trigger-list', '');
        pane.appendChild(list);
      } else if (tab.key === 'runs') {
        const head = makeElement('div', 'ec-card-top');
        head.style.marginBottom = '10px';
        head.appendChild(makeElement('p', 'ec-section-title', '运行历史时间线'));
        const refreshBtn = makeElement('button', 'ec-btn ec-btn-mini', '刷新');
        refreshBtn.type = 'button';
        refreshBtn.setAttribute('data-ec-action', 'refresh-runs');
        refreshBtn.addEventListener('click', () => { void loadRuns().catch(() => toast('刷新失败', 'err')); });
        head.appendChild(refreshBtn);
        pane.appendChild(head);
        const list = makeElement('div', '');
        list.setAttribute('data-ec-runs-list', '');
        pane.appendChild(list);
      } else {
        const secretList = makeElement('div', '');
        secretList.setAttribute('data-ec-secret-list', '');
        pane.appendChild(secretList);
        const secretForm = makeElement('div', 'ec-card');
        secretForm.style.marginTop = '12px';
        secretForm.setAttribute('data-ec-secret-form', '');
        pane.appendChild(secretForm);
        const divider = makeElement('div', 'ec-divider');
        pane.appendChild(divider);
        const sendForm = makeElement('div', '');
        sendForm.setAttribute('data-ec-send-form', '');
        pane.appendChild(sendForm);
        // 容器就位后立即构建「凭据保存」与「受控发信申请」两套表单（幂等重建）。
        buildConnectorsForms(pane);
      }
      state.panes[tab.key] = pane;
      track.appendChild(pane);
    });
    viewport.appendChild(track);
    root.appendChild(viewport);
    return root;
  }

  function clearPaneTransition() {
    if (state.paneTransitionTimer !== null) {
      clearTimeout(state.paneTransitionTimer);
      state.paneTransitionTimer = null;
    }
    if (state.viewport) state.viewport.style.height = '';
    Object.keys(state.panes).forEach((paneKey) => {
      const pane = state.panes[paneKey];
      pane.style.maxHeight = '';
      pane.style.opacity = '';
    });
  }

  function switchTab(key, immediate) {
    if (!(key in TAB_INDEX)) return;
    const viewport = state.viewport;
    const previous = state.panes[state.activeTab];
    const next = state.panes[key];
    // 快速连点时先清理上一次过渡，再以当前视口高度为起点。
    if (state.paneTransitionTimer !== null) clearPaneTransition();
    const fromHeight = viewport ? viewport.getBoundingClientRect().height : 0;
    const previousHeight = previous ? previous.getBoundingClientRect().height : 0;
    state.activeTab = key;
    const index = TAB_INDEX[key];
    // 纯 GPU 分段槽位移：只改 transform，不触发布局重排。
    if (state.track) {
      state.track.style.transform = 'translate3d(-' + (index * 100 / 3) + '%,0,0)';
    }
    TABS.forEach((tab) => {
      const btn = state.segButtons[tab.key];
      if (btn) btn.classList.toggle('is-selected', tab.key === key);
      const pane = state.panes[tab.key];
      if (pane) {
        pane.classList.toggle('is-active', tab.key === key);
        pane.setAttribute('aria-hidden', tab.key === key ? 'false' : 'true');
      }
    });
    // 非活动页签高度归零，活动页签以真实内容决定视口高度；过渡仅动画显式高度。
    // 首次打开弹层时直接落位，避免底部抽屉在入场阶段因高度过渡整体上移导致页签点击漂移。
    if (viewport && previous && next && previous !== next && !immediate) {
      const toHeight = next.getBoundingClientRect().height;
      let reduced = false;
      try { reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_) { /* 默认动画 */ }
      if (!reduced && Math.abs(toHeight - fromHeight) > 1) {
        viewport.style.height = fromHeight + 'px';
        previous.style.maxHeight = previousHeight + 'px';
        previous.style.opacity = '1';
        next.style.maxHeight = '0px';
        next.style.opacity = '0';
        void viewport.offsetHeight;
        viewport.style.height = toHeight + 'px';
        next.style.maxHeight = toHeight + 'px';
        next.style.opacity = '1';
        previous.style.maxHeight = '0px';
        previous.style.opacity = '0';
        state.paneTransitionTimer = setTimeout(clearPaneTransition, 300);
      }
    }
    // 首次切到运行历史 / 连接器页签时按需拉取数据。
    if (key === 'runs' && !state.runs.length) {
      void loadRuns().catch((error) => toast('加载运行历史失败：' + (error && error.message || ''), 'err'));
    }
    if (key === 'connectors' && !state.secrets.length) {
      void loadSecrets().catch((error) => toast('加载凭据状态失败：' + (error && error.message || ''), 'err'));
    }
  }

  function closeSheet() {
    state.sheetOpen = false;
    state.editingId = null;
    if (state.sheetMode === 'own') {
      const mask = typeof document.getElementById === 'function' ? document.getElementById(MASK_ID) : null;
      if (mask && typeof mask.remove === 'function') mask.remove();
    }
    // 宿主模式由宿主 closeSheet 关闭；这里只同步内部状态。
    state.root = null;
    state.track = null;
    state.viewport = null;
    clearPaneTransition();
    state.panes = {};
    state.segButtons = {};
    state.triggers = [];
    state.runs = [];
    state.secrets = [];
  }

  function openSheetInternal(title, sub, tab, opts) {
    ensureStyles();
    // 入参兼容：字符串 spaceId 或 {spaceId, ...} 配置对象均可（互调方两种形态都可能出现）。
    state.opts = typeof opts === 'string' ? { spaceId: opts } : (opts && typeof opts === 'object' ? opts : {});
    // 弹层单例：重复打开先清理旧引用。
    closeSheet();

    const root = buildSheetRoot();
    state.root = root;

    // 1) 优先复用宿主 openSheet(title, html, true)：挂载点写进宿主弹窗主体。
    if (typeof window.openSheet === 'function') {
      try {
        window.openSheet(title, '<div id="ec-mount-root"></div>', true);
        const mount = typeof document.getElementById === 'function' ? document.getElementById('ec-mount-root') : null;
        if (mount && typeof mount.appendChild === 'function') {
          mount.appendChild(root);
          state.sheetMode = 'host';
          state.sheetOpen = true;
          afterSheetOpen(tab);
          return true;
        }
      } catch (_) { /* 宿主弹窗异常时降级自带弹窗 */ }
    }

    // 2) 降级：自带响应式弹窗（桌面居中，手机窄屏底部抽屉）。
    if (typeof document.body === 'undefined' || !document.body) return false;
    const mask = makeElement('div', 'ec-mask');
    mask.id = MASK_ID;
    const dialog = makeElement('div', 'ec-modal ec-own');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', title);
    const head = makeElement('div', 'ec-head');
    const headText = makeElement('div', 'ec-head-text');
    headText.appendChild(makeElement('h2', 'ec-title', title));
    if (sub) headText.appendChild(makeElement('p', 'ec-sub', sub));
    head.appendChild(headText);
    const closeBtn = makeElement('button', 'ec-close');
    closeBtn.type = 'button';
    closeBtn.setAttribute('data-ec-action', 'close');
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', () => closeSheet());
    head.appendChild(closeBtn);
    dialog.appendChild(head);
    const body = makeElement('div', 'ec-modal-body');
    body.appendChild(root);
    dialog.appendChild(body);
    mask.appendChild(dialog);
    mask.addEventListener('click', (ev) => {
      if (ev && ev.target === mask) closeSheet();
    });
    document.body.appendChild(mask);
    state.sheetMode = 'own';
    state.sheetOpen = true;
    afterSheetOpen(tab);
    return true;
  }

  function afterSheetOpen(tab) {
    // 首次定位页签不播放高度过渡，确保弹层入场后布局立即稳定。
    switchTab(tab, true);
    // 打开即拉取数据；失败时在弹层内给出可读错误而不是静默。
    Promise.all([loadTriggers(true), loadRuns()])
      .then(() => { if (tab === 'connectors') return loadSecrets(); })
      .catch((error) => {
        if (typeof state.globalError === 'function') {
          state.globalError('数据加载失败' + (error && error.message ? '：' + error.message : '') + '，请稍后重试');
        }
      });
  }

  // ---------- 对外 API ----------
  function openEventsSheet(opts) {
    return openSheetInternal('事件触发与连接器', 'Webhook 入站 / 网页变化巡检 / 邮箱只读监听 · 安全凭据隔离库', 'triggers', opts);
  }

  function openConnectorsSheet(opts) {
    return openSheetInternal('连接器与安全凭据', '凭据隔离库只写不回显 · 受控发信走审批闸门', 'connectors', opts);
  }

  // WS 事件入口：event_trigger_update 时若弹层打开则局部刷新触发器与运行历史。
  function handleWsEvent(ev) {
    if (!ev || typeof ev !== 'object') return false;
    let type = String(ev.type || '');
    if (!type && ev.detail && typeof ev.detail === 'object') type = String(ev.detail.type || '');
    if (type !== 'event_trigger_update') return false;
    // 宿主模式下弹层可能已被宿主移除：先校验挂载仍连接。
    if (!state.sheetOpen || !state.root || (typeof state.root.isConnected === 'boolean' && !state.root.isConnected)) {
      closeSheet();
      return false;
    }
    void refreshLists(true);
    return true;
  }

  // Escape 关闭自带降级弹层；输入法组合态的 Escape（取消选词）一律放行不关窗。
  function onDocKeydown(ev) {
    if (!ev || isComposing(ev)) return;
    if (ev.key !== 'Escape') return;
    if (state.sheetMode !== 'own' || !state.sheetOpen) return;
    closeSheet();
  }

  function init() {
    ensureStyles();
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', onDocKeydown);
    }
    // 幂等挂载导出对象：重复 init 只更新引用，不重复注入样式。
    window.TailAIEventsConnectors = api;
    return api;
  }

  // destroy：移除注入样式、关闭弹层、解绑全局监听，并把导出对象标记为已销毁。
  function destroy() {
    closeSheet();
    try {
      if (typeof document.removeEventListener === 'function') {
        document.removeEventListener('keydown', onDocKeydown);
      }
      const style = typeof document.getElementById === 'function' ? document.getElementById(STYLE_ID) : null;
      if (style && typeof style.remove === 'function') style.remove();
    } catch (_) { /* 清理失败不影响退出 */ }
    api.__eventsConnReady = false;
    try { delete window.TailAIEventsConnectors.__destroyed; } catch (_) {}
    window.TailAIEventsConnectors.__destroyed = true;
  }

  const api = {
    init,
    openEventsSheet,
    openConnectorsSheet,
    handleWsEvent,
    destroy,
    ensureStyles,
    // 测试与诊断辅助：读取内部状态（不含任何凭据明文）。
    __debugState: () => ({
      sheetOpen: state.sheetOpen,
      sheetMode: state.sheetMode,
      activeTab: state.activeTab,
      triggerCount: state.triggers.length,
      runCount: state.runs.length,
      secretKeys: state.secrets.map((s) => s.key),
      chromiumAvailable: state.chromiumAvailable,
    }),
    __eventsConnReady: true,
  };
  return init();
}

// 直接加载时安全挂载；没有 DOM 的 Node 环境保持无副作用。
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  try { initTailAIEventsConnectors(); } catch (_) { /* 加载期 DOM 尚不完整时由后续 init() 重试 */ }
}
