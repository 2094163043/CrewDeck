// 92 跨会话长期记忆管理 + 类 Muse Sentinel 动作审批闸门（独立前端模块）。
// 严格仿 91_wait_relay.js：独立 IIFE、自注入样式、window 导出与 WS 事件入口；
// 不修改 index.html / app.css / build_app_js.mjs，样式完整复用宿主浅/深色 CSS 变量。
// 后端契约（对接但本单不实现后端）：
//   GET/POST     /api/memories                    列出 / 新建长期记忆
//   PATCH/DELETE /api/memories/{id}               编辑（置顶/启停/内容）/ 删除
//   GET          /api/approvals                   审批单列表（待审 + 历史审计）
//   GET          /api/approvals/pending-count     待审数量角标
//   POST         /api/approvals/{id}/approve      批准（真实等待返回，绝不乐观假成功）
//   POST         /api/approvals/{id}/reject       拒绝（同上）
// WS 事件：type === 'action_approval_update' 与 'memory_update'，局部增量刷新。
(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.TailAIMemoryApprovals && window.TailAIMemoryApprovals.__memAppReady) {
    return window.TailAIMemoryApprovals;
  }

  // ---------- 常量 ----------
  const STYLE_ID = 'tailai-mem-app-styles';       // 自注入样式 id，幂等只注入一次
  const FLOAT_ID = 'tmaFloatBar';                 // 底部实时待审浮条
  const SHEET_MASK_ID = 'tmaSheetMask';           // 自带回退弹窗遮罩（宿主 openSheet 不可用时）
  const UNDO_ID = 'tmaUndoCapsule';               // 记忆删除撤回胶囊（仅记忆删除使用）
  const TOAST_ID = 'tmaToast';                    // 轻提示
  const UNDO_DELAY_MS = 5000;                     // 撤回倒计时：5 秒后才真正调 DELETE

  // 作用域与分类筛选（与记忆数据模型一一对应）。
  const SCOPES = [['all', '全部'], ['global', '全局'], ['space', '空间'], ['workspace', '工作区']];
  const CATEGORIES = [
    ['preference', '偏好'], ['fact', '事实'], ['project', '项目'],
    ['rule', '规则'], ['in_progress', '进行中'],
  ];
  // 风险等级语义：徽章配色走宿主 --ok/--warn/--err 变量。
  const RISK_LABEL = { low: '低危', medium: '中危', high: '高危', critical: '极高危' };
  // 来源语义（对话 / 定时 / 连接器）。
  const SOURCE_LABEL = {
    chat: '对话', timer: '定时', scheduled: '定时', connector: '连接器', im: '消息通道',
  };
  // 审批状态语义。
  const STATUS_LABEL = {
    pending: '待审批', approved: '已批准', rejected: '已拒绝',
    executed: '已执行', failed: '执行失败', expired: '已过期',
  };

  // ---------- 单色线性微图标（禁用彩色 Emoji，颜色跟随 currentColor） ----------
  const ICON_SHIELD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
    + '<path d="M12 3l7 3v5.2c0 4.3-2.8 7.5-7 8.8-4.2-1.3-7-4.5-7-8.8V6l7-3z"/>'
    + '<path d="M9.2 11.8l2 2 3.6-3.8"/></svg>';
  const ICON_MEMORY = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
    + '<ellipse cx="12" cy="5.2" rx="7" ry="2.5"/>'
    + '<path d="M5 5.2v13.6c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V5.2"/>'
    + '<path d="M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/></svg>';
  const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"'
    + ' stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  // ---------- 小工具 ----------
  const $id = (id) => document.getElementById(id);
  // HTML 转义：所有插值一律过 esc，杜绝 XSS。
  const esc = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const selSafe = (selector, root) => {
    try { return root.querySelector(selector); } catch (_) { return null; }
  };

  // 统一东八区（UTC+8）简洁时间：MM-DD HH:mm，例如 12-11 12:36。
  // 时间戳兼容秒与毫秒两种形态；无效输入返回空串。
  function fmtCnTime(value) {
    const ms = Number(value);
    if (!isFinite(ms) || ms <= 0) return '';
    const d = new Date(ms * (ms > 1e12 ? 1 : 1000) + 8 * 3600 * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
  }

  // 统一 REST 客户端：非 2xx 抛错，返回解析后的 JSON（解析失败返回空对象）。
  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + url);
    return await res.json().catch(() => ({}));
  }

  // 状态：模块内单一数据源，渲染函数全部只读它。
  const state = {
    ready: false,
    destroyed: false,
    approvals: [],            // 审批单缓存（待审 + 历史）
    approvalsLoaded: false,
    pendingCount: 0,          // 待审数量（来自 pending-count 接口）
    approvalsTab: 'pending',  // 审批中心当前分段：pending | history
    memories: [],             // 长期记忆缓存
    memScope: 'all',
    memCategory: 'all',
    memKeyword: '',
    memFormOpen: false,
    editingId: '',            // 就地编辑中的记忆 id
    inflight: {},             // 审批单防重复点击锁：id -> true
    undo: null,               // 挂起的记忆删除：{ item, timer }
    imeComposing: false,      // 中文输入法组合态：组合期间屏蔽审批快捷键
  };

  // ============================================================
  // 样式自注入：严格引用宿主明暗变量，纯 GPU transform/opacity 动效。
  // ============================================================
  function injectStyle() {
    if ($id(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
.tma-top-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;border:1px solid var(--line,#e2e6ee);border-radius:9px;background:var(--surface,#fff);color:var(--ink-2,#5b6472);cursor:pointer;padding:0;transition:background .16s ease,color .16s ease,transform .16s ease}
.tma-top-btn svg{width:16px;height:16px;display:block}
@media (hover:hover) and (pointer:fine){.tma-top-btn:hover{background:var(--hover,rgba(120,127,140,.1));color:var(--ink,#1a2030)}}
.tma-top-btn:active{transform:scale(.94)}
.tma-top-btn.has-pending{color:var(--accent,#4f63eb);border-color:var(--accent,#4f63eb);background:var(--accent-soft,rgba(79,99,235,.1))}
.tma-badge{position:absolute;top:-4px;right:-4px;min-width:15px;height:15px;padding:0 3px;border-radius:999px;background:var(--err,#d94862);color:#fff;font:600 10px/15px -apple-system,'Inter',sans-serif;text-align:center;pointer-events:none;transition:opacity .18s ease,transform .18s ease}
.tma-badge[hidden]{display:none;opacity:0;transform:scale(.5)}
@media (max-width:520px){.tma-top-btn{width:28px;height:28px}.tma-top-btn svg{width:15px;height:15px}}

/* 底部实时待审浮条：仅当存在 pending 审批时展示最新 1 条。 */
.tma-float{position:fixed;left:50%;bottom:max(14px,env(safe-area-inset-bottom));transform:translateX(-50%);z-index:9970;display:flex;align-items:center;gap:10px;max-width:min(92vw,620px);padding:9px 12px;border:1px solid var(--line-strong,rgba(120,127,140,.24));border-radius:14px;background:var(--surface,#fff);color:var(--ink,#1a2030);box-shadow:var(--sheet-shadow,0 18px 44px rgba(0,0,0,.2));transition:opacity .22s ease,transform .22s cubic-bezier(.22,1,.36,1)}
.tma-float[hidden]{display:none;opacity:0;transform:translateX(-50%) translateY(8px)}
.tma-float .tma-float-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:600;max-width:34vw}
.tma-float .tma-code{font:600 11px/1 'JetBrains Mono',monospace;color:var(--ink-3,#7a828f);flex:none}

/* 风险等级语义徽章。 */
.tma-risk{flex:none;display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font:600 11px/1.4 inherit;letter-spacing:.02em}
.tma-risk.r-medium{background:var(--warn,#d48216);color:#fff}
.tma-risk.r-high{background:var(--err,#d94862);color:#fff}
.tma-risk.r-critical{background:var(--err,#d94862);color:#fff;box-shadow:0 0 0 2px var(--accent-soft,rgba(79,99,235,.2))}
.tma-risk.r-low,.tma-risk.r-approved,.tma-risk.r-executed{background:var(--ok,#13966b);color:#fff}
.tma-risk.r-rejected,.tma-risk.r-failed{background:var(--ink-3,#7a828f);color:#fff}
.tma-risk.r-pending{background:var(--accent-soft,rgba(79,99,235,.12));color:var(--accent,#4f63eb)}
.tma-risk.r-expired{background:var(--hover,rgba(120,127,140,.14));color:var(--ink-3,#7a828f)}

/* 自带回退弹窗（宿主 openSheet 可用时优先复用宿主）。 */
.tma-mask{box-sizing:border-box;position:fixed;inset:var(--visual-top,0px) 0 auto;z-index:9980;height:var(--visual-height,100dvh);background:rgba(10,12,18,.44);display:flex;align-items:flex-start;justify-content:center;padding:min(9vh,calc(var(--visual-height,100dvh) * .09)) 12px calc(12px + env(safe-area-inset-bottom));transition:opacity .2s ease}
.tma-mask[hidden]{display:none}
.tma-sheet{box-sizing:border-box;width:min(560px,94vw);max-height:min(82vh,calc(var(--visual-height,100dvh) - min(9vh,calc(var(--visual-height,100dvh) * .09)) - 12px - env(safe-area-inset-bottom)));min-height:0;display:flex;flex-direction:column;position:relative;isolation:isolate;background:#fff;color:var(--ink,#1a2030);border:1px solid var(--line,#e2e6ee);border-radius:18px;box-shadow:var(--sheet-shadow,0 24px 60px rgba(0,0,0,.24));overflow:hidden;animation:tmaSheetIn .26s cubic-bezier(.22,1,.36,1) both}
/* 面板底色强制实心不透明：浅/深色各用实色垫底，杜绝宿主页面穿透。 */
:root[data-theme='dark'] .tma-sheet{background:#131722}
@keyframes tmaSheetIn{from{opacity:0;transform:translateY(10px) scale(.98)}to{opacity:1;transform:translateY(0) scale(1)}}
.tma-sheet-head{display:flex;align-items:center;gap:10px;padding:14px 16px 10px;flex:none}
.tma-sheet-head b{font-size:15px;flex:1}
.tma-close{flex:none;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:8px;background:transparent;color:var(--ink-3,#7a828f);cursor:pointer;transition:background .16s ease}
@media (hover:hover) and (pointer:fine){.tma-close:hover{background:var(--hover,rgba(120,127,140,.12))}}
.tma-close svg{width:15px;height:15px}
.tma-sheet-body{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;padding:0 16px calc(16px + env(safe-area-inset-bottom));font-size:13.5px}
/* 面板顶部标题栏已由弹窗壳渲染，正文区不再重复渲染标题行。 */

/* 分段槽（待审批 / 历史审计）：滑块纯 GPU translateX 切换。 */
.tma-seg{position:relative;display:flex;margin:2px 0 12px;padding:3px;border-radius:11px;background:var(--surface-soft,#f3f5f9);border:1px solid var(--line,#e2e6ee)}
.tma-seg button{position:relative;z-index:1;flex:1;border:0;background:transparent;color:var(--ink-3,#7a828f);font:600 12.5px/1 inherit;padding:8px 4px;border-radius:8px;cursor:pointer;transition:color .18s ease}
.tma-seg button.is-on{color:var(--ink,#1a2030)}
.tma-seg-thumb{position:absolute;top:3px;bottom:3px;left:3px;width:calc(50% - 3px);border-radius:8px;background:var(--surface,#fff);box-shadow:var(--card-shadow,0 1px 3px rgba(0,0,0,.12));transition:transform .22s cubic-bezier(.22,1,.36,1)}
.tma-seg[data-tab="history"] .tma-seg-thumb{transform:translateX(100%)}

/* 审批卡片：侧边柔和风险色条 + 变更摘要，不粗硬装饰、不产生横向溢出。 */
.tma-appr{position:relative;min-width:0;border:1px solid var(--line,#e2e6ee);border-radius:13px;padding:12px 12px 12px 15px;margin-bottom:10px;background:var(--surface,#fff);overflow:hidden}
.tma-appr::before{content:'';position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--line,#e2e6ee);opacity:.55;pointer-events:none}
.tma-appr.risk-low::before,.tma-appr[data-risk-level="low"]::before{background:var(--ok,#13966b);opacity:.5}
.tma-appr.risk-medium::before,.tma-appr[data-risk-level="medium"]::before{background:var(--warn,#d48216);opacity:.58}
.tma-appr.risk-high::before,.tma-appr[data-risk-level="high"]::before{background:var(--err,#d94862);opacity:.62}
.tma-appr.risk-critical::before,.tma-appr[data-risk-level="critical"]::before{background:var(--err,#d94862);opacity:.9;width:4px}
.tma-appr-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.tma-appr-head .tma-code{font:600 11px/1 'JetBrains Mono',monospace;color:var(--ink-3,#7a828f)}
.tma-appr-head .tma-src{font-size:11px;color:var(--ink-3,#7a828f)}
.tma-appr-head .tma-when{margin-left:auto;font-size:11px;color:var(--ink-3,#7a828f)}
.tma-appr h4{margin:8px 0 4px;font-size:14px;line-height:1.4;overflow-wrap:anywhere}
.tma-appr .tma-sum{margin:0 0 8px;font-size:12.5px;color:var(--ink-2,#5b6472);line-height:1.55;overflow-wrap:anywhere}
.tma-appr-info{display:flex;flex-direction:column;gap:6px;margin:0 0 10px;min-width:0}
.tma-appr-meta{display:flex;align-items:flex-start;gap:7px;min-width:0;max-width:100%}
.tma-appr-k{flex:none;padding-top:1px;font-size:11px;line-height:1.5;color:var(--ink-3,#7a828f)}
.tma-appr-path{flex:1 1 auto;min-width:0;font:600 12px/1.5 'JetBrains Mono',monospace;color:var(--ink,#1a2030);overflow-wrap:anywhere;word-break:break-word}
.tma-appr-cmd{flex:1 1 auto;min-width:0;max-width:100%;padding:3px 7px;border:1px solid var(--line,#e2e6ee);border-radius:7px;background:var(--surface-soft,#f3f5f9);color:var(--ink,#1a2030);font:12px/1.55 'JetBrains Mono',monospace;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
.tma-appr-reason{flex:1 1 auto;min-width:0;font-size:12px;line-height:1.55;color:var(--ink-2,#5b6472);overflow-wrap:anywhere;word-break:break-word}
.tma-diff{display:inline-flex;align-items:center;gap:5px;flex:none;font-variant-numeric:tabular-nums;font-feature-settings:'tnum';font:600 11.5px/1.4 'JetBrains Mono',monospace}
.tma-diff-add,.tma-diff-del{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;border:1px solid var(--line,#e2e6ee);background:var(--surface-soft,#f3f5f9)}
.tma-diff-add{color:var(--ok,#13966b)}
.tma-diff-del{color:var(--err,#d94862)}
.tma-payload{margin:0 0 10px;border:1px solid var(--line,#e2e6ee);border-radius:9px;background:var(--surface-soft,#f3f5f9);min-width:0}
.tma-payload summary{padding:7px 10px;font-size:12px;color:var(--ink-2,#5b6472);cursor:pointer;user-select:none}
.tma-payload pre{margin:0;padding:0 10px 10px;font:12px/1.6 'JetBrains Mono',monospace;color:var(--ink,#1a2030);white-space:pre-wrap;word-break:break-all;overflow-wrap:anywhere}
.tma-appr-foot{display:flex;gap:8px;align-items:center;flex-wrap:wrap;min-width:0}
.tma-appr-foot .tma-btn{flex:0 0 auto;flex-shrink:0;white-space:nowrap}
.tma-note{flex:1 1 140px;min-width:120px;border:1px solid var(--line,#e2e6ee);border-radius:9px;background:var(--surface,#fff);color:var(--ink,#1a2030);font-size:13px;padding:7px 10px;outline:none;transition:border-color .16s ease}
.tma-note:focus{border-color:var(--accent,#4f63eb)}
.tma-btn{flex:none;flex-shrink:0;white-space:nowrap;border:1px solid var(--line-strong,rgba(120,127,140,.24));border-radius:9px;background:var(--surface,#fff);color:var(--ink,#1a2030);font:600 12.5px/1 inherit;padding:8px 13px;cursor:pointer;transition:background .16s ease,opacity .16s ease,transform .16s ease}
@media (hover:hover) and (pointer:fine){.tma-btn:hover{background:var(--hover,rgba(120,127,140,.1))}}
.tma-btn:active{transform:scale(.96)}
.tma-btn:focus-visible{outline:2px solid var(--accent,#4f63eb);outline-offset:1px}
.tma-btn.primary{background:var(--accent,#4f63eb);border-color:var(--accent,#4f63eb);color:#fff}
@media (hover:hover) and (pointer:fine){.tma-btn.primary:hover{filter:brightness(1.06)}}
.tma-btn.danger{background:transparent;border-color:var(--err,#d94862);color:var(--err,#d94862)}
.tma-btn.session{border-color:var(--accent,#4f63eb);color:var(--accent,#4f63eb);background:var(--accent-soft,rgba(79,99,235,.08))}
.tma-btn.ghost{border-color:transparent;background:var(--hover,rgba(120,127,140,.1))}
.tma-kbd{display:inline-flex;align-items:center;justify-content:center;min-width:15px;height:15px;margin-left:6px;padding:0 3px;border:1px solid currentColor;border-radius:4px;font:600 10px/1 -apple-system,'Inter',sans-serif;opacity:.62;vertical-align:middle}
.tma-btn[disabled]{opacity:.55;cursor:default;pointer-events:none}
/* 审批按钮 loading 态：等真实后端返回前保持禁用 + 旋转指示。 */
.tma-btn.is-loading{position:relative;color:transparent!important;pointer-events:none}
.tma-btn.is-loading::after{content:'';position:absolute;inset:0;margin:auto;width:13px;height:13px;border-radius:50%;border:2px solid var(--accent-soft,rgba(79,99,235,.3));border-top-color:var(--accent,#4f63eb);animation:tmaSpin .7s linear infinite}
.tma-btn.danger.is-loading::after{border-color:var(--hover,rgba(120,127,140,.25));border-top-color:var(--err,#d94862)}
@keyframes tmaSpin{to{transform:rotate(360deg)}}
.tma-result{margin-top:9px;padding:8px 10px;border-radius:9px;background:var(--accent-soft,rgba(79,99,235,.1));color:var(--ink,#1a2030);font-size:12.5px;line-height:1.55;animation:tmaFadeIn .22s ease both}
@keyframes tmaFadeIn{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:translateY(0)}}
.tma-empty{padding:26px 10px;text-align:center;font-size:13px;color:var(--ink-3,#7a828f)}

/* 长期记忆弹窗。 */
.tma-mem-toolbar{display:flex;gap:8px;align-items:center;margin-bottom:10px}
.tma-mem-search{flex:1;border:1px solid var(--line,#e2e6ee);border-radius:10px;background:var(--surface,#fff);color:var(--ink,#1a2030);font-size:13px;padding:8px 12px;outline:none;transition:border-color .16s ease}
.tma-mem-search:focus{border-color:var(--accent,#4f63eb)}
.tma-chips{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}
.tma-chip{border:1px solid var(--line,#e2e6ee);border-radius:999px;background:transparent;color:var(--ink-3,#7a828f);font:600 11.5px/1 inherit;padding:5px 11px;cursor:pointer;transition:background .16s ease,color .16s ease,border-color .16s ease}
.tma-chip.is-on{background:var(--accent-soft,rgba(79,99,235,.12));border-color:var(--accent,#4f63eb);color:var(--accent,#4f63eb)}
.tma-mem-list{margin-top:4px}
.tma-mem{border:1px solid var(--line,#e2e6ee);border-radius:13px;padding:11px 12px;margin-bottom:9px;background:var(--surface,#fff);transition:opacity .2s ease,transform .2s ease}
.tma-mem.is-off{opacity:.55}
.tma-mem.is-leaving{opacity:0;transform:translateY(-4px)}
.tma-mem-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.tma-mem-top b{font-size:13.5px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tma-mem-tag{flex:none;font-size:10.5px;color:var(--ink-3,#7a828f);border:1px solid var(--line,#e2e6ee);border-radius:999px;padding:2px 7px}
.tma-mem-tag.pin{border-color:var(--warn,#d48216);color:var(--warn,#d48216)}
.tma-mem p{margin:6px 0 0;font-size:12.5px;color:var(--ink-2,#5b6472);line-height:1.6;white-space:pre-wrap;word-break:break-word}
.tma-mem-ops{display:flex;gap:6px;align-items:center;margin-top:9px;flex-wrap:wrap}
.tma-mini{border:1px solid var(--line,#e2e6ee);border-radius:8px;background:transparent;color:var(--ink-2,#5b6472);font:600 11.5px/1 inherit;padding:6px 9px;cursor:pointer;transition:background .16s ease,color .16s ease}
@media (hover:hover) and (pointer:fine){.tma-mini:hover{background:var(--hover,rgba(120,127,140,.1))}}
.tma-mini.pin-on{border-color:var(--warn,#d48216);color:var(--warn,#d48216)}
@media (hover:hover) and (pointer:fine){.tma-mini.del:hover{border-color:var(--err,#d94862);color:var(--err,#d94862)}}
/* 启停开关：纯 transform 滑块。 */
.tma-switch{position:relative;flex:none;width:34px;height:20px;display:inline-block;cursor:pointer}
.tma-switch input{position:absolute;opacity:0;width:100%;height:100%;margin:0;cursor:pointer}
.tma-switch i{position:absolute;inset:0;border-radius:999px;background:var(--hover,rgba(120,127,140,.28));transition:background .18s ease;pointer-events:none}
.tma-switch i::after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--surface,#fff);box-shadow:0 1px 3px rgba(0,0,0,.2);transition:transform .18s cubic-bezier(.22,1,.36,1)}
.tma-switch input:checked + i{background:var(--ok,#13966b)}
.tma-switch input:checked + i::after{transform:translateX(14px)}
/* 新建/就地编辑表单：字号智能分端自适应（桌面 13px / 非苹果触屏 13.5px / 苹果触屏文本输入 16px 防放大）。 */
.tma-form{border:1px solid var(--accent,#4f63eb);border-radius:12px;padding:11px;margin-bottom:10px;background:var(--accent-soft,rgba(79,99,235,.06));animation:tmaFadeIn .2s ease both}
.tma-form input,.tma-form textarea,.tma-form select{width:100%;box-sizing:border-box;border:1px solid var(--line,#e2e6ee);border-radius:9px;background:var(--surface,#fff);color:var(--ink,#1a2030);font-size:13px;padding:8px 10px;outline:none;margin-bottom:8px;font-family:inherit}
@media (pointer:coarse){:root:not(.is-apple-touch) :is(.tma-note,.tma-mem-search,.tma-form input,.tma-form textarea){font-size:13.5px}}
:root.is-apple-touch :is(.tma-note,.tma-mem-search,.tma-form input,.tma-form textarea){font-size:16px}
.tma-form textarea{min-height:64px;resize:vertical}
.tma-form-row{display:flex;gap:8px}
.tma-form-row>*{flex:1;min-width:0}
.tma-form-foot{display:flex;gap:8px;justify-content:flex-end}
/* 5 秒 Undo 撤回胶囊（仅记忆删除）：暗色胶囊 + 底部倒计时细线。 */
.tma-undo{position:fixed;left:50%;bottom:max(72px,calc(env(safe-area-inset-bottom) + 58px));transform:translateX(-50%);z-index:10050;display:flex;align-items:center;gap:14px;padding:11px 12px 11px 16px;border:1px solid rgba(255,255,255,.14);border-radius:999px;background:#171a21;color:#f8fafc;font-size:13px;line-height:1.2;box-shadow:0 12px 36px rgba(0,0,0,.34);overflow:hidden;max-width:92vw;animation:tmaUndoIn .32s cubic-bezier(.34,1.45,.64,1) both}
.tma-undo[hidden]{display:none}
.tma-undo>span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tma-undo button{flex:none;border:1px solid rgba(255,255,255,.24);border-radius:999px;background:#f8fafc;color:#171a21;font:650 13px/1 inherit;cursor:pointer;padding:7px 13px;transition:transform .16s ease,background .16s ease}
.tma-undo button:active{transform:scale(.94)}
.tma-undo-line{position:absolute;left:0;right:0;bottom:0;height:3px;background:rgba(255,255,255,.12);pointer-events:none}
.tma-undo-line i{display:block;width:100%;height:100%;background:#93c5fd;transform-origin:left center;animation:tmaUndoCount 5s linear both}
@keyframes tmaUndoIn{from{opacity:0;transform:translateX(-50%) translateY(10px) scale(.96)}to{opacity:1;transform:translateX(-50%) translateY(0) scale(1)}}
@keyframes tmaUndoCount{from{transform:scaleX(1)}to{transform:scaleX(0)}}
/* 轻提示。 */
.tma-toast{position:fixed;left:50%;bottom:max(20px,env(safe-area-inset-bottom));transform:translateX(-50%);z-index:9985;padding:9px 16px;border-radius:999px;background:var(--ink,#1a2030);color:var(--bg,#f6f7fa);font-size:12.5px;box-shadow:var(--menu-shadow,0 10px 28px rgba(0,0,0,.24));max-width:88vw;animation:tmaFadeIn .2s ease both;transition:opacity .2s ease}
.tma-toast[hidden]{display:none}
.tma-toast.is-err{background:var(--err,#d94862);color:#fff}

/* 动效降级：用户偏好减少动效时不播放任何过渡/动画。 */
@media (prefers-reduced-motion: reduce){
  .tma-top-btn,.tma-float,.tma-sheet,.tma-seg-thumb,.tma-btn,.tma-mem,.tma-undo,.tma-toast,.tma-undo-line i,.tma-switch i,.tma-switch i::after{animation:none!important;transition:none!important}
}
`;
    (document.head || document.documentElement).appendChild(style);
  }

  // ============================================================
  // 数据获取与派生
  // ============================================================
  // 从 pending-count 响应中兼容多种计数形态（{count} / {pending_count} / 数字 / {items}）。
  function readCount(data) {
    if (typeof data === 'number') return data;
    if (!data || typeof data !== 'object') return 0;
    if (typeof data.count === 'number') return data.count;
    if (typeof data.pending_count === 'number') return data.pending_count;
    if (Array.isArray(data.items)) return data.items.length;
    return 0;
  }
  // 从列表响应中兼容 {items:[...]} 与裸数组两种形态。
  function readItems(data) {
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.items)) return data.items;
    return [];
  }

  async function refreshPendingBadge() {
    try {
      const data = await api('GET', '/api/approvals/pending-count');
      state.pendingCount = readCount(data);
    } catch (_) {
      // 角标拉取失败静默降级：不影响主界面，也不弹错误。
    }
    // 浮条需要展示最新待审单：有待审但列表缓存为空时补拉一次。
    if (state.pendingCount > 0 && !state.approvalsLoaded) {
      await loadApprovals(true);
    }
    renderBadge();
    renderFloatBar();
    return state.pendingCount;
  }

  async function loadApprovals(force) {
    if (state.approvalsLoaded && !force) return state.approvals;
    try {
      const data = await api('GET', '/api/approvals');
      state.approvals = readItems(data);
      state.approvalsLoaded = true;
      state.pendingCount = state.approvals.filter((a) => a && a.status === 'pending').length;
    } catch (_) { /* 列表拉取失败保留旧缓存 */ }
    return state.approvals;
  }

  async function loadMemories(force) {
    if (state.memories.length && !force) return state.memories;
    try {
      const data = await api('GET', '/api/memories');
      state.memories = readItems(data);
    } catch (_) { /* 保留旧缓存 */ }
    return state.memories;
  }

  // 记忆筛选 + 关键词即时过滤（纯客户端，输入即生效）。
  function filteredMemories() {
    const kw = state.memKeyword.trim().toLowerCase();
    const rows = state.memories.filter((m) => {
      if (!m) return false;
      if (state.memScope !== 'all' && String(m.scope || '') !== state.memScope) return false;
      if (state.memCategory !== 'all' && String(m.category || '') !== state.memCategory) return false;
      if (kw) {
        const hay = String(m.title || '') + ' ' + String(m.content || '');
        if (hay.toLowerCase().indexOf(kw) === -1) return false;
      }
      return true;
    });
    // 置顶优先，其余按更新时间倒序。
    return rows.slice().sort((a, b) => {
      const pa = a.pinned ? 1 : 0;
      const pb = b.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return Number(b.updated_at || 0) - Number(a.updated_at || 0);
    });
  }

  // ============================================================
  // 顶栏入口 + 角标
  // ============================================================
  function mountTopbar() {
    if ($id('tmaApprovalsBtn')) return; // 幂等：已挂载则跳过
    const fh = document.querySelector('.fh-right');
    if (!fh) return;
    const anchor = $id('topInboxBtn');
    const makeBtn = (id, label, icon) => {
      const btn = document.createElement('button');
      btn.id = id;
      btn.type = 'button';
      btn.className = 'tma-top-btn';
      btn.setAttribute('aria-label', label);
      btn.title = label;
      btn.innerHTML = icon;
      return btn;
    };
    const memBtn = makeBtn('tmaMemoryBtn', '长期记忆', ICON_MEMORY);
    const apprBtn = makeBtn('tmaApprovalsBtn', '动作审批', ICON_SHIELD);
    const badge = document.createElement('b');
    badge.id = 'tmaApprovalsBadge';
    badge.className = 'tma-badge';
    badge.hidden = true;
    badge.textContent = '0';
    apprBtn.appendChild(badge);
    // 克制接入：紧贴 #topInboxBtn 左侧，绝不挤爆顶栏。
    if (anchor && anchor.parentNode === fh) fh.insertBefore(memBtn, anchor);
    else fh.appendChild(memBtn);
    if (anchor && anchor.parentNode === fh) fh.insertBefore(apprBtn, memBtn);
    else fh.appendChild(apprBtn);
    memBtn.addEventListener('click', () => openMemorySheet());
    apprBtn.addEventListener('click', () => openApprovalsSheet());
  }

  function renderBadge() {
    const btn = $id('tmaApprovalsBtn');
    const badge = $id('tmaApprovalsBadge');
    if (!btn || !badge) return;
    const n = state.pendingCount;
    badge.textContent = String(n);
    badge.hidden = n <= 0;
    btn.classList.toggle('has-pending', n > 0); // 有待审：温和提醒点；无待审：低调次级样式
  }

  // ============================================================
  // 底部实时待审浮条（仅展示最新 1 条 pending）
  // ============================================================
  function latestPending() {
    const rows = state.approvals.filter((a) => a && a.status === 'pending');
    if (!rows.length) return null;
    return rows[rows.length - 1]; // 列表按时间正序时最后一条即最新
  }

  function renderFloatBar() {
    let bar = $id(FLOAT_ID);
    // 审批/记忆弹窗打开期间隐藏浮条，避免遮挡面板底部内容；关闭后由 closeSheet 恢复。
    if (currentSheetKind) {
      if (bar) bar.hidden = true;
      return;
    }
    const item = latestPending();
    if (!item) {
      if (bar) bar.hidden = true;
      return;
    }
    if (!bar) {
      bar = document.createElement('div');
      bar.id = FLOAT_ID;
      bar.className = 'tma-float';
      bar.setAttribute('role', 'status');
      document.body.appendChild(bar);
    }
    bar.hidden = false;
    bar.innerHTML = riskBadge(item.risk_level)
      + '<b class="tma-code">' + esc(item.code || item.id) + '</b>'
      + '<span class="tma-float-title">' + esc(item.title || '待审批动作') + '</span>'
      + '<button type="button" class="tma-btn ghost" data-tma-action="float-detail">查看详情</button>'
      + '<button type="button" class="tma-btn primary" data-tma-action="approve" data-tma-id="' + esc(item.id) + '">批准</button>'
      + '<button type="button" class="tma-btn danger" data-tma-action="reject" data-tma-id="' + esc(item.id) + '">拒绝</button>';
  }

  // 风险等级归一化：未知值回落到 medium，CSS 类名与 data 属性只使用白名单值。
  function normalizeRisk(level) {
    const key = String(level || 'medium').trim().toLowerCase();
    return ['low', 'medium', 'high', 'critical'].includes(key) ? key : 'medium';
  }
  function riskBadge(level) {
    const key = normalizeRisk(level);
    return '<span class="tma-risk r-' + esc(key) + '">' + esc(RISK_LABEL[key] || '中危') + '</span>';
  }
  function statusBadge(status) {
    const key = String(status || 'pending');
    return '<span class="tma-risk r-' + esc(key) + '">' + esc(STATUS_LABEL[key] || key) + '</span>';
  }

  // ============================================================
  // 弹窗容器：优先复用宿主 openSheet，不可用/失败时回退自带弹窗
  // ============================================================
  let currentSheetKind = ''; // 'approvals' | 'memory' | ''

  // 当前宿主合约为 openSheet(title, html, wide=false)，不提供第三参回调。
  // 保持三参调用兼容未来宿主；同步查找挂载点，未挂载则回退自带弹窗。
  function openViaHostSheet(title, buildBody) {
    if (typeof window.openSheet !== 'function') return false;
    try {
      let slot = null;
      window.openSheet(title, '<div class="tma-host-slot"></div>', (body) => {
        slot = body || null;
        if (body) buildBody(body);
      });
      if (!slot) {
        const overlay = $id('sheetOverlay');
        slot = overlay && !overlay.hidden ? selSafe('.tma-host-slot', overlay) : null;
        if (slot) buildBody(slot);
      }
      return Boolean(slot && slot.isConnected && slot.firstElementChild);
    } catch (_) {
      return false;
    }
  }

  // 自带回退弹窗：单实例遮罩 + 面板。
  function ensureOwnSheet() {
    let mask = $id(SHEET_MASK_ID);
    if (mask) return mask;
    mask = document.createElement('div');
    mask.id = SHEET_MASK_ID;
    mask.className = 'tma-mask';
    mask.hidden = true;
    mask.innerHTML = '<div class="tma-sheet" role="dialog" aria-modal="true">'
      + '<div class="tma-sheet-head"><b id="tmaSheetTitle"></b>'
      + '<button type="button" class="tma-close" data-tma-action="close-sheet" aria-label="关闭">' + ICON_CLOSE + '</button></div>'
      + '<div class="tma-sheet-body" id="tmaSheetBody"></div></div>';
    mask.addEventListener('mousedown', (e) => { if (e.target === mask) closeSheet(); });
    document.body.appendChild(mask);
    return mask;
  }

  function closeSheet() {
    currentSheetKind = '';
    const mask = $id(SHEET_MASK_ID);
    if (mask) mask.hidden = true;
    // 若内容挂在宿主 openSheet 面板内，一并隐藏宿主浮层（不调用未知宿主函数）。
    const hostOv = $id('sheetOverlay');
    if (hostOv) hostOv.hidden = true;
    // 弹窗关闭后若有待审则恢复底部浮条。
    renderFloatBar();
  }

  // 统一开窗入口：宿主优先，回退自带；title 同时用于 aria。
  function openSheetContainer(title, kind, buildBody) {
    watchHostSheetClose();
    currentSheetKind = kind;
    renderFloatBar(); // 打开弹窗即隐藏底部待审浮条，避免遮挡面板
    if (openViaHostSheet(title, buildBody)) return true;
    const mask = ensureOwnSheet();
    $id('tmaSheetTitle').textContent = title;
    const body = $id('tmaSheetBody');
    buildBody(body);
    mask.hidden = false;
    return true;
  }

  // 监听宿主弹层关闭（宿主自带关闭按钮 / Escape 等路径模块感知不到）：
  // 一旦宿主 #sheetOverlay 隐藏且当前弹窗由本模块打开，立即同步清理状态并恢复浮条。
  function watchHostSheetClose() {
    if (typeof MutationObserver === 'undefined') return;
    const hostOv = $id('sheetOverlay');
    if (!hostOv || hostOv.__tmaWatch) return;
    hostOv.__tmaWatch = true;
    new MutationObserver(() => {
      if (hostOv.hidden && currentSheetKind) closeSheet();
    }).observe(hostOv, { attributes: true, attributeFilter: ['hidden'] });
  }

  // ============================================================
  // 审批中心
  // ============================================================
  function openApprovalsSheet(opts) {
    // 入参兼容：字符串 spaceId 或 {spaceId, tab} 配置对象均可；spaceId 由互调方传递上下文，面板按全局列表展示。
    const conf = typeof opts === 'string' ? { spaceId: opts } : (opts && typeof opts === 'object' ? opts : {});
    // 分段偏好先落状态，再建壳，保证首屏即正确分段。
    if (typeof conf.tab === 'string') state.approvalsTab = conf.tab;
    openSheetContainer('动作审批中心', 'approvals', (root) => {
      root.innerHTML = renderApprovalsShell();
      bindApprovalsShell(root);
      // 打开即拉取最新列表（带缓存，WS 增量更新时不再整拉）。
      loadApprovals(!state.approvalsLoaded).then(() => {
        if (currentSheetKind === 'approvals') paintApprovalsList(root);
      });
    });
    return true;
  }

  function renderApprovalsShell() {
    return '<div class="tma-seg" data-tab="' + esc(state.approvalsTab) + '" role="tablist">'
      + '<span class="tma-seg-thumb" aria-hidden="true"></span>'
      + '<button type="button" data-tma-action="tab-pending" class="' + (state.approvalsTab === 'pending' ? 'is-on' : '') + '" role="tab">待审批</button>'
      + '<button type="button" data-tma-action="tab-history" class="' + (state.approvalsTab === 'history' ? 'is-on' : '') + '" role="tab">历史审计</button>'
      + '</div>'
      + '<div class="tma-appr-list" id="tmaApprList"><div class="tma-empty">加载中…</div></div>';
  }

  // 分段切换后重绑按钮态（容器复用，不重建 shell，避免闪烁）。
  function bindApprovalsShell(root) {
    const seg = root.querySelector('.tma-seg');
    if (!seg) return;
    seg.dataset.tab = state.approvalsTab;
    const [pendingBtn, historyBtn] = seg.querySelectorAll('button');
    if (pendingBtn) pendingBtn.classList.toggle('is-on', state.approvalsTab === 'pending');
    if (historyBtn) historyBtn.classList.toggle('is-on', state.approvalsTab === 'history');
  }

  function paintApprovalsList(root) {
    const list = (root || document).querySelector('#tmaApprList') || $id('tmaApprList');
    if (!list) return;
    const pending = state.approvalsTab === 'pending';
    const rows = state.approvals.filter((a) => a && (pending ? a.status === 'pending' : a.status !== 'pending'));
    if (!rows.length) {
      list.innerHTML = '<div class="tma-empty">' + (pending ? '当前没有待审批动作' : '暂无历史审批记录') + '</div>';
      return;
    }
    list.innerHTML = rows.map(apprCardHtml).join('');
  }

  // 读取 payload 对象，并抽取首个非空文本字段与首个合法数字字段。
  function payloadOf(a) {
    return a && a.payload && typeof a.payload === 'object' && !Array.isArray(a.payload) ? a.payload : {};
  }
  function firstText() {
    for (let i = 0; i < arguments.length; i += 1) {
      const value = arguments[i];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  }
  function firstNonNegInt() {
    for (let i = 0; i < arguments.length; i += 1) {
      const value = arguments[i];
      if (value === null || value === undefined || value === '') continue;
      const n = Number(value);
      if (Number.isFinite(n)) return Math.max(0, Math.round(n));
    }
    return null;
  }
  // 本会话允许严格门控：仅非 critical、allow_session_grant===true 且非 destructive / parse_uncertain。
  function canSessionGrant(a) {
    const p = payloadOf(a);
    const detail = p.safety_detail && typeof p.safety_detail === 'object' ? p.safety_detail : {};
    if (normalizeRisk(a && a.risk_level) === 'critical') return false;
    if (p.allow_session_grant !== true) return false;
    if (p.destructive === true || p.parse_uncertain === true) return false;
    if (detail.destructive === true || detail.parse_uncertain === true) return false;
    const level = String(p.level || detail.level || '').trim().toLowerCase();
    if (level === 'destructive' || level === 'unsafe') return false;
    if (a && (a.destructive === true || a.parse_uncertain === true)) return false;
    return true;
  }
  // 审批卡关键摘要：文件路径、+N -M 行数、命令与安全解析原因（全部转义后输出）。
  function apprInfoHtml(a) {
    const p = payloadOf(a);
    const ds = p.diff_summary && typeof p.diff_summary === 'object' ? p.diff_summary : {};
    const detail = p.safety_detail && typeof p.safety_detail === 'object' ? p.safety_detail : {};
    const filePath = firstText(p.file_path, p.path, p.target_path, ds.file_path, ds.path, ds.target_path);
    const added = firstNonNegInt(ds.added, p.added_lines, p.added, ds.added_lines);
    const removed = firstNonNegInt(ds.removed, p.removed_lines, p.removed, ds.removed_lines);
    const hasDiff = added !== null || removed !== null;
    const addVal = added === null ? 0 : added;
    const delVal = removed === null ? 0 : removed;
    const command = firstText(p.command, p.cmd, ds.command, ds.cmd, p.safety_command);
    const safetyReason = firstText(p.safety_reason, detail.reason, p.reason, a && a.safety_reason);
    if (!filePath && !hasDiff && !command && !safetyReason) return '';
    return '<div class="tma-appr-info">'
      + (filePath ? '<div class="tma-appr-meta"><span class="tma-appr-k">文件</span>'
        + '<span class="tma-appr-path" title="' + esc(filePath) + '">' + esc(filePath) + '</span></div>' : '')
      + (hasDiff ? '<div class="tma-appr-meta"><span class="tma-appr-k">变更</span>'
        + '<span class="tma-diff" aria-label="新增 ' + addVal + ' 行，删除 ' + delVal + ' 行">'
        + '<span class="tma-diff-add">+' + addVal + '</span>'
        + '<span class="tma-diff-del">-' + delVal + '</span></span></div>' : '')
      + (command ? '<div class="tma-appr-meta"><span class="tma-appr-k">命令</span>'
        + '<code class="tma-appr-cmd" title="' + esc(command) + '">' + esc(command) + '</code></div>' : '')
      + (safetyReason ? '<div class="tma-appr-meta"><span class="tma-appr-k">安全解析</span>'
        + '<span class="tma-appr-reason" title="' + esc(safetyReason) + '">' + esc(safetyReason) + '</span></div>' : '')
      + '</div>';
  }
  // 单张审批卡：风险色条 + 风险徽章 + 变更摘要 + 脱敏 payload 折叠 + 备注 + 三按钮/快捷键。
  function apprCardHtml(a) {
    const decided = a.status !== 'pending';
    const riskKey = normalizeRisk(a.risk_level);
    const payloadText = JSON.stringify(a.payload && typeof a.payload === 'object' ? a.payload : {}, null, 2);
    const src = SOURCE_LABEL[a.source_kind] || a.source_kind || '对话';
    // 时间统一东八区 MM-DD HH:mm，消除英文 12/11/2026, 12:36:05 PM 形态。
    const when = fmtCnTime(a.created_at);
    const sessionGrant = !decided && canSessionGrant(a);
    let html = '<article class="tma-appr risk-' + esc(riskKey) + '" data-tma-appr="' + esc(a.id)
      + '" data-risk-level="' + esc(riskKey) + '">'
      + '<div class="tma-appr-head">' + riskBadge(a.risk_level)
      + '<b class="tma-code">' + esc(a.code || a.id) + '</b>'
      + '<span class="tma-src">' + esc(src) + ' · ' + esc(a.action_type || '') + '</span>'
      + (decided ? statusBadge(a.status) : '')
      + (when ? '<span class="tma-when">' + esc(when) + '</span>' : '')
      + '</div>'
      + '<h4>' + esc(a.title || '待审批动作') + '</h4>'
      + (a.summary ? '<p class="tma-sum">' + esc(a.summary) + '</p>' : '')
      + apprInfoHtml(a)
      + '<details class="tma-payload"><summary>脱敏参数预览（payload 已由后端脱敏）</summary>'
      + '<pre>' + esc(payloadText) + '</pre></details>';
    if (!decided) {
      html += '<div class="tma-appr-foot">'
        + '<input class="tma-note" data-tma-note="' + esc(a.id) + '" placeholder="备注（可选）" maxlength="200" autocomplete="off">'
        + '<button type="button" class="tma-btn primary" data-tma-action="approve" data-tma-id="' + esc(a.id)
        + '" title="允许一次（快捷键 A）">允许一次<span class="tma-kbd" aria-hidden="true">A</span></button>'
        + (sessionGrant ? '<button type="button" class="tma-btn session" data-tma-action="approve-session" data-tma-id="' + esc(a.id)
          + '" title="本会话允许（快捷键 S）">本会话允许<span class="tma-kbd" aria-hidden="true">S</span></button>' : '')
        + '<button type="button" class="tma-btn danger" data-tma-action="reject" data-tma-id="' + esc(a.id)
        + '" title="拒绝（快捷键 R）">拒绝<span class="tma-kbd" aria-hidden="true">R</span></button>'
        + '</div>';
    } else if (a.result_summary) {
      html += '<div class="tma-result">执行结果：' + esc(a.result_summary) + '</div>';
    } else if (a.note) {
      html += '<div class="tma-result">备注：' + esc(a.note) + '</div>';
    }
    html += '</article>';
    return html;
  }

  // ============================================================
  // 审批决策：先置 loading，等真实后端返回后再更新状态（绝不乐观假成功）
  // ============================================================
  function setApprovalBusy(id, busy, decision) {
    document.querySelectorAll('[data-tma-action="approve"][data-tma-id="' + id + '"],'
      + '[data-tma-action="approve-session"][data-tma-id="' + id + '"],'
      + '[data-tma-action="reject"][data-tma-id="' + id + '"]').forEach((btn) => {
      btn.disabled = busy;
      const active = busy && decision && (btn.dataset.tmaAction === decision
        || (decision === 'approve' && btn.dataset.tmaAction === 'approve-session'));
      btn.classList.toggle('is-loading', Boolean(active));
    });
  }

  async function decideApproval(id, decision, opts) {
    if (state.inflight[id]) return;      // 防重复点击：同一审批单进行中直接忽略
    const options = opts && typeof opts === 'object' ? opts : {};
    const grantSession = decision === 'approve' && options.grant_session === true;
    state.inflight[id] = true;
    setApprovalBusy(id, true, decision);
    try {
      const noteInput = document.querySelector('[data-tma-note="' + id + '"]');
      const note = noteInput ? String(noteInput.value || '').trim() : '';
      const body = {};
      if (note) body.note = note;
      if (grantSession) body.grant_session = true;
      const res = await api('POST', '/api/approvals/' + encodeURIComponent(id) + '/' + decision, body);
      if (res && res.ok === false) throw new Error(res.error || '决策失败');
      // 真实返回后才更新本地状态与界面。
      const record = (res && res.approval) || { id, status: (res && res.status) || decision + 'd' };
      mergeApproval(record);
      showToast(decision === 'approve'
        ? (grantSession ? '已允许本会话 ' : '已批准 ') + (record.code || id) + (record.result_summary ? '：' + record.result_summary : '')
        : '已拒绝 ' + (record.code || id), false);
      renderAfterApprovalChange();
    } catch (err) {
      showToast('操作失败：' + (err && err.message ? err.message : '网络异常'), true);
    } finally {
      state.inflight[id] = false;
      setApprovalBusy(id, false, null);
    }
  }

  // 合并一条审批记录（WS 或决策返回），局部增量、不整页刷新。
  function mergeApproval(record) {
    if (!record || !record.id) return;
    const idx = state.approvals.findIndex((a) => a && a.id === record.id);
    if (idx >= 0) state.approvals[idx] = Object.assign({}, state.approvals[idx], record);
    else state.approvals.push(record);
    state.pendingCount = state.approvals.filter((a) => a && a.status === 'pending').length;
  }

  function renderAfterApprovalChange() {
    renderBadge();
    renderFloatBar();
    if (currentSheetKind === 'approvals') {
      const list = $id('tmaApprList');
      const root = list ? list.closest('.tma-sheet-body') || list.parentElement : null;
      paintApprovalsList(root);
    }
    refreshPendingBadge(); // 兜底与服务端计数对齐（静默失败）
  }

  // ============================================================
  // 长期记忆弹窗
  // ============================================================
  function openMemorySheet(opts) {
    // 入参兼容：字符串 spaceId 或 {spaceId, keyword} 配置对象均可；spaceId 由互调方传递上下文，不改变全局列表口径。
    const conf = typeof opts === 'string' ? { spaceId: opts } : (opts && typeof opts === 'object' ? opts : {});
    // 关键词先落状态再建壳，保证搜索框初始值一致。
    if (typeof conf.keyword === 'string') state.memKeyword = conf.keyword;
    openSheetContainer('跨会话长期记忆', 'memory', (root) => {
      root.innerHTML = renderMemoryShell();
      // 打开即拉取（强制刷新一次，保证与后端一致）。
      loadMemories(true).then(() => {
        if (currentSheetKind === 'memory') paintMemList();
      });
    });
    return true;
  }

  function chipRow(items, activeKey, action, extra) {
    return '<div class="tma-chips"' + (extra || '') + '>'
      + items.map(([key, label]) => '<button type="button" class="tma-chip '
        + (activeKey === key ? 'is-on' : '') + '" data-tma-action="' + action + '" data-tma-key="' + esc(key) + '">'
        + esc(label) + '</button>').join('')
      + '</div>';
  }

  function renderMemoryShell() {
    return '<div class="tma-mem-toolbar">'
      + '<input class="tma-mem-search" data-tma-input="mem-search" placeholder="搜索记忆标题或内容…" value="' + esc(state.memKeyword) + '" autocomplete="off">'
      + '<button type="button" class="tma-btn primary" data-tma-action="mem-new-open">新建</button>'
      + '</div>'
      + chipRow(SCOPES, state.memScope, 'mem-scope')
      + chipRow(CATEGORIES, state.memCategory, 'mem-cat')
      + '<div id="tmaMemForm"></div>'
      + '<div class="tma-mem-list" id="tmaMemList"><div class="tma-empty">加载中…</div></div>';
  }

  // 只重绘列表区，保留搜索框焦点与工具栏，输入不闪。
  function paintMemList() {
    const list = $id('tmaMemList');
    if (!list) return;
    const rows = filteredMemories();
    if (!rows.length) {
      list.innerHTML = '<div class="tma-empty">'
        + (state.memKeyword ? '没有匹配的记忆' : '还没有长期记忆，点「新建」添加一条') + '</div>';
      return;
    }
    list.innerHTML = rows.map((m) => {
      const editing = state.editingId === m.id;
      const scopeLabel = (SCOPES.find(([k]) => k === m.scope) || ['', m.scope || ''])[1];
      const catLabel = (CATEGORIES.find(([k]) => k === m.category) || ['', m.category || ''])[1];
      if (editing) {
        return '<article class="tma-mem" data-tma-mem="' + esc(m.id) + '">'
          + '<form class="tma-form" data-tma-form="edit" data-tma-id="' + esc(m.id) + '">'
          + '<input name="title" value="' + esc(m.title || '') + '" placeholder="标题">'
          + '<textarea name="content" placeholder="内容">' + esc(m.content || '') + '</textarea>'
          + '<div class="tma-form-row">'
          + '<select name="scope">' + SCOPES.filter(([k]) => k !== 'all')
            .map(([k, l]) => '<option value="' + k + '"' + (m.scope === k ? ' selected' : '') + '>' + l + '</option>').join('')
          + '</select>'
          + '<select name="category">' + CATEGORIES
            .map(([k, l]) => '<option value="' + k + '"' + (m.category === k ? ' selected' : '') + '>' + l + '</option>').join('')
          + '</select></div>'
          + '<div class="tma-form-foot">'
          + '<button type="button" class="tma-btn ghost" data-tma-action="mem-cancel-edit">取消</button>'
          + '<button type="button" class="tma-btn primary" data-tma-action="mem-save" data-tma-id="' + esc(m.id) + '">保存</button>'
          + '</div></form></article>';
      }
      return '<article class="tma-mem' + (m.enabled === false ? ' is-off' : '') + '" data-tma-mem="' + esc(m.id) + '">'
        + '<div class="tma-mem-top">'
        + (m.pinned ? '<span class="tma-mem-tag pin">置顶必注入</span>' : '')
        + '<b>' + esc(m.title || '（未命名）') + '</b>'
        + '<span class="tma-mem-tag">' + esc(scopeLabel) + ' · ' + esc(catLabel) + '</span>'
        + '</div>'
        + (m.content ? '<p>' + esc(m.content) + '</p>' : '')
        + '<div class="tma-mem-ops">'
        + '<button type="button" class="tma-mini' + (m.pinned ? ' pin-on' : '') + '" data-tma-action="mem-pin" data-tma-id="' + esc(m.id) + '">'
        + (m.pinned ? '取消置顶' : '置顶') + '</button>'
        + '<button type="button" class="tma-mini" data-tma-action="mem-edit" data-tma-id="' + esc(m.id) + '">编辑</button>'
        + '<button type="button" class="tma-mini del" data-tma-action="mem-del" data-tma-id="' + esc(m.id) + '">删除</button>'
        + '<label class="tma-switch" title="启用 / 停用"><input type="checkbox" data-tma-change="mem-toggle" data-tma-id="'
        + esc(m.id) + '"' + (m.enabled === false ? '' : ' checked') + '><i aria-hidden="true"></i></label>'
        + '</div></article>';
    }).join('');
  }

  // 新建表单（挂独立容器，避免重绘搜索区）。
  function paintMemForm() {
    const box = $id('tmaMemForm');
    if (!box) return;
    if (!state.memFormOpen) { box.innerHTML = ''; return; }
    box.innerHTML = '<form class="tma-form" data-tma-form="new">'
      + '<input name="title" placeholder="输入记忆标题">'
      + '<textarea name="content" placeholder="内容（将跨会话注入上下文）"></textarea>'
      + '<div class="tma-form-row">'
      + '<select name="scope">' + SCOPES.filter(([k]) => k !== 'all')
        .map(([k, l]) => '<option value="' + k + '">' + l + '</option>').join('') + '</select>'
      + '<select name="category">' + CATEGORIES
        .map(([k, l]) => '<option value="' + k + '">' + l + '</option>').join('') + '</select></div>'
      + '<div class="tma-form-foot">'
      + '<button type="button" class="tma-btn ghost" data-tma-action="mem-new-close">取消</button>'
      + '<button type="button" class="tma-btn primary" data-tma-action="mem-create">保存</button>'
      + '</div></form>';
    const first = box.querySelector('input[name="title"]');
    if (first) first.focus();
  }

  function readForm(form) {
    const data = {};
    if (!form) return data;
    for (const field of form.querySelectorAll('input[name],textarea[name],select[name]')) {
      data[field.name] = String(field.value || '').trim();
    }
    return data;
  }

  async function createMemory(form) {
    const data = readForm(form);
    if (!data.title) { showToast('请填写记忆标题', true); return; }
    try {
      const res = await api('POST', '/api/memories', data);
      const item = (res && (res.item || res.memory)) || Object.assign({ id: 'local-' + Date.now() }, data);
      state.memories.unshift(item);
      state.memFormOpen = false;
      paintMemForm();
      paintMemList();
      showToast('已新增记忆');
    } catch (err) {
      showToast('新建失败：' + (err && err.message ? err.message : '网络异常'), true);
    }
  }

  async function saveMemoryEdit(id, form) {
    const data = readForm(form);
    if (!data.title) { showToast('标题不能为空', true); return; }
    try {
      const res = await api('PATCH', '/api/memories/' + encodeURIComponent(id), data);
      const item = (res && (res.item || res.memory)) || null;
      const idx = state.memories.findIndex((m) => m && m.id === id);
      if (idx >= 0) state.memories[idx] = Object.assign({}, state.memories[idx], item || data);
      state.editingId = '';
      paintMemList();
      showToast('已保存修改');
    } catch (err) {
      showToast('保存失败：' + (err && err.message ? err.message : '网络异常'), true);
    }
  }

  async function patchMemory(id, patch) {
    try {
      const res = await api('PATCH', '/api/memories/' + encodeURIComponent(id), patch);
      const item = (res && (res.item || res.memory)) || null;
      const idx = state.memories.findIndex((m) => m && m.id === id);
      if (idx >= 0) state.memories[idx] = Object.assign({}, state.memories[idx], item || patch);
      paintMemList();
    } catch (err) {
      paintMemList(); // 失败回滚界面状态
      showToast('更新失败：' + (err && err.message ? err.message : '网络异常'), true);
    }
  }

  // ============================================================
  // 记忆删除：5 秒 Undo 撤回胶囊；倒计时结束才真正调 DELETE。
  // （仅记忆删除走 Undo；审批动作绝不乐观假成功。）
  // ============================================================
  function flushPendingDelete() {
    const pending = state.undo;
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    state.undo = null;
    hideUndoCapsule();
    api('DELETE', '/api/memories/' + encodeURIComponent(pending.item.id)).catch(() => {
      // 真删除失败：把条目恢复回来并提示。
      state.memories.push(pending.item);
      paintMemList();
      showToast('删除失败，已恢复', true);
    });
    // 乐观收起行：胶囊已无法撤回，直接从缓存移除。
    const idx = state.memories.findIndex((m) => m && m.id === pending.item.id);
    if (idx >= 0) state.memories.splice(idx, 1);
    paintMemList();
  }

  function hideUndoCapsule() {
    const cap = $id(UNDO_ID);
    if (cap && cap.parentNode) cap.parentNode.removeChild(cap);
  }

  function requestDeleteMemory(id) {
    const idx = state.memories.findIndex((m) => m && m.id === id);
    if (idx < 0) return;
    flushPendingDelete(); // 上一条挂起删除立即生效，保证同时只有一条 Undo
    const item = state.memories[idx];
    state.undo = { item, timer: 0 };
    // 界面先行收起该行（纯视觉过渡），数据仍在缓存中可撤回。
    const row = document.querySelector('[data-tma-mem="' + id + '"]');
    if (row) row.classList.add('is-leaving');

    const cap = document.createElement('div');
    cap.id = UNDO_ID;
    cap.className = 'tma-undo';
    cap.setAttribute('role', 'status');
    cap.innerHTML = '<span>已删除记忆「' + esc(item.title || '未命名') + '」</span>'
      + '<button type="button" data-tma-action="mem-undo">撤回</button>'
      + '<span class="tma-undo-line" aria-hidden="true"><i></i></span>';
    document.body.appendChild(cap);

    state.undo.timer = setTimeout(() => {
      // 5 秒倒计时结束：真正调 DELETE。
      const pending = state.undo;
      state.undo = null;
      hideUndoCapsule();
      api('DELETE', '/api/memories/' + encodeURIComponent(id)).catch(() => {
        showToast('删除失败：网络异常', true);
      });
      if (pending) {
        const at = state.memories.findIndex((m) => m && m.id === id);
        if (at >= 0) state.memories.splice(at, 1);
      }
      paintMemList();
    }, UNDO_DELAY_MS);
  }

  function undoDeleteMemory() {
    const pending = state.undo;
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    state.undo = null;
    hideUndoCapsule();
    paintMemList(); // 条目从未离开缓存，直接恢复渲染
  }

  // ============================================================
  // 轻提示
  // ============================================================
  let toastTimer = 0;
  function showToast(message, isError) {
    let toast = $id(TOAST_ID);
    if (!toast) {
      toast = document.createElement('div');
      toast.id = TOAST_ID;
      toast.className = 'tma-toast';
      toast.setAttribute('role', 'status');
      document.body.appendChild(toast);
    }
    toast.textContent = String(message || '');
    toast.classList.toggle('is-err', Boolean(isError));
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 3200);
  }

  // ============================================================
  // 事件委托：弹窗内容可能挂在宿主 openSheet 内，统一 document 级委托
  // ============================================================
  function onDelegateClick(e) {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;
    const btn = target.closest('[data-tma-action]');
    if (!btn || btn.disabled) return;
    const action = btn.dataset.tmaAction;
    const id = btn.dataset.tmaId || '';
    switch (action) {
      case 'open-approvals': openApprovalsSheet(); break;
      case 'open-memory': openMemorySheet(); break;
      case 'close-sheet': closeSheet(); break;
      case 'tab-pending':
      case 'tab-history':
        state.approvalsTab = action === 'tab-pending' ? 'pending' : 'history';
        bindApprovalsShell(btn.closest('.tma-seg').parentElement);
        paintApprovalsList();
        break;
      case 'approve': decideApproval(id, 'approve'); break;
      case 'approve-session': decideApproval(id, 'approve', { grant_session: true }); break;
      case 'reject': decideApproval(id, 'reject'); break;
      case 'float-detail': openApprovalsSheet(); break;
      case 'mem-new-open': state.memFormOpen = true; paintMemForm(); break;
      case 'mem-new-close': state.memFormOpen = false; paintMemForm(); break;
      case 'mem-create': createMemory(btn.closest('[data-tma-form="new"]')); break;
      case 'mem-edit': state.editingId = id; paintMemList(); break;
      case 'mem-cancel-edit': state.editingId = ''; paintMemList(); break;
      case 'mem-save': saveMemoryEdit(id, btn.closest('[data-tma-form="edit"]')); break;
      case 'mem-pin': {
        const item = state.memories.find((m) => m && m.id === id);
        if (item) patchMemory(id, { pinned: !item.pinned });
        break;
      }
      case 'mem-del': requestDeleteMemory(id); break;
      case 'mem-undo': undoDeleteMemory(); break;
      case 'mem-scope': {
        state.memScope = btn.dataset.tmaKey || 'all';
        const chips = btn.parentElement;
        chips.querySelectorAll('.tma-chip').forEach((c) => c.classList.toggle('is-on', c === btn));
        paintMemList();
        break;
      }
      case 'mem-cat': {
        state.memCategory = btn.dataset.tmaKey || 'all';
        const chips = btn.parentElement;
        chips.querySelectorAll('.tma-chip').forEach((c) => c.classList.toggle('is-on', c === btn));
        paintMemList();
        break;
      }
      default: break;
    }
  }

  // 搜索框即时过滤（只重绘列表，不抢焦点）。
  function onDelegateInput(e) {
    const target = e.target;
    if (!target || !target.dataset || target.dataset.tmaInput !== 'mem-search') return;
    state.memKeyword = String(target.value || '');
    paintMemList();
  }

  // 启停开关（change 事件）。
  function onDelegateChange(e) {
    const target = e.target;
    if (!target || !target.dataset || target.dataset.tmaChange !== 'mem-toggle') return;
    patchMemory(target.dataset.tmaId || '', { enabled: target.checked });
  }

  // 输入控件聚焦时绝不吃单键快捷键，避免误触决策。
  function isEditableTarget(target) {
    if (!target || typeof target !== 'object') return false;
    const tag = String(target.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (target.isContentEditable === true) return true;
    try {
      if (typeof target.closest === 'function' && target.closest('[contenteditable="true"],[contenteditable=""]')) return true;
    } catch (_) { /* 忽略非标准目标 */ }
    return false;
  }
  // 当前待操作的审批卡：优先聚焦卡片，否则取列表首张仍可决策的待审卡。
  function activeApprovalCard() {
    if (currentSheetKind !== 'approvals') return null;
    const active = document.activeElement;
    let focused = null;
    try {
      focused = active && typeof active.closest === 'function' ? active.closest('[data-tma-appr]') : null;
    } catch (_) { focused = null; }
    if (focused) return focused.querySelector('[data-tma-action="approve"]') ? focused : null;
    const list = $id('tmaApprList') || (typeof document.querySelector === 'function' ? document.querySelector('.tma-appr-list') : null);
    if (!list || typeof list.querySelectorAll !== 'function') return null;
    const cards = list.querySelectorAll('.tma-appr');
    for (let i = 0; i < cards.length; i += 1) {
      const card = cards[i];
      if (card && typeof card.querySelector === 'function' && card.querySelector('[data-tma-action="approve"]')) return card;
    }
    return null;
  }
  function onCompositionStart() { state.imeComposing = true; }
  function onCompositionEnd() { state.imeComposing = false; }

  // Escape 关闭自带弹窗；审批浮层聚焦时 A/S/R 单键决策（忽略输入框与中文 IME 组合态）。
  function onKeyDown(e) {
    if (!e) return;
    if (e.key === 'Escape') {
      const mask = $id(SHEET_MASK_ID);
      if (mask && !mask.hidden) { e.preventDefault(); closeSheet(); }
      return;
    }
    const key = String(e.key || '').toLowerCase();
    if (key !== 'a' && key !== 's' && key !== 'r') return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    if (state.imeComposing || e.isComposing || e.keyCode === 229) return;
    if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
    const card = activeApprovalCard();
    if (!card) return;
    const id = card.getAttribute('data-tma-appr') || card.dataset && card.dataset.tmaAppr || '';
    if (!id) return;
    if (key === 'a') {
      const btn = card.querySelector('[data-tma-action="approve"]');
      if (!btn || btn.disabled) return;
      e.preventDefault();
      decideApproval(id, 'approve');
    } else if (key === 's') {
      const btn = card.querySelector('[data-tma-action="approve-session"]');
      if (!btn || btn.disabled) return; // 按钮不存在时严格忽略，绝不绕过门控
      e.preventDefault();
      decideApproval(id, 'approve', { grant_session: true });
    } else {
      const btn = card.querySelector('[data-tma-action="reject"]');
      if (!btn || btn.disabled) return;
      e.preventDefault();
      decideApproval(id, 'reject');
    }
  }

  // ============================================================
  // WS 事件入口
  // ============================================================
  function handleWsEvent(ev) {
    if (!ev || typeof ev !== 'object' || !ev.type) return false;
    if (ev.type === 'action_approval_update') {
      mergeApproval(ev.approval);
      renderAfterApprovalChange();
      // 已打开审批中心时局部重绘当前分段。
      if (currentSheetKind === 'approvals') paintApprovalsList();
      return true;
    }
    if (ev.type === 'memory_update') {
      // 仅当记忆面板打开时拉取增量，避免无谓请求；局部重绘不闪整页。
      if (currentSheetKind === 'memory') {
        loadMemories(true).then(() => { if (currentSheetKind === 'memory') paintMemList(); });
      }
      return true;
    }
    return false;
  }

  // ============================================================
  // 生命周期
  // ============================================================
  function init() {
    if (state.ready || state.destroyed) return window.TailAIMemoryApprovals;
    injectStyle();
    mountTopbar();
    watchHostSheetClose();
    document.addEventListener('click', onDelegateClick, true);
    document.addEventListener('input', onDelegateInput, true);
    document.addEventListener('change', onDelegateChange, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('compositionstart', onCompositionStart, true);
    document.addEventListener('compositionend', onCompositionEnd, true);
    state.ready = true;
    refreshPendingBadge(); // 初始角标（静默失败）
    return window.TailAIMemoryApprovals;
  }

  function destroy() {
    state.destroyed = true;
    state.ready = false;
    document.removeEventListener('click', onDelegateClick, true);
    document.removeEventListener('input', onDelegateInput, true);
    document.removeEventListener('change', onDelegateChange, true);
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('compositionstart', onCompositionStart, true);
    document.removeEventListener('compositionend', onCompositionEnd, true);
    ['tmaApprovalsBtn', 'tmaMemoryBtn', FLOAT_ID, SHEET_MASK_ID, UNDO_ID, TOAST_ID]
      .forEach((id) => { const el = $id(id); if (el && el.parentNode) el.parentNode.removeChild(el); });
    if (state.undo && state.undo.timer) clearTimeout(state.undo.timer);
    state.undo = null;
  }

  // ---------- 导出 ----------
  window.TailAIMemoryApprovals = {
    __memAppReady: true,
    init,
    openMemorySheet,
    openApprovalsSheet,
    handleWsEvent,
    refreshPendingBadge,
    destroy,
  };
  return window.TailAIMemoryApprovals;
})();
