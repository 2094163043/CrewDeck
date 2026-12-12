// 89 交互式提问选择栏：独立管理待回答状态、选项草稿、多题切换与提交回滚。
// 不依赖框架和其他前端模块；样式自注入，便于浏览器直接加载与 Node VM 沙箱验证。
function initInteractiveQuestions() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  if (window.TailAIInteractiveQuestions && window.TailAIInteractiveQuestions.__interactiveQuestionsReady) {
    return window.TailAIInteractiveQuestions;
  }

  const STYLE_ID = 'iq-dock-style';
  const AUTO_ADVANCE_DELAY_MS = 160;
  const REDUCED_MOTION_AUTO_ADVANCE_DELAY_MS = 60;
  const DEFAULT_PLACEHOLDER = '输入你自己的回复或补充说明（可选）…';
  const hooks = {};
  const drafts = new Map();
  // 按待回答提问 id 记忆手动收起状态，心跳刷新不得覆盖用户选择。
  const collapsedQuestions = new Set();
  let dock = null;
  let refs = null;
  let dockThreadId = '';
  let dockQuestionId = '';
  let dockDraft = null;
  let renderedSignature = '';
  let busyAction = '';
  let autoAdvanceTimer = null;

  // 手动导航、编辑或上下文变化时立即取消尚未执行的自动切题。
  function cancelAutoAdvance() {
    if (autoAdvanceTimer === null) return;
    clearTimeout(autoAdvanceTimer);
    autoAdvanceTimer = null;
  }

  function isDockCollapsed() {
    return Boolean(dockQuestionId && collapsedQuestions.has(dockQuestionId));
  }

  function setDockCollapsed(collapsed) {
    const next = Boolean(collapsed);
    if (next) cancelAutoAdvance();
    if (dockQuestionId) {
      if (next) collapsedQuestions.add(dockQuestionId);
      else collapsedQuestions.delete(dockQuestionId);
    }
    if (dock) dock.classList.toggle('is-collapsed', next);
    if (refs && refs.collapseButton) {
      refs.collapseButton.setAttribute('aria-expanded', String(!next));
      refs.collapseButton.textContent = next ? '展开' : '收起';
    }
    refreshState();
  }

  // 减少动态效果环境仅保留极短确认拍，避免用户看不清选中反馈。
  function autoAdvanceDelay() {
    try {
      return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? REDUCED_MOTION_AUTO_ADVANCE_DELAY_MS : AUTO_ADVANCE_DELAY_MS;
    } catch (_) {
      return AUTO_ADVANCE_DELAY_MS;
    }
  }

  // 中文输入法选词期间的回车与数字键一律放行。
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

  // 所有颜色沿用应用主题变量，暖色仅用于待回答与推荐，不做闪烁或全屏背景模糊。
  function injectStyle() {
    if (typeof document.getElementById !== 'function' || typeof document.createElement !== 'function') return;
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    if (!style) return;
    style.id = STYLE_ID;
    style.textContent = `
.iq-status-pill{display:inline-flex;align-items:center;gap:6px;max-width:100%;padding:5px 8px;border:1px solid color-mix(in srgb,var(--warn,#d48216) 26%,var(--line,#e5e7eb));border-radius:999px;background:color-mix(in srgb,var(--warn,#d48216) 9%,var(--surface,#fff));color:var(--warn,#d48216);font-size:11px;font-weight:600;line-height:1;white-space:nowrap;vertical-align:middle}
.iq-status-dot{width:6px;height:6px;flex:0 0 6px;border-radius:50%;background:var(--warn,#d48216);box-shadow:0 0 0 3px color-mix(in srgb,var(--warn,#d48216) 12%,transparent)}
/* 侧栏徽标与等锁、运行图标同尺寸，暖色静态问号不参与闪烁动画。 */
.thread-state-ic.is-awaiting-input{display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;font-size:12px;font-weight:600;line-height:1;color:var(--warn,#d48216);animation:none}
.iq-status-pill-sm{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:2px 6px;border:1px solid color-mix(in srgb,var(--warn,#d48216) 26%,var(--line,#e5e7eb));border-radius:999px;background:color-mix(in srgb,var(--warn,#d48216) 9%,var(--surface,#fff));color:var(--warn,#d48216);font-size:10.5px;font-weight:600;line-height:1.2;white-space:nowrap;vertical-align:middle}
.thread-row:not(.is-active).is-awaiting-row .thread-row-sub,.thread-row.is-awaiting-row .thread-row-sub{display:flex}
.iq-dock{box-sizing:border-box;width:100%;max-width:100%;min-width:0;margin:0 0 8px;padding:12px;border:1px solid var(--line,#e5e7eb);border-top-color:color-mix(in srgb,var(--warn,#d48216) 48%,var(--line,#e5e7eb));border-radius:16px;background:var(--surface,#fff);background-image:linear-gradient(135deg,color-mix(in srgb,var(--warn,#d48216) 6%,transparent),transparent 42%);color:var(--ink,#172033);box-shadow:var(--island-shadow,0 12px 34px -12px rgba(15,23,42,.09));overflow:hidden;transform:translateZ(0);transition:opacity .14s ease,transform .14s ease}
.iq-dock *{box-sizing:border-box}
.iq-dock [hidden]{display:none!important}
.iq-dock-head{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0;margin-bottom:9px}
.iq-dock-heading{display:flex;align-items:center;gap:9px;min-width:0;flex:1 1 auto}
.iq-dock-title{min-width:0;margin:0;color:var(--ink,#172033);font-size:13px;font-weight:650;line-height:1.4;overflow-wrap:anywhere}
.iq-dock-summary{display:none;min-width:0;color:var(--ink-2,#455166);font-size:12px;font-weight:550;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.iq-dock-actions{display:flex;align-items:center;gap:8px;min-width:0;flex:0 0 auto}
.iq-dock-hint{flex:none;color:var(--ink-3,#7b8494);font-size:11px;white-space:nowrap}
.iq-collapse-btn{display:inline-flex;align-items:center;justify-content:center;flex:none;min-height:36px;max-width:100%;padding:5px 10px;border:1px solid var(--line,#e5e7eb);border-radius:8px;background:var(--surface-soft,#f3f5f9);color:var(--ink-2,#455166);font-family:inherit;font-size:12px;font-weight:600;line-height:1.2;white-space:nowrap;cursor:pointer;transition:background-color .15s ease,border-color .15s ease,color .15s ease}
.iq-collapse-btn:hover{border-color:var(--line-strong,rgba(15,23,42,.14));background:var(--surface,#fff);color:var(--ink,#172033)}
/* 收起态只保留一行头部，摘要单行省略，点击整条即可展开。 */
.iq-dock.is-collapsed{margin-bottom:8px;padding:6px 10px}
.iq-dock.is-collapsed .iq-dock-head{min-height:36px;margin-bottom:0;cursor:pointer;animation:iq-dock-collapse-in 140ms ease-out}
.iq-dock.is-collapsed .iq-dock-title,.iq-dock.is-collapsed .iq-dock-hint,.iq-dock.is-collapsed .iq-subagent-origin,.iq-dock.is-collapsed .iq-stepper,.iq-dock.is-collapsed .iq-body,.iq-dock.is-collapsed .iq-feedback,.iq-dock.is-collapsed .iq-footer{display:none!important}
.iq-dock.is-collapsed .iq-dock-summary{display:block}
@keyframes iq-dock-collapse-in{from{opacity:.65;transform:translateY(-2px)}to{opacity:1;transform:none}}
.iq-stepper{display:flex;gap:6px;max-width:100%;margin:0 0 10px;padding:2px;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:none}
.iq-stepper::-webkit-scrollbar{display:none}
.iq-step{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;min-width:40px;min-height:40px;padding:0 10px;border:1px solid var(--line,#e5e7eb);border-radius:999px;background:var(--surface-soft,#f3f5f9);color:var(--ink-3,#7b8494);font-family:inherit;font-size:12px;font-weight:600;line-height:1;cursor:pointer;transition:background-color .15s ease,border-color .15s ease,color .15s ease}
.iq-step:hover:not(:disabled){border-color:var(--line-strong,rgba(15,23,42,.14));color:var(--ink,#172033)}
.iq-step.is-answered{border-color:color-mix(in srgb,var(--ok,#13966b) 34%,var(--line,#e5e7eb));background:color-mix(in srgb,var(--ok,#13966b) 8%,var(--surface,#fff));color:var(--ok,#13966b)}
.iq-step.is-current{border-color:var(--accent,#4f63eb);background:var(--accent-soft,rgba(79,99,235,.1));color:var(--accent,#4f63eb)}
.iq-step:disabled{cursor:default;opacity:.6}
.iq-step-check{display:none;font-size:13px;line-height:1}
.iq-step.is-answered .iq-step-number{display:none}
.iq-step.is-answered .iq-step-check{display:inline}
.iq-body{max-width:100%;max-height:clamp(150px,30vh,300px);padding:2px 2px 4px;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable}
.iq-question{min-width:0;animation:iq-question-enter 120ms ease-out}
@keyframes iq-question-enter{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
.iq-question-head{display:flex;align-items:flex-start;gap:8px;min-width:0;margin:0 0 10px}
.iq-question-index{flex:none;padding-top:2px;color:var(--ink-3,#7b8494);font-size:11px;font-weight:600;white-space:nowrap}
.iq-question-title{min-width:0;margin:0;color:var(--ink,#172033);font-size:14px;font-weight:650;line-height:1.55;overflow-wrap:anywhere}
.iq-required{flex:none;margin-top:1px;padding:2px 5px;border-radius:5px;background:color-mix(in srgb,var(--warn,#d48216) 9%,var(--surface,#fff));color:var(--warn,#d48216);font-size:10px;line-height:1.4}
.iq-options{display:grid;gap:8px;min-width:0;margin:0;padding:0;border:0}
.iq-option{display:grid;grid-template-columns:auto auto minmax(0,1fr);align-items:start;gap:10px;width:100%;min-width:0;min-height:44px;margin:0;padding:10px 12px;border:1px solid var(--line,#e5e7eb);border-radius:11px;background:var(--surface,#fff);color:var(--ink,#172033);font:inherit;text-align:left;cursor:pointer;transition:background-color .15s ease,border-color .15s ease,color .15s ease}
.iq-option:hover{border-color:var(--line-strong,rgba(15,23,42,.14));background:var(--surface-soft,#f3f5f9)}
.iq-option.is-selected{border-color:var(--accent,#4f63eb);background:var(--accent-soft,rgba(79,99,235,.1))}
.iq-option-index{padding-top:1px;color:var(--ink-3,#7b8494);font:600 11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap}
.iq-option-indicator{position:relative;width:16px;height:16px;margin-top:1px;border:1.5px solid var(--line-strong,rgba(15,23,42,.14));background:var(--surface,#fff)}
.iq-option[data-mode="single"] .iq-option-indicator{border-radius:50%}
.iq-option[data-mode="multiple"] .iq-option-indicator{border-radius:4px}
.iq-option.is-selected .iq-option-indicator{border-color:var(--accent,#4f63eb);background:var(--accent,#4f63eb)}
.iq-option[data-mode="single"].is-selected .iq-option-indicator::after{content:"";position:absolute;inset:4px;border-radius:50%;background:var(--surface,#fff)}
.iq-option[data-mode="multiple"].is-selected .iq-option-indicator::after{content:"";position:absolute;left:4px;top:1px;width:5px;height:9px;border:solid var(--surface,#fff);border-width:0 1.5px 1.5px 0;transform:rotate(45deg)}
.iq-option-main{display:block;min-width:0}
.iq-option-label{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.iq-option-text{min-width:0;font-size:13.5px;font-weight:550;line-height:1.5;overflow-wrap:anywhere}
.iq-recommend{flex:none;padding:2px 5px;border:1px solid color-mix(in srgb,var(--warn,#d48216) 24%,var(--line,#e5e7eb));border-radius:5px;background:color-mix(in srgb,var(--warn,#d48216) 8%,var(--surface,#fff));color:var(--warn,#d48216);font-size:10px;font-weight:600;line-height:1.3}
.iq-option-description{display:block;min-width:0;margin-top:3px;color:var(--ink-3,#7b8494);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.iq-other-row{min-width:0;margin-top:12px}
.iq-other-label{display:flex;align-items:center;gap:6px;margin-bottom:6px;color:var(--ink-2,#455166);font-size:11px;font-weight:600}
.iq-optional{color:var(--ink-3,#7b8494);font-weight:400}
.iq-editor{display:block;width:100%;min-width:0;min-height:42px;margin:0;padding:10px 12px;border:1px solid var(--line,#e5e7eb);border-radius:10px;outline:0;background:var(--surface-soft,#f3f5f9);color:var(--ink,#172033);font:inherit;font-size:14px;line-height:1.5;transition:border-color .15s ease,box-shadow .15s ease}
.iq-editor::placeholder{color:var(--ink-3,#7b8494);opacity:1}
.iq-editor:focus{border-color:var(--accent,#4f63eb);box-shadow:0 0 0 3px var(--accent-soft,rgba(79,99,235,.1))}
textarea.iq-editor{min-height:76px;max-height:180px;resize:vertical}
.iq-feedback{min-width:0;margin-top:10px;padding:8px 10px;border:1px solid color-mix(in srgb,var(--warn,#d48216) 24%,var(--line,#e5e7eb));border-radius:9px;background:color-mix(in srgb,var(--warn,#d48216) 8%,var(--surface,#fff));color:var(--warn,#d48216);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.iq-feedback.is-error{border-color:color-mix(in srgb,var(--err,#d94862) 28%,var(--line,#e5e7eb));background:color-mix(in srgb,var(--err,#d94862) 8%,var(--surface,#fff));color:var(--err,#d94862)}
.iq-footer{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;min-width:0;margin-top:12px;padding-top:11px;border-top:1px solid var(--line,#e5e7eb)}
.iq-footer-nav,.iq-footer-actions{display:flex;align-items:center;gap:8px;min-width:0}
.iq-progress{flex:none;color:var(--ink-3,#7b8494);font-size:11px;line-height:1.4;white-space:nowrap}
.iq-btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:40px;max-width:100%;padding:8px 12px;border:1px solid var(--line,#e5e7eb);border-radius:9px;background:var(--surface-soft,#f3f5f9);color:var(--ink-2,#455166);font-family:inherit;font-size:12.5px;font-weight:600;line-height:1.3;white-space:nowrap;cursor:pointer;transition:background-color .15s ease,border-color .15s ease,color .15s ease}
.iq-btn:hover:not(:disabled){border-color:var(--line-strong,rgba(15,23,42,.14));background:var(--surface,#fff);color:var(--ink,#172033)}
.iq-btn:disabled{cursor:not-allowed;opacity:.55}
.iq-btn-primary{border-color:var(--accent,#4f63eb);background:var(--accent,#4f63eb);color:var(--surface,#fff)}
.iq-btn-primary:hover:not(:disabled){border-color:var(--accent,#4f63eb);background:var(--accent,#4f63eb);color:var(--surface,#fff);filter:brightness(.97)}
.iq-btn-skip{padding-right:10px;padding-left:10px;background:transparent;color:var(--ink-3,#7b8494)}
.iq-spinner{display:none;width:13px;height:13px;flex:0 0 13px;border:1.5px solid currentColor;border-right-color:transparent;border-radius:50%;animation:iq-spin .72s linear infinite}
.iq-btn.is-loading .iq-spinner{display:inline-block}
@keyframes iq-spin{to{transform:rotate(360deg)}}
.iq-dock button:focus-visible,.iq-editor:focus-visible{outline:2px solid var(--accent,#4f63eb);outline-offset:2px}
/* 子代理冒泡提问来源条：克制的主题色细边框与淡底，仅文字与按钮，无模糊无动画。 */
.iq-subagent-origin{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin:0 0 10px;padding:7px 10px;border:1px solid color-mix(in srgb,var(--accent,#4f63eb) 22%,var(--line,#e5e7eb));border-radius:9px;background:color-mix(in srgb,var(--accent,#4f63eb) 6%,var(--surface,#fff));color:var(--ink-2,#455166);font-size:11.5px;line-height:1.4}
.iq-subagent-origin[hidden]{display:none!important}
.iq-subagent-origin>span{min-width:0;overflow-wrap:anywhere}
.iq-subagent-jump{flex:none;display:inline-flex;align-items:center;min-height:26px;padding:3px 9px;border:1px solid color-mix(in srgb,var(--accent,#4f63eb) 32%,var(--line,#e5e7eb));border-radius:7px;background:transparent;color:var(--accent,#4f63eb);font-family:inherit;font-size:11px;font-weight:600;line-height:1.2;cursor:pointer;transition:background-color .15s ease,color .15s ease}
.iq-subagent-jump:hover:not(:disabled){background:color-mix(in srgb,var(--accent,#4f63eb) 10%,transparent)}
.iq-subagent-jump:disabled{cursor:not-allowed;opacity:.55}
/* 侧栏多引擎重叠图标栈：纯 transform/opacity 层叠，静态呈现、不做模糊与动画；颜色沿用主题变量，明暗主题自动适配。 */
.engine-icon-stack{display:inline-flex;align-items:center;position:relative;width:15px;height:15px;flex:none;vertical-align:middle}
.engine-icon-stack svg{width:12px;height:12px}
.engine-stack-item{position:absolute;left:0;top:0;display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;line-height:1}
.engine-stack-item:first-child{opacity:.42;transform:translate(-2.5px,.5px) scale(.88)}
.engine-stack-item:last-child{transform:none}
/* 暂搁徽标：柔和灰底胶囊，点击一键取消暂搁。 */
.snooze-pill{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:2px 7px;border:1px solid var(--line,#e5e7eb);border-radius:999px;background:var(--surface-soft,#f3f5f9);color:var(--ink-3,#7b8494);font-size:10.5px;font-weight:600;line-height:1.2;white-space:nowrap;vertical-align:middle;cursor:pointer;transition:background-color .15s ease,color .15s ease}
.snooze-pill:hover{color:var(--ink-2,#455166);border-color:var(--line-strong,rgba(15,23,42,.14))}
/* 折叠文件夹下保留的当前活跃会话行：仅非选中行使用轻提示，绝不覆盖 static/app.css 的 is-active 主色样式。 */
.thread-row.is-collapsed-active:not(.is-active){box-shadow:0 0 0 1px color-mix(in srgb,var(--accent,#4f63eb) 20%,var(--line,#e5e7eb));background:color-mix(in srgb,var(--accent,#4f63eb) 5%,var(--surface,#fff))}
/* 暂搁中的会话行保持副信息可见，让取消暂搁入口始终可达。 */
.thread-row.is-snoozed-row .thread-row-sub{display:flex}
/* iPad 横竖屏保持紧凑，避免选择栏挤占消息区。 */
@media (min-width:761px) and (max-width:1180px){.iq-dock{padding:10px}.iq-body{max-height:clamp(140px,28vh,260px)}.iq-dock-hint{display:none}}
/* 手机窄屏：输入字号保持 16px，按钮触控高度不低于 40px。 */
@media (max-width:760px){
  .iq-dock{margin-bottom:8px;padding:10px;border-radius:14px}
  .iq-dock-head{align-items:center;flex-direction:row;gap:8px;margin-bottom:9px}
  .iq-dock-heading{width:auto;min-width:0;align-items:center;gap:7px}
  .iq-dock-title{font-size:12px}
  .iq-dock-actions{gap:0}
  .iq-dock-hint{display:none}
  .iq-stepper{width:100%;margin-bottom:9px}
  .iq-step{min-width:40px;min-height:40px}
  .iq-body{max-height:clamp(140px,28vh,250px);padding-right:1px;padding-left:1px}
  .iq-question-title{font-size:13.5px}
  .iq-option{gap:8px;padding:10px;min-height:44px}
  .iq-option-text{font-size:13.5px}
  .iq-other-row{margin-top:10px}
  .iq-other-row input,.iq-other-row textarea,.iq-editor{font-size:16px;min-height:44px}
  textarea.iq-editor{min-height:80px}
  .iq-footer{align-items:stretch;flex-direction:column;gap:9px;margin-top:10px;padding-top:10px}
  .iq-footer-nav{width:100%;justify-content:space-between}
  .iq-progress{margin-left:auto}
  .iq-footer-actions{display:grid;grid-template-columns:auto minmax(0,1fr);width:100%}
  .iq-btn{min-height:42px;padding:9px 12px}
  .iq-btn-primary{width:100%}
}
@media (pointer:coarse){.iq-step,.iq-btn,.iq-collapse-btn{min-height:44px}.iq-option{min-height:46px}}
/* 触屏收起条仍控制在 54px 内，同时保证切换按钮易点。 */
@media (pointer:coarse){.iq-dock.is-collapsed .iq-dock-head{min-height:44px}.iq-dock.is-collapsed{padding-top:4px;padding-bottom:4px}}
/* 减少动态效果时关闭过渡与加载旋转，提交中仍有明确文字状态。 */
@media (prefers-reduced-motion:reduce){.iq-dock,.iq-dock *{animation:none!important;transition:none!important}.iq-spinner{border-right-color:currentColor}}
`;
    const host = document.head || document.documentElement;
    if (host && typeof host.appendChild === 'function') host.appendChild(style);
  }

  function makeElement(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function pendingRawId(pending) {
    if (!pending || typeof pending !== 'object') return '';
    const value = pending.id ?? pending.question_id ?? pending.question?.id;
    return value == null ? '' : value;
  }

  function draftKey(questionId) {
    const text = String(questionId == null ? '' : questionId);
    return text || '__active_question__';
  }

  function resolveThreadId(thread) {
    const value = thread && typeof thread === 'object' ? (thread.id ?? thread.thread_id) : null;
    if (value != null && value !== '') return String(value);
    try {
      const active = hooks.getActiveThreadId ? hooks.getActiveThreadId() : '';
      return active == null ? '' : String(active);
    } catch (_) {
      return '';
    }
  }

  function questionKind(question) {
    // 同时兼容归一化契约的 input_kind/multi_select 与直观的 type/multiple 字段。
    const raw = String(question.input_kind ?? question.type ?? question.kind ?? '').toLowerCase();
    const multiple = question.multi_select === true || question.multiSelect === true
      || question.is_multi_select === true || question.isMultiSelect === true
      || question.multiple === true || question.multi === true;
    if (['text', 'textarea', 'editor', 'free_text', 'free', 'input', 'long_text', 'multiline', 'secret', 'password', '文本', '多行'].includes(raw)
      || question.multiline === true || question.is_secret === true || question.isSecret === true) return 'text';
    if (multiple || ['multiple', 'multi', 'checkbox', 'checkboxes', 'multi_select', 'multiple_choice', '多选'].includes(raw)) return 'multiple';
    if (['confirm', 'boolean'].includes(raw)) return 'single';
    if (['choice', 'select', 'single', 'radio', 'single_select', '单选'].includes(raw)) {
      return Array.isArray(question.options) && question.options.length ? 'single' : 'text';
    }
    return Array.isArray(question.options) && question.options.length ? 'single' : 'text';
  }

  function pendingTitle(pending) {
    return String(pending.message || pending.title || pending.prompt || '需要你的选择');
  }

  function cleanOptionLabel(value) {
    let text = String(value == null ? '' : value).trim();
    let recommended = false;
    const prefix = /^\s*(?:\(\s*recommended\s*\)|\[\s*recommended\s*\]|\(\s*推荐\s*\)|（\s*推荐\s*）)\s*/i;
    const suffix = /\s*(?:\(\s*recommended\s*\)|\[\s*recommended\s*\]|\(\s*推荐\s*\)|（\s*推荐\s*）)\s*$/i;
    while (prefix.test(text) || suffix.test(text)) {
      recommended = true;
      text = prefix.test(text) ? text.replace(prefix, '').trim() : text.replace(suffix, '').trim();
    }
    return { label: text || String(value == null ? '' : value).trim(), recommended };
  }

  function normalizeQuestions(pending) {
    const source = Array.isArray(pending.questions) ? pending.questions
      : (pending.question ? [pending.question] : []);
    return source.filter((question) => question && typeof question === 'object').map((question, index) => {
      const kind = questionKind(question);
      const secret = Boolean(question.is_secret || question.isSecret || question.secret);
      const multiline = kind === 'text' && !secret && Boolean(question.multiline || question.textarea
        || ['textarea', 'editor', 'long_text', 'multiline', '多行'].includes(String(question.input_kind ?? question.type ?? question.kind ?? '').toLowerCase()));
      const optionSource = Array.isArray(question.options) ? question.options : [];
      // Pi confirm 与 AGY boolean 常不带选项，统一补成可直接点击的是非双选。
      const normalizedOptions = !optionSource.length && ['confirm', 'boolean'].includes(String(question.input_kind ?? question.type ?? question.kind ?? '').toLowerCase())
        ? [
          { value: 'true', label: '确认', description: '', recommended: false },
          { value: 'false', label: '取消', description: '', recommended: false },
        ] : optionSource;
      const options = normalizedOptions.map((option, optionIndex) => {
        if (option && typeof option === 'object') {
          const value = option.value ?? option.id ?? option.label ?? '';
          const cleaned = cleanOptionLabel(option.label ?? option.text ?? option.title ?? value);
          return {
            value,
            label: cleaned.label,
            description: String(option.description ?? option.desc ?? option.hint ?? ''),
            recommended: Boolean(option.recommended ?? option.is_recommended) || cleaned.recommended,
            index: optionIndex,
          };
        }
        const cleaned = cleanOptionLabel(option);
        return { value: option, label: cleaned.label, description: '', recommended: cleaned.recommended, index: optionIndex };
      });
      return {
        id: question.id ?? question.question_id ?? ('q-' + (index + 1)),
        title: String(question.question || question.title || question.prompt || question.label || '请选择或填写回复'),
        placeholder: String(question.other_placeholder || question.placeholder || DEFAULT_PLACEHOLDER),
        kind,
        secret,
        multiline,
        required: question.required !== false && question.is_required !== false && question.optional !== true,
        options,
      };
    });
  }

  function questionsSignature(questions) {
    return JSON.stringify(questions.map((question) => ({
      id: String(question.id),
      title: question.title,
      placeholder: question.placeholder,
      kind: question.kind,
      secret: question.secret,
      multiline: question.multiline,
      required: question.required,
      options: question.options.map((option) => ({
        value: option.value,
        valueType: typeof option.value,
        label: option.label,
        description: option.description,
        recommended: option.recommended,
      })),
    })));
  }

  function createDraft(threadId, questionId, questions) {
    const answers = {};
    questions.forEach((question) => {
      answers[question.id] = { selected: [], other_text: '' };
    });
    return { thread_id: threadId, question_id: questionId, current_index: 0, answers };
  }

  function ensureDraft(threadId, questionId, questions) {
    const key = draftKey(questionId);
    let draft = drafts.get(key);
    if (!draft) {
      draft = createDraft(threadId, questionId, questions);
      drafts.set(key, draft);
    }
    draft.thread_id = threadId;
    draft.question_id = questionId;
    questions.forEach((question) => {
      if (!draft.answers[question.id]) draft.answers[question.id] = { selected: [], other_text: '' };
    });
    return draft;
  }

  function copyDraft(draft) {
    if (!draft) return null;
    const answers = {};
    Object.keys(draft.answers).forEach((id) => {
      const answer = draft.answers[id];
      answers[id] = { selected: answer.selected.slice(), other_text: String(answer.other_text || '') };
    });
    return {
      thread_id: draft.thread_id,
      question_id: draft.question_id,
      current_index: draft.current_index,
      answers,
    };
  }

  function answerFor(draft, question) {
    if (!draft.answers[question.id]) draft.answers[question.id] = { selected: [], other_text: '' };
    const answer = draft.answers[question.id];
    if (!Array.isArray(answer.selected)) answer.selected = [];
    if (typeof answer.other_text !== 'string') answer.other_text = String(answer.other_text || '');
    return answer;
  }

  function hasAnswer(question, answer) {
    return Boolean(answer && (answer.selected.length || String(answer.other_text || '').trim()));
  }

  function currentQuestions() {
    return refs && Array.isArray(refs.questions) ? refs.questions : [];
  }

  function currentQuestion() {
    const questions = currentQuestions();
    return questions.length ? questions[Math.min(refs.currentIndex, questions.length - 1)] : null;
  }

  function clearFeedback() {
    if (!refs || !refs.feedback) return;
    refs.feedback.hidden = true;
    refs.feedback.textContent = '';
    refs.feedback.classList.remove('is-error');
    refs.feedback.setAttribute('role', 'status');
  }

  function showFeedback(text, isError) {
    if (!refs || !refs.feedback) return;
    refs.feedback.textContent = String(text || '');
    refs.feedback.classList.toggle('is-error', Boolean(isError));
    refs.feedback.setAttribute('role', isError ? 'alert' : 'status');
    refs.feedback.hidden = false;
  }

  function showToast(text, kind) {
    if (typeof hooks.onToast !== 'function') return;
    try { hooks.onToast(text, kind || 'info'); } catch (_) { /* 提示失败不影响草稿与主流程 */ }
  }

  function makeButton(action, label, className) {
    const button = makeElement('button', className || 'iq-btn');
    button.type = 'button';
    button.setAttribute('data-action', action);
    const spinner = makeElement('span', 'iq-spinner');
    spinner.setAttribute('aria-hidden', 'true');
    const text = makeElement('span', 'iq-btn-label', label);
    button.appendChild(spinner);
    button.appendChild(text);
    return button;
  }

  // 解析子代理详情抽屉入口：优先同 bundle 作用域的 openSubagent，其次 window 挂载的同名函数。
  function resolveOpenSubagent() {
    if (typeof openSubagent === 'function') return openSubagent;
    if (typeof window !== 'undefined' && typeof window.openSubagent === 'function') return window.openSubagent;
    return null;
  }

  // 识别子代理冒泡提问：source === 'subagent' 或携带 source_run_id 即视为来自子代理。
  function subagentOriginInfo(pending) {
    if (!pending || typeof pending !== 'object') return null;
    const runId = String(pending.source_run_id ?? pending.run_id ?? '').trim();
    if (pending.source !== 'subagent' && !runId) return null;
    return { runId, label: String(pending.source_label || pending.subagent_label || '').trim() };
  }

  // 按当前提问来源显隐来源条，并同步跳转按钮携带的 run_id。
  function syncSubagentOrigin(pending) {
    if (!refs || !refs.origin) return;
    const info = subagentOriginInfo(pending);
    if (!info) {
      refs.origin.root.hidden = true;
      refs.origin.jump.setAttribute('data-jump-subagent', '');
      refs.origin.jump.disabled = true;
      return;
    }
    refs.origin.label.textContent = info.label ? '来自子代理：' + info.label : '来自子代理';
    refs.origin.jump.setAttribute('data-jump-subagent', info.runId);
    refs.origin.jump.disabled = !info.runId;
    refs.origin.root.hidden = false;
  }

  function ensureDock() {
    if (dock && refs) return dock;
    if (typeof document.createElement !== 'function') return null;
    const probe = makeElement('section', 'iq-dock');
    if (!probe || typeof probe.appendChild !== 'function' || typeof probe.setAttribute !== 'function') return null;
    dock = probe;
    dock.id = 'questionDock';
    dock.hidden = true;
    dock.setAttribute('role', 'region');
    dock.setAttribute('aria-label', '交互式提问选择栏');

    const head = makeElement('div', 'iq-dock-head');
    const heading = makeElement('div', 'iq-dock-heading');
    const status = makeElement('span', 'iq-status-pill');
    status.setAttribute('role', 'status');
    const dot = makeElement('span', 'iq-status-dot');
    dot.setAttribute('aria-hidden', 'true');
    status.appendChild(dot);
    status.appendChild(makeElement('span', '', '待回答'));
    const title = makeElement('h2', 'iq-dock-title', '需要你的选择');
    const summary = makeElement('p', 'iq-dock-summary', '待回答');
    heading.appendChild(status);
    heading.appendChild(title);
    heading.appendChild(summary);
    head.appendChild(heading);
    const headActions = makeElement('div', 'iq-dock-actions');
    headActions.appendChild(makeElement('span', 'iq-dock-hint', '选择后继续'));
    const collapseButton = makeElement('button', 'iq-collapse-btn', '收起');
    collapseButton.type = 'button';
    collapseButton.setAttribute('data-action', 'toggle-collapse');
    collapseButton.setAttribute('aria-expanded', 'true');
    collapseButton.setAttribute('aria-controls', 'questionDock');
    collapseButton.addEventListener('click', (event) => {
      // 按钮自身处理切换，阻止冒泡到“整条收起栏展开”监听。
      event.stopPropagation();
      setDockCollapsed(!isDockCollapsed());
    });
    headActions.appendChild(collapseButton);
    head.appendChild(headActions);
    head.addEventListener('click', () => {
      if (isDockCollapsed()) setDockCollapsed(false);
    });
    dock.appendChild(head);

    // 子代理冒泡提问的来源条：默认隐藏，sync 时按提问来源显隐；点击按钮打开子代理详情抽屉。
    const origin = makeElement('div', 'iq-subagent-origin');
    origin.hidden = true;
    const originLabel = makeElement('span', 'iq-subagent-origin-label');
    const originJump = makeElement('button', 'iq-subagent-jump', '查看子代理');
    originJump.type = 'button';
    originJump.setAttribute('data-jump-subagent', '');
    originJump.addEventListener('click', () => {
      const runId = originJump.getAttribute('data-jump-subagent') || '';
      const open = resolveOpenSubagent();
      if (open && runId) {
        try { open(runId); } catch (_) { showToast('打开子代理详情失败'); }
      } else if (!open) {
        showToast('当前环境暂不支持查看子代理详情');
      }
    });
    origin.appendChild(originLabel);
    origin.appendChild(originJump);
    dock.appendChild(origin);

    const stepper = makeElement('div', 'iq-stepper');
    stepper.setAttribute('aria-label', '问题切换');
    dock.appendChild(stepper);
    const body = makeElement('div', 'iq-body');
    dock.appendChild(body);
    const feedback = makeElement('div', 'iq-feedback');
    feedback.setAttribute('role', 'status');
    feedback.setAttribute('aria-live', 'polite');
    feedback.hidden = true;
    dock.appendChild(feedback);

    const footer = makeElement('div', 'iq-footer');
    const nav = makeElement('div', 'iq-footer-nav');
    const prev = makeButton('prev', '上一题');
    const progress = makeElement('span', 'iq-progress', '已答 0 / 0 题');
    const next = makeButton('next', '下一题');
    nav.appendChild(prev);
    nav.appendChild(progress);
    nav.appendChild(next);
    footer.appendChild(nav);
    const actions = makeElement('div', 'iq-footer-actions');
    const skip = makeButton('skip', '跳过', 'iq-btn iq-btn-skip');
    const submit = makeButton('submit', '提交并继续', 'iq-btn iq-btn-primary');
    actions.appendChild(skip);
    actions.appendChild(submit);
    footer.appendChild(actions);
    dock.appendChild(footer);

    prev.addEventListener('click', () => goTo(refs.currentIndex - 1));
    next.addEventListener('click', () => goTo(refs.currentIndex + 1));
    skip.addEventListener('click', skipQuestion);
    submit.addEventListener('click', submitQuestion);

    refs = {
      headTitle: title,
      headSummary: summary,
      collapseButton,
      dockHint: head.querySelector('.iq-dock-hint'),
      origin: { root: origin, label: originLabel, jump: originJump },
      stepper,
      body,
      feedback,
      nav,
      prev,
      next,
      progress,
      skip,
      submit,
      skipLabel: skip.querySelector('.iq-btn-label'),
      submitLabel: submit.querySelector('.iq-btn-label'),
      questions: [],
      currentIndex: 0,
      view: null,
    };
    return dock;
  }

  function mountDock(hostEl) {
    let host = hostEl;
    if (host && host.classList && host.classList.contains('composer-island')) host = host.parentNode;
    if (!host) host = document.querySelector('.composer-inner');
    if (!host || typeof host.appendChild !== 'function') return;
    const island = host.querySelector ? host.querySelector('.composer-island') : null;
    // 已处于正确位置时绝不移动节点，避免重复同步打断输入焦点。
    if (dock.parentNode === host && ((island && dock.nextSibling === island) || (!island && host.lastChild === dock))) return;
    if (island && typeof host.insertBefore === 'function') host.insertBefore(dock, island);
    else host.appendChild(dock);
  }

  function captureEditor() {
    const editor = refs && refs.view ? refs.view.editor : null;
    if (!editor || document.activeElement !== editor) return null;
    return {
      index: refs.currentIndex,
      start: typeof editor.selectionStart === 'number' ? editor.selectionStart : null,
      end: typeof editor.selectionEnd === 'number' ? editor.selectionEnd : null,
    };
  }

  function restoreEditor(saved) {
    if (!saved || !refs || !refs.view || saved.index !== refs.currentIndex) return;
    const editor = refs.view.editor;
    if (!editor || typeof editor.focus !== 'function') return;
    editor.focus();
    if (saved.start != null && saved.end != null && typeof editor.setSelectionRange === 'function') {
      try { editor.setSelectionRange(saved.start, saved.end); } catch (_) { /* 部分输入类型不支持光标范围 */ }
    }
  }

  function renderStructure(preserveFocus) {
    const saved = preserveFocus ? captureEditor() : null;
    const pending = refs.pending;
    const questions = refs.questions;
    refs.headTitle.textContent = pendingTitle(pending);
    refs.dockHint.textContent = pending.mode === 'live' ? '原轮等待中 · 提交后直接继续'
      : pending.mode === 'followup' ? '等待回复 · 提交后自动续聊' : '选择后继续';
    refs.stepper.replaceChildren();
    refs.stepper.hidden = questions.length <= 1;
    if (questions.length > 1) {
      questions.forEach((question, index) => {
        const step = makeElement('button', 'iq-step');
        step.type = 'button';
        step.setAttribute('data-step', String(index));
        step.appendChild(makeElement('span', 'iq-step-number', String(index + 1)));
        const check = makeElement('span', 'iq-step-check', '✓');
        check.setAttribute('aria-hidden', 'true');
        step.appendChild(check);
        step.addEventListener('click', () => goTo(index));
        refs.stepper.appendChild(step);
      });
    }
    renderQuestionView();
    renderedSignature = questionsSignature(questions);
    refreshState();
    restoreEditor(saved);
  }

  function renderQuestionView() {
    const questions = currentQuestions();
    if (!questions.length || !dockDraft) return;
    refs.currentIndex = Math.max(0, Math.min(refs.currentIndex, questions.length - 1));
    dockDraft.current_index = refs.currentIndex;
    const question = questions[refs.currentIndex];
    const answer = answerFor(dockDraft, question);
    refs.body.replaceChildren();

    const article = makeElement('article', 'iq-question');
    const head = makeElement('div', 'iq-question-head');
    head.appendChild(makeElement('span', 'iq-question-index', '第 ' + (refs.currentIndex + 1) + ' 题'));
    head.appendChild(makeElement('h3', 'iq-question-title', question.title));
    if (question.required) head.appendChild(makeElement('span', 'iq-required', '必答'));
    article.appendChild(head);

    const optionRefs = [];
    if (question.options.length) {
      const list = makeElement('div', 'iq-options');
      list.setAttribute('role', question.kind === 'multiple' ? 'group' : 'radiogroup');
      list.setAttribute('aria-label', question.title);
      question.options.forEach((option, index) => {
        const button = makeElement('button', 'iq-option');
        button.type = 'button';
        button.setAttribute('data-option-index', String(index));
        button.setAttribute('data-mode', question.kind);
        button.setAttribute('role', question.kind === 'multiple' ? 'checkbox' : 'radio');
        button.setAttribute('aria-checked', 'false');
        button.appendChild(makeElement('span', 'iq-option-index', '[' + (index + 1) + ']'));
        const indicator = makeElement('span', 'iq-option-indicator');
        indicator.setAttribute('aria-hidden', 'true');
        button.appendChild(indicator);
        const main = makeElement('span', 'iq-option-main');
        const label = makeElement('span', 'iq-option-label');
        label.appendChild(makeElement('span', 'iq-option-text', option.label));
        if (option.recommended) label.appendChild(makeElement('span', 'iq-recommend', '推荐'));
        main.appendChild(label);
        if (option.description) main.appendChild(makeElement('span', 'iq-option-description', option.description));
        button.appendChild(main);
        button.addEventListener('click', () => toggleOption(index));
        list.appendChild(button);
        optionRefs.push({ element: button, option });
      });
      article.appendChild(list);
    }

    const other = makeElement('div', 'iq-other-row');
    const label = makeElement('label', 'iq-other-label');
    label.appendChild(makeElement('span', '', question.kind === 'text' ? '你的回复' : '自定义回复'));
    const optional = makeElement('span', 'iq-optional', question.kind === 'text' && question.required ? '（必填）' : '（可选）');
    label.appendChild(optional);
    other.appendChild(label);
    const editor = question.multiline ? makeElement('textarea', 'iq-editor') : makeElement('input', 'iq-editor');
    if (!question.multiline) editor.type = question.secret ? 'password' : 'text';
    editor.value = answer.other_text;
    editor.placeholder = question.placeholder || DEFAULT_PLACEHOLDER;
    editor.setAttribute('aria-label', '自定义回复');
    editor.setAttribute('autocomplete', 'off');
    editor.spellcheck = false;
    other.appendChild(editor);
    article.appendChild(other);
    refs.body.appendChild(article);
    refs.view = { article, question, optionRefs, editor };
    // 用户主动编辑备注时立即接管，不能被自动切题打断。
    editor.addEventListener('focus', cancelAutoAdvance);
    editor.addEventListener('input', () => {
      cancelAutoAdvance();
      // 请求等待期间仍记录最新输入，失败重试时不会退回旧文案。
      drafts.set(dockQuestionId, dockDraft);
      const liveAnswer = answerFor(dockDraft, question);
      liveAnswer.other_text = editor.value;
      clearFeedback();
      refreshState();
    });
  }

  function refreshState() {
    if (!refs || !dockDraft) return;
    const questions = currentQuestions();
    if (!questions.length) return;
    refs.currentIndex = Math.max(0, Math.min(refs.currentIndex, questions.length - 1));
    dockDraft.current_index = refs.currentIndex;
    const question = questions[refs.currentIndex];
    const multiple = questions.length > 1;
    let answered = 0;
    questions.forEach((item) => {
      if (hasAnswer(item, answerFor(dockDraft, item))) answered += 1;
    });
    refs.progress.textContent = '已答 ' + answered + ' / ' + questions.length + ' 题';
    // 收起摘要始终展示当前题与进度，长标题由 CSS 单行省略。
    refs.headSummary.textContent = multiple
      ? '第 ' + (refs.currentIndex + 1) + ' / ' + questions.length + ' 题 · 已答 ' + answered + ' / ' + questions.length
      : '待回答 · ' + pendingTitle(refs.pending);
    const collapsed = isDockCollapsed();
    refs.collapseButton.setAttribute('aria-expanded', String(!collapsed));
    refs.collapseButton.textContent = collapsed ? '展开' : '收起';
    refs.progress.hidden = !multiple;
    refs.nav.hidden = !multiple;
    refs.prev.disabled = Boolean(busyAction) || refs.currentIndex <= 0;
    refs.next.disabled = Boolean(busyAction) || refs.currentIndex >= questions.length - 1;

    Array.from(refs.stepper.children || []).forEach((step, index) => {
      const item = questions[index];
      const isAnswered = Boolean(item && hasAnswer(item, answerFor(dockDraft, item)));
      step.classList.toggle('is-answered', isAnswered);
      step.classList.toggle('is-current', index === refs.currentIndex);
      step.disabled = Boolean(busyAction);
      if (index === refs.currentIndex) step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
      step.setAttribute('aria-label', '第 ' + (index + 1) + ' 题' + (isAnswered ? '，已答' : '，未答'));
    });

    if (refs.view) {
      const selected = answerFor(dockDraft, question).selected;
      refs.view.article.classList.toggle('is-required', question.required);
      refs.view.optionRefs.forEach(({ element, option }) => {
        const isSelected = selected.some((value) => value === option.value);
        element.classList.toggle('is-selected', isSelected);
        element.setAttribute('aria-checked', String(isSelected));
      });
      refs.view.editor.setAttribute('enterkeyhint', multiple && refs.currentIndex < questions.length - 1 ? 'next' : 'done');
    }

    refs.submit.disabled = Boolean(busyAction);
    refs.skip.disabled = Boolean(busyAction);
    refs.submit.classList.toggle('is-loading', busyAction === 'submit');
    refs.skip.classList.toggle('is-loading', busyAction === 'skip');
    refs.submit.setAttribute('aria-busy', String(busyAction === 'submit'));
    refs.skip.setAttribute('aria-busy', String(busyAction === 'skip'));
    refs.submitLabel.textContent = busyAction === 'submit' ? '提交中…' : '提交并继续';
    refs.skipLabel.textContent = busyAction === 'skip' ? '跳过中…' : '跳过';
  }

  function toggleOption(index) {
    cancelAutoAdvance();
    if (!dockDraft || !refs || !refs.view) return;
    const question = refs.view.question;
    const option = question.options[index];
    if (!option) return;
    drafts.set(dockQuestionId, dockDraft);
    const answer = answerFor(dockDraft, question);
    const exists = answer.selected.some((value) => value === option.value);
    if (question.kind === 'multiple') {
      answer.selected = exists ? answer.selected.filter((value) => value !== option.value) : answer.selected.concat([option.value]);
    } else {
      // 再次点击同一单选可取消，便于改为纯自定义回复。
      answer.selected = exists ? [] : [option.value];
    }
    clearFeedback();
    refreshState();

    const questions = currentQuestions();
    const fromIndex = refs.currentIndex;
    // 仅新选中的非末题单选自动前进；多选、文本、取消选中与末题均留在原题。
    if (!busyAction && dock && !dock.hidden && question.kind === 'single'
      && !exists && answer.selected.length > 0
      && questions.length > 1 && fromIndex < questions.length - 1) {
      const targetIndex = fromIndex + 1;
      const threadId = dockThreadId;
      const questionId = dockQuestionId;
      autoAdvanceTimer = setTimeout(() => {
        autoAdvanceTimer = null;
        const current = currentQuestion();
        const currentAnswer = current && dockDraft ? answerFor(dockDraft, current) : null;
        // 定时器触发前再次核验身份、页面状态与选中态，杜绝切会话或手动改题后的串题竞态。
        if (busyAction || !dock || dock.hidden || !dockDraft
          || dockQuestionId !== questionId || dockThreadId !== threadId
          || refs.currentIndex !== fromIndex || !current || current.kind !== 'single'
          || !currentAnswer || currentAnswer.selected.length === 0) return;
        goTo(targetIndex);
      }, autoAdvanceDelay());
    }
  }

  function goTo(index, focusEditor) {
    cancelAutoAdvance();
    if (busyAction || !dockDraft) return;
    const questions = currentQuestions();
    if (!questions.length) return;
    const nextIndex = Math.max(0, Math.min(Number(index) || 0, questions.length - 1));
    clearFeedback();
    if (nextIndex === refs.currentIndex) {
      refreshState();
      if (focusEditor && refs.view) refs.view.editor.focus();
      return;
    }
    refs.currentIndex = nextIndex;
    dockDraft.current_index = nextIndex;
    drafts.set(dockQuestionId, dockDraft);
    renderQuestionView();
    refreshState();
    if (focusEditor && refs.view) refs.view.editor.focus();
  }

  function buildSubmitPayload() {
    const answers = {};
    currentQuestions().forEach((question) => {
      const answer = answerFor(dockDraft, question);
      // 按题目原始选项顺序输出原始值，展示标签与推荐徽标绝不进入契约。
      const selected = question.options.filter((option) => answer.selected.some((value) => value === option.value))
        .map((option) => option.value);
      answers[question.id] = { selected, other_text: String(answer.other_text || '').trim() };
    });
    return {
      question_id: refs.pendingId,
      action: 'submit',
      answers,
      note: '',
    };
  }

  function buildSkipPayload() {
    return { question_id: refs.pendingId, action: 'skip', answers: {}, note: '' };
  }

  function submitQuestion() {
    cancelAutoAdvance();
    if (busyAction || !dockDraft || dock.hidden) return;
    const questions = currentQuestions();
    const requiredQuestions = questions.filter((question) => question.required);
    const validationQuestions = requiredQuestions.length ? requiredQuestions : questions;
    const hasRequiredAnswer = validationQuestions.some((question) => hasAnswer(question, answerFor(dockDraft, question)));
    if (!hasRequiredAnswer) {
      const current = questions[refs.currentIndex];
      const target = validationQuestions.includes(current) ? refs.currentIndex : questions.indexOf(validationQuestions[0]);
      goTo(target, true);
      showFeedback('请先选择至少一个选项或填写自定义回复', false);
      return;
    }
    const payload = buildSubmitPayload();
    const key = dockQuestionId;
    const threadId = dockThreadId;
    return performAction('submit', threadId, payload, key);
  }

  function skipQuestion() {
    cancelAutoAdvance();
    if (busyAction || !dockDraft || dock.hidden) return;
    const payload = buildSkipPayload();
    return performAction('skip', dockThreadId, payload, dockQuestionId);
  }

  async function performAction(action, threadId, payload, key) {
    cancelAutoAdvance();
    busyAction = action;
    clearFeedback();
    refreshState();
    try {
      if (typeof hooks[action === 'submit' ? 'onSubmit' : 'onSkip'] !== 'function') {
        throw new Error('回调尚未配置');
      }
      const result = action === 'submit' ? hooks.onSubmit(threadId, payload) : hooks.onSkip(threadId, payload);
      await result;
    } catch (error) {
      // 失败只回滚按钮状态，不清空、不重建草稿。
      busyAction = '';
      refreshState();
      const reason = error && error.message ? String(error.message) : '';
      const message = (action === 'submit' ? '提交失败，请稍后重试' : '跳过失败，请稍后重试')
        + (reason ? '：' + reason : '') + '；你的选择与输入已保留。';
      if (dockQuestionId === key && dockThreadId === threadId && !dock.hidden) showFeedback(message, true);
      showToast(message, 'err');
      return;
    }
    busyAction = '';
    drafts.delete(key);
    // 提交或跳过成功后清理该题手动收起记忆，后续同 id 新提问仍默认展开。
    collapsedQuestions.delete(key);
    if (dockQuestionId === key && dockThreadId === threadId) {
      setDockCollapsed(false);
      dockDraft = null;
      renderedSignature = '';
      dock.hidden = true;
    } else {
      refreshState();
    }
  }

  function sync(thread, hostEl) {
    const pending = thread && typeof thread === 'object' ? thread.pending_question : null;
    const threadId = resolveThreadId(thread);
    const hasThreadContext = Boolean(thread && typeof thread === 'object') || Boolean(threadId);
    if (!pending) {
      cancelAutoAdvance();
      // 无待回答提问时不急着建 DOM，兼容极简 DOM 桩并避免无意义节点分配。
      if (dockQuestionId) {
        if (hasThreadContext) drafts.delete(dockQuestionId);
        collapsedQuestions.delete(dockQuestionId);
        setDockCollapsed(false);
      }
      dockDraft = null;
      renderedSignature = '';
      if (refs && refs.origin) refs.origin.root.hidden = true;
      if (dock) dock.hidden = true;
      return dock;
    }
    if (!ensureDock()) return null;
    mountDock(hostEl);

    const questions = normalizeQuestions(pending);
    const questionId = pendingRawId(pending);
    const key = draftKey(questionId);
    if (dockQuestionId && (dockQuestionId !== key || (dockThreadId && threadId && dockThreadId !== threadId))) {
      drafts.delete(dockQuestionId);
    }
    if (!questions.length) {
      cancelAutoAdvance();
      collapsedQuestions.delete(dockQuestionId);
      setDockCollapsed(false);
      dockDraft = null;
      renderedSignature = '';
      if (refs.origin) refs.origin.root.hidden = true;
      dock.hidden = true;
      return dock;
    }

    const draft = ensureDraft(threadId, questionId, questions);
    const activeQuestionIds = new Set(questions.map((question) => String(question.id)));
    Object.keys(draft.answers).forEach((id) => {
      if (!activeQuestionIds.has(id)) delete draft.answers[id];
    });
    const identityChanged = dockQuestionId !== key || Boolean(dockThreadId && threadId && dockThreadId !== threadId);
    if (identityChanged) {
      cancelAutoAdvance();
      // 新提问或切会话恢复默认展开，并清理前后身份的收起记忆。
      collapsedQuestions.delete(dockQuestionId);
      collapsedQuestions.delete(key);
    }
    const signature = questionsSignature(questions);
    dockThreadId = threadId;
    dockQuestionId = key;
    if (identityChanged) setDockCollapsed(false);
    dockDraft = draft;
    refs.pending = pending;
    refs.pendingId = questionId;
    refs.questions = questions;
    // 来源条在结构重建与轻量更新两条路径上都保持与最新提问一致。
    syncSubagentOrigin(pending);
    refs.currentIndex = Math.max(0, Math.min(Number(draft.current_index) || 0, questions.length - 1));

    if (identityChanged || renderedSignature !== signature) {
      // 结构变化时只重建题目区域，并尽力恢复正在输入的光标。
      questions.forEach((question) => {
        const answer = answerFor(draft, question);
        answer.selected = answer.selected.filter((value) => question.options.some((option) => option.value === value));
      });
      renderStructure(!identityChanged);
    } else {
      // 心跳与流式刷新走轻量更新，不替换输入节点、不重写输入值。
      refs.headTitle.textContent = pendingTitle(pending);
      refs.dockHint.textContent = pending.mode === 'live' ? '原轮等待中 · 提交后直接继续'
        : pending.mode === 'followup' ? '等待回复 · 提交后自动续聊' : '选择后继续';
      refreshState();
    }
    dock.hidden = false;
    return dock;
  }

  function clearDraft(questionId) {
    cancelAutoAdvance();
    const key = draftKey(questionId);
    const existed = drafts.delete(key);
    collapsedQuestions.delete(key);
    if (dockQuestionId === key) setDockCollapsed(false);
    if (dockQuestionId === key && dockDraft && refs) {
      // 当前题立即显示空白态，但草稿映射保持删除；下次用户操作再重新建立。
      dockDraft = createDraft(dockThreadId, refs.pendingId, refs.questions);
      renderStructure(false);
    }
    return existed;
  }

  function getDraft(questionId) {
    return copyDraft(drafts.get(draftKey(questionId)));
  }

  function isAwaitingInput(thread) {
    return Boolean(thread && (thread.awaiting_input || thread.pending_question));
  }

  function statusBadgeHtml(thread, opts) {
    if (!isAwaitingInput(thread)) return '';
    const extra = opts && opts.className ? ' ' + escapeHtml(opts.className) : '';
    return '<span class="iq-status-pill' + extra + '"><span class="iq-status-dot" aria-hidden="true"></span>待回答</span>';
  }

  function configure(nextHooks) {
    if (nextHooks && typeof nextHooks === 'object') {
      ['onSubmit', 'onSkip', 'onToast', 'getActiveThreadId'].forEach((name) => {
        if (typeof nextHooks[name] === 'function') hooks[name] = nextHooks[name];
      });
    }
    return api;
  }

  // 桌面数字快捷键与自定义输入框回车；所有输入法合成都先于拦截判断放行。
  function handleKeydown(event) {
    if (!dock || dock.hidden || busyAction || !refs || !refs.view || !event || event.defaultPrevented) return;
    if (isComposing(event)) return;
    const target = event.target;
    const editor = refs.view.editor;
    if (target === editor && event.key === 'Enter' && editor.tagName === 'INPUT' && !event.shiftKey) {
      event.preventDefault();
      const questions = currentQuestions();
      if (questions.length > 1 && refs.currentIndex < questions.length - 1) goTo(refs.currentIndex + 1, true);
      else submitQuestion();
      return;
    }
    if (target && typeof target.closest === 'function' && target.closest('input, textarea, select, [contenteditable]')) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
    if (/^[1-9]$/.test(String(event.key || ''))) {
      const index = Number(event.key) - 1;
      if (refs.view.question.options[index]) {
        event.preventDefault();
        toggleOption(index);
      }
    }
  }

  const api = {
    configure,
    isAwaitingInput,
    statusBadgeHtml,
    sync,
    clearDraft,
    getDraft,
    __interactiveQuestionsReady: true,
  };
  injectStyle();
  if (typeof window.addEventListener === 'function') window.addEventListener('keydown', handleKeydown, true);
  window.TailAIInteractiveQuestions = api;
  return api;
}

// 直接加载时安全挂载；没有 DOM 的 Node 环境保持无副作用。
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  try { initInteractiveQuestions(); } catch (_) { /* 加载期 DOM 尚不完整时由后续初始化重试 */ }
}
