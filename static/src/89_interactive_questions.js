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
  // 409 后保留草稿供查看/复制，主线或分支的同步刷新不得顺手删除它。
  const expiredQuestions = new Set();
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
    return Boolean(dockQuestionId && collapsedQuestions.has(draftKey(currentThreadId, dockQuestionId)));
  }

  function setDockCollapsed(collapsed) {
    const next = Boolean(collapsed);
    if (next) cancelAutoAdvance();
    if (dockQuestionId) {
      const key = draftKey(currentThreadId, dockQuestionId);
      if (next) collapsedQuestions.add(key);
      else collapsedQuestions.delete(key);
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

  // 外链 app.css 已拥有内联卡片/定位胶囊样式时，以它为准；仅补齐缺失的基础样式。
  function stylesheetHasSelector(selector) {
    // 按括号深度拆分选择器列表，避免把 :is(.a, .iq-option) 内的片段误判为完整基础规则。
    const selectorParts = (value) => {
      const parts = [];
      let start = 0;
      let depth = 0;
      for (let i = 0; i < value.length; i += 1) {
        const ch = value[i];
        if (ch === '(' || ch === '[') depth += 1;
        else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
        else if (ch === ',' && depth === 0) {
          parts.push(value.slice(start, i).trim());
          start = i + 1;
        }
      }
      parts.push(value.slice(start).trim());
      return parts;
    };
    const matches = (rules) => {
      for (const rule of Array.from(rules || [])) {
        if (rule.selectorText && selectorParts(rule.selectorText).includes(selector)) return true;
        if (rule.cssRules && matches(rule.cssRules)) return true;
      }
      return false;
    };
    try {
      for (const sheet of Array.from(document.styleSheets || [])) {
        if (matches(sheet.cssRules)) return true;
      }
    } catch (_) { /* 跨域样式表不可读时按缺失处理，保留独立加载降级 */ }
    return false;
  }

  // 所有颜色沿用应用主题变量，暖色仅用于待回答与推荐，不做闪烁或全屏背景模糊。
  function injectStyle() {
    if (typeof document.getElementById !== 'function' || typeof document.createElement !== 'function') return;
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    if (!style) return;
    style.id = STYLE_ID;
    const css = `
.iq-status-pill{display:inline-flex;align-items:center;gap:6px;max-width:100%;padding:5px 8px;border:1px solid color-mix(in srgb,var(--warn,#d48216) 26%,var(--line,#e5e7eb));border-radius:999px;background:color-mix(in srgb,var(--warn,#d48216) 9%,var(--surface,#fff));color:var(--warn,#d48216);font-size:11px;font-weight:600;line-height:1;white-space:nowrap;vertical-align:middle}
.iq-status-dot{width:6px;height:6px;flex:0 0 6px;border-radius:50%;background:var(--warn,#d48216);box-shadow:0 0 0 3px color-mix(in srgb,var(--warn,#d48216) 12%,transparent)}
/* 侧栏徽标与等锁、运行图标同尺寸，暖色静态问号不参与闪烁动画。 */
.thread-state-ic.is-awaiting-input{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:15px;height:15px;font-size:12px;font-weight:600;line-height:1;color:var(--warn,#d48216);animation:none}
.iq-status-pill-sm{display:inline-flex;align-items:center;gap:3px;max-width:100%;padding:1px 5px;border:1px solid color-mix(in srgb,var(--warn,#d48216) 26%,var(--line,#e5e7eb));border-radius:999px;background:color-mix(in srgb,var(--warn,#d48216) 9%,var(--surface,#fff));color:var(--warn,#d48216);font-size:10.5px;font-weight:600;line-height:1.2;white-space:nowrap;vertical-align:middle;flex-shrink:0;font-variant-numeric:tabular-nums}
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
@media (hover: hover) and (pointer: fine){.iq-collapse-btn:hover{border-color:var(--line-strong,rgba(15,23,42,.14));background:var(--surface,#fff);color:var(--ink,#172033)}}
/* 收起态只保留一行头部，摘要单行省略，点击整条即可展开。 */
.iq-dock.is-collapsed{margin-bottom:8px;padding:6px 10px}
.iq-dock.is-collapsed .iq-dock-head{min-height:36px;margin-bottom:0;cursor:pointer;animation:iq-dock-collapse-in 140ms ease-out}
.iq-dock.is-collapsed .iq-dock-title,.iq-dock.is-collapsed .iq-dock-hint,.iq-dock.is-collapsed .iq-subagent-origin,.iq-dock.is-collapsed .iq-stepper,.iq-dock.is-collapsed .iq-body,.iq-dock.is-collapsed .iq-feedback,.iq-dock.is-collapsed .iq-footer{display:none!important}
.iq-dock.is-collapsed .iq-dock-summary{display:block}
@keyframes iq-dock-collapse-in{from{opacity:.65;transform:translateY(-2px)}to{opacity:1;transform:none}}
.iq-stepper{display:flex;gap:6px;max-width:100%;margin:0 0 10px;padding:2px;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:none}
.iq-stepper::-webkit-scrollbar{display:none}
.iq-step{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;min-width:40px;min-height:40px;padding:0 10px;border:1px solid var(--line,#e5e7eb);border-radius:999px;background:var(--surface-soft,#f3f5f9);color:var(--ink-3,#7b8494);font-family:inherit;font-size:12px;font-weight:600;line-height:1;cursor:pointer;transition:background-color .15s ease,border-color .15s ease,color .15s ease}
@media (hover: hover) and (pointer: fine){.iq-step:hover:not(:disabled){border-color:var(--line-strong,rgba(15,23,42,.14));color:var(--ink,#172033)}}
.iq-step.is-answered{border-color:color-mix(in srgb,var(--ok,#13966b) 34%,var(--line,#e5e7eb));background:color-mix(in srgb,var(--ok,#13966b) 8%,var(--surface,#fff));color:var(--ok,#13966b)}
.iq-step.is-current{border-color:var(--accent,#4f63eb);background:var(--accent-soft,rgba(79,99,235,.1));color:var(--accent,#4f63eb)}
.iq-step:disabled{cursor:default;opacity:.6}
.iq-step-check{display:none;font-size:13px;line-height:1}
.iq-step.is-answered .iq-step-number{display:none}
.iq-step.is-answered .iq-step-check{display:inline}
.iq-body{max-width:100%;max-height:clamp(150px,30vh,300px);padding:2px 2px 4px;overflow-y:auto;overscroll-behavior:auto;scrollbar-gutter:stable}
.iq-question{min-width:0}
.iq-question.is-entering{animation:iq-question-enter 120ms ease-out}
@keyframes iq-question-enter{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
.iq-question-head{display:flex;align-items:flex-start;gap:8px;min-width:0;margin:0 0 10px}
.iq-question-index{flex:none;padding-top:2px;color:var(--ink-3,#7b8494);font-size:11px;font-weight:600;white-space:nowrap}
.iq-question-title{min-width:0;margin:0;color:var(--ink,#172033);font-size:14px;font-weight:650;line-height:1.55;overflow-wrap:anywhere}
.iq-required{flex:none;margin-top:1px;padding:2px 5px;border-radius:5px;background:color-mix(in srgb,var(--warn,#d48216) 9%,var(--surface,#fff));color:var(--warn,#d48216);font-size:10px;line-height:1.4}
.iq-options{display:grid;gap:8px;min-width:0;margin:0;padding:0;border:0}
.iq-option{display:grid;grid-template-columns:auto auto minmax(0,1fr);align-items:start;gap:10px;width:100%;min-width:0;min-height:44px;margin:0;padding:10px 12px;border:1px solid var(--line,#e5e7eb);border-radius:11px;background:var(--surface,#fff);color:var(--ink,#172033);font:inherit;text-align:left;cursor:pointer;transition:background-color .15s ease,border-color .15s ease,color .15s ease}
@media (hover: hover) and (pointer: fine){.iq-option:hover{border-color:var(--line-strong,rgba(15,23,42,.14));background:var(--surface-soft,#f3f5f9)}}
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
.iq-editor{display:block;width:100%;min-width:0;min-height:42px;margin:0;padding:10px 12px;border:1px solid var(--line,#e5e7eb);border-radius:10px;outline:0;background:var(--surface-soft,#f3f5f9);color:var(--ink,#172033);font:inherit;font-size:13px;line-height:1.5;transition:border-color .15s ease,box-shadow .15s ease}
.iq-editor::placeholder{color:var(--ink-3,#7b8494);opacity:1}
.iq-editor:focus{border-color:var(--accent,#4f63eb);box-shadow:0 0 0 3px var(--accent-soft,rgba(79,99,235,.1))}
textarea.iq-editor{min-height:76px;max-height:180px;resize:vertical}
.iq-feedback{min-width:0;margin-top:10px;padding:8px 10px;border:1px solid color-mix(in srgb,var(--warn,#d48216) 24%,var(--line,#e5e7eb));border-radius:9px;background:color-mix(in srgb,var(--warn,#d48216) 8%,var(--surface,#fff));color:var(--warn,#d48216);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.iq-feedback.is-error{border-color:color-mix(in srgb,var(--err,#d94862) 28%,var(--line,#e5e7eb));background:color-mix(in srgb,var(--err,#d94862) 8%,var(--surface,#fff));color:var(--err,#d94862)}
.iq-footer{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;min-width:0;margin-top:12px;padding-top:11px;border-top:1px solid var(--line,#e5e7eb)}
.iq-footer-nav,.iq-footer-actions{display:flex;align-items:center;gap:8px;min-width:0}
.iq-progress{flex:none;color:var(--ink-3,#7b8494);font-size:11px;line-height:1.4;white-space:nowrap}
.iq-btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:40px;max-width:100%;padding:8px 12px;border:1px solid var(--line,#e5e7eb);border-radius:9px;background:var(--surface-soft,#f3f5f9);color:var(--ink-2,#455166);font-family:inherit;font-size:12.5px;font-weight:600;line-height:1.3;white-space:nowrap;cursor:pointer;transition:background-color .15s ease,border-color .15s ease,color .15s ease}
@media (hover: hover) and (pointer: fine){.iq-btn:hover:not(:disabled){border-color:var(--line-strong,rgba(15,23,42,.14));background:var(--surface,#fff);color:var(--ink,#172033)}}
.iq-btn:disabled{cursor:not-allowed;opacity:.55}
.iq-btn-primary{border-color:var(--accent,#4f63eb);background:var(--accent,#4f63eb);color:var(--surface,#fff)}
@media (hover: hover) and (pointer: fine){.iq-btn-primary:hover:not(:disabled){border-color:var(--accent,#4f63eb);background:var(--accent,#4f63eb);color:var(--surface,#fff);filter:brightness(.97)}}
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
@media (hover: hover) and (pointer: fine){.iq-subagent-jump:hover:not(:disabled){background:color-mix(in srgb,var(--accent,#4f63eb) 10%,transparent)}}
.iq-subagent-jump:disabled{cursor:not-allowed;opacity:.55}
/* 侧栏多引擎重叠图标栈：纯 transform/opacity 层叠，静态呈现、不做模糊与动画；颜色沿用主题变量，明暗主题自动适配。 */
.engine-icon-stack{display:inline-flex;align-items:center;position:relative;width:15px;height:15px;flex:none;vertical-align:middle}
.engine-icon-stack svg{width:12px;height:12px}
.engine-stack-item{position:absolute;left:0;top:0;display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;line-height:1}
.engine-stack-item:first-child{opacity:.42;transform:translate(-2.5px,.5px) scale(.88)}
.engine-stack-item:last-child{transform:none}
/* 暂搁徽标：柔和灰底胶囊，点击一键取消暂搁。 */
.snooze-pill{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:2px 7px;border:1px solid var(--line,#e5e7eb);border-radius:999px;background:var(--surface-soft,#f3f5f9);color:var(--ink-3,#7b8494);font-size:10.5px;font-weight:600;line-height:1.2;white-space:nowrap;vertical-align:middle;cursor:pointer;transition:background-color .15s ease,color .15s ease}
@media (hover: hover) and (pointer: fine){.snooze-pill:hover{color:var(--ink-2,#455166);border-color:var(--line-strong,rgba(15,23,42,.14))}}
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
  .iq-other-row input,.iq-other-row textarea,.iq-editor{font-size:13px;min-height:44px}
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
/* 思考框内联提问卡片与底部轻量定位胶囊：沿用主题变量自动适配明暗主题。 */
.inline-question-card,.inline-question-card *{box-sizing:border-box}
.inline-question-card [hidden]{display:none!important}
.inline-question-card{width:100%;min-width:0;max-width:100%;margin:4px 0 6px;padding:8px 10px calc(8px + env(safe-area-inset-bottom));border:1px solid var(--line,#e5e7eb);border-radius:11px;background:var(--surface,#fff);color:var(--ink,#172033);font-size:13px;line-height:1.55;overflow-wrap:anywhere;transform:translateZ(0);transition:border-color .16s ease,background-color .16s ease,opacity .16s ease}
.inline-question-card.is-pending{border-color:color-mix(in srgb,var(--warn,#d48216) 40%,var(--line,#e5e7eb));background:color-mix(in srgb,var(--warn,#d48216) 4%,var(--surface,#fff))}
.inline-question-card.is-collapsed{padding:6px 10px}
.inline-question-card .iq-inline-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:nowrap;gap:8px;min-width:0;margin-bottom:6px}
.inline-question-card.is-collapsed .iq-inline-head{margin-bottom:0;cursor:pointer}
.inline-question-card .iq-inline-heading{display:flex;align-items:center;gap:8px;min-width:0;flex:1 1 auto}
.inline-question-card .iq-card-title{min-width:0;margin:0;color:var(--ink,#172033);font-size:13px;font-weight:650;line-height:1.45;overflow-wrap:anywhere}
.inline-question-card .iq-inline-summary{display:none;min-width:0;color:var(--ink-2,#455166);font-size:12px;font-weight:550;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.inline-question-card .iq-inline-actions{display:flex;align-items:center;gap:6px;flex:none}
.inline-question-card .iq-inline-hint{flex:none;color:var(--ink-3,#7b8494);font-size:11px;white-space:nowrap}
.inline-question-card .iq-inline-collapse-btn{display:inline-flex;align-items:center;justify-content:center;flex:none;min-height:28px;padding:3px 9px;border:1px solid var(--line,#e5e7eb);border-radius:7px;background:var(--surface-soft,#f3f5f9);color:var(--ink-2,#455166);font-family:inherit;font-size:11.5px;font-weight:600;line-height:1.2;white-space:nowrap;cursor:pointer}
.inline-question-card.is-collapsed .iq-card-title,.inline-question-card.is-collapsed .iq-inline-hint,.inline-question-card.is-collapsed .iq-subagent-origin,.inline-question-card.is-collapsed .iq-stepper,.inline-question-card.is-collapsed .iq-body,.inline-question-card.is-collapsed .iq-feedback,.inline-question-card.is-collapsed .iq-footer{display:none!important}
.inline-question-card.is-collapsed .iq-inline-summary{display:block}
.inline-question-card .iq-body{max-width:100%;max-height:none;padding:2px 2px 4px;overflow-y:visible;overscroll-behavior:auto;scrollbar-gutter:auto}
.inline-question-card .iq-stepper{margin:0 0 6px}
.inline-question-card .iq-step{min-width:30px;min-height:28px;padding:0 8px}
.inline-question-card .iq-question-head{margin:0 0 6px}
.inline-question-card .iq-question-title{font-size:13px;line-height:1.45}
.inline-question-card .iq-options{gap:5px}
.inline-question-card .iq-option{grid-template-columns:auto auto minmax(0,1fr);min-height:34px;padding:6px 9px;gap:8px;border-radius:9px}
.inline-question-card .iq-option-text{font-size:13px;line-height:1.4}
.inline-question-card .iq-option-description{font-size:11.5px;line-height:1.4;margin-top:2px}
.inline-question-card .iq-other-row{margin-top:7px}
.inline-question-card .iq-editor{min-height:34px;padding:6px 10px;font-size:13px}
.inline-question-card .iq-footer{align-items:center;gap:6px;min-width:0;margin-top:8px;padding-top:7px}
.inline-question-card .iq-footer-nav,.inline-question-card .iq-footer-actions{display:flex;align-items:center;gap:6px;min-width:0}
.inline-question-card .iq-btn{min-height:32px;padding:5px 10px;font-size:12px}
.inline-question-card button:focus-visible,.inline-question-card .iq-editor:focus-visible{outline:2px solid var(--accent,#4f63eb);outline-offset:2px}
.inline-question-card .iq-answered-list{display:flex;flex-direction:column;gap:8px;min-width:0}
.inline-question-card .iq-answered-question{min-width:0}
.inline-question-card .iq-answered-q-title{display:flex;gap:6px;color:var(--ink,#172033);font-size:12.5px;font-weight:600;line-height:1.55;overflow-wrap:anywhere}
.inline-question-card .iq-answered-q-text{min-width:0}
.inline-question-card .iq-answered-answer{display:flex;flex-wrap:wrap;align-items:baseline;gap:5px;margin-top:4px;color:var(--ink-2,#455166);font-size:12px;line-height:1.55}
.inline-question-card .iq-answered-label{flex:none;color:var(--ink-3,#7b8494);font-size:11px}
.inline-question-card .iq-answered-values{display:inline-flex;flex-wrap:wrap;gap:4px;min-width:0}
.inline-question-card .iq-answered-chip{display:inline-flex;max-width:100%;padding:1px 6px;border:1px solid var(--line,#e5e7eb);border-radius:6px;background:var(--surface,#fff);overflow-wrap:anywhere}
.inline-question-card .iq-answered-options{display:flex;flex-wrap:wrap;gap:5px;margin-top:4px;padding:0;list-style:none}
.inline-question-card .iq-answered-option{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:2px 7px;border:1px solid var(--line,#e5e7eb);border-radius:7px;background:var(--surface,#fff);color:var(--ink-2,#455166);font-size:11.5px;line-height:1.45;overflow-wrap:anywhere}
.inline-question-card .iq-answered-option.is-selected{border-color:color-mix(in srgb,var(--accent,#4f63eb) 34%,var(--line,#e5e7eb));background:var(--accent-soft,rgba(79,99,235,.1));color:var(--ink,#172033)}
.inline-question-card .iq-answered-note-wrap{display:flex;flex-wrap:wrap;gap:5px;margin-top:4px;color:var(--ink-2,#455166);font-size:12px;line-height:1.55}
.inline-question-card .iq-answered-note{min-width:0;padding:2px 7px;border-left:2px solid var(--line,#e5e7eb);background:var(--surface,#fff);border-radius:0 6px 6px 0;overflow-wrap:anywhere}
.inline-question-card .iq-answered-empty{color:var(--ink-3,#7b8494);font-size:12px}
.iq-dock.iq-locator{display:flex;align-items:center;justify-content:space-between;gap:10px;box-sizing:border-box;width:100%;max-width:100%;min-width:0;margin:0 0 8px;padding:6px 10px;border:1px solid color-mix(in srgb,var(--warn,#d48216) 30%,var(--line,#e5e7eb));border-radius:999px;background:var(--surface,#fff);background-image:none;color:var(--ink-2,#455166);font-size:12px;line-height:1.4;box-shadow:none;overflow:hidden;transform:translateZ(0);transition:opacity .16s ease,transform .16s ease}
.iq-dock.iq-locator[hidden]{display:none!important}
.iq-locator-text{display:inline-flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto;overflow:hidden;white-space:nowrap;font-weight:550}
.iq-locator-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--warn,#d48216)}
.iq-locator-label{flex:none;color:var(--ink-2,#455166)}
.iq-locator-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ink-3,#7b8494);font-weight:400}
.iq-locator-btn{flex:none;display:inline-flex;align-items:center;gap:4px;min-height:30px;padding:4px 10px;border:1px solid color-mix(in srgb,var(--accent,#4f63eb) 32%,var(--line,#e5e7eb));border-radius:999px;background:color-mix(in srgb,var(--accent,#4f63eb) 8%,var(--surface,#fff));color:var(--accent,#4f63eb);font-family:inherit;font-size:11.5px;font-weight:600;line-height:1.2;white-space:nowrap;cursor:pointer;transition:background-color .15s ease,color .15s ease,transform .15s ease}
@media (hover: hover) and (pointer: fine){.iq-locator-btn:hover{background:color-mix(in srgb,var(--accent,#4f63eb) 14%,var(--surface,#fff))}}
.iq-locator-btn:focus-visible{outline:2px solid var(--accent,#4f63eb);outline-offset:2px}
@media (max-width:760px){.inline-question-card{padding:8px 9px;border-radius:10px}.inline-question-card .iq-inline-hint{display:none}.inline-question-card .iq-inline-collapse-btn{min-height:32px}.inline-question-card .iq-step{min-width:34px;min-height:34px}.inline-question-card .iq-option{min-height:38px;padding:7px 9px}.inline-question-card .iq-editor{font-size:13px;min-height:38px;padding:7px 10px}.inline-question-card .iq-footer{flex-direction:row;flex-wrap:wrap;align-items:center;gap:6px;margin-top:8px;padding-top:7px}.inline-question-card .iq-footer-nav{flex:1 1 100%;justify-content:space-between}.inline-question-card .iq-footer-actions{flex:1 1 100%;justify-content:space-between;min-width:0}.inline-question-card .iq-btn{min-height:38px;padding:7px 10px}}
@media (pointer:coarse){.inline-question-card .iq-inline-collapse-btn{min-height:32px}.inline-question-card .iq-step{min-width:34px;min-height:34px}.inline-question-card .iq-option{min-height:38px;padding:7px 9px}.inline-question-card .iq-btn{min-height:38px;padding:7px 10px}}
@media (max-width:420px){.iq-dock.iq-locator{gap:6px;padding:5px 8px;font-size:11.5px}.iq-locator-btn{padding:4px 8px;font-size:11px}.inline-question-card{padding:8px 9px;border-radius:10px}.inline-question-card .iq-inline-head{flex-wrap:nowrap}.inline-question-card .iq-inline-hint{display:none}}
@media (prefers-reduced-motion:reduce){.inline-question-card,.inline-question-card *,.iq-dock.iq-locator,.iq-dock.iq-locator *{animation:none!important;transition:none!important}.iq-spinner{border-right-color:currentColor}}
/* 框内字号智能分端自适应：桌面 13px、非苹果触屏 13.5px、苹果触屏文本输入 16px 防放大。 */
@media (pointer: coarse){:root:not(.is-apple-touch) :is(.iq-other-row input,.iq-other-row textarea,.iq-editor,.inline-question-card .iq-editor){font-size:13.5px !important}}
:root.is-apple-touch :is(.iq-other-row input,.iq-other-row textarea,.iq-editor,.inline-question-card .iq-editor){font-size:16px !important}
`;
    // app.css 当前完整提供 .inline-question-card / .iq-dock.iq-locator，
    // 但不提供 .iq-option 等基础样式：正常只注入基础层，绝不覆盖外链内联层。
    const inlineMarker = '/* 思考框内联提问卡片与底部轻量定位胶囊：';
    const markerIndex = css.indexOf(inlineMarker);
    const baseCss = markerIndex >= 0 ? css.slice(0, markerIndex) : css;
    const inlineCss = markerIndex >= 0 ? css.slice(markerIndex) : '';
    const chunks = [];
    if (!stylesheetHasSelector('.iq-option')) chunks.push(baseCss);
    if (inlineCss && !stylesheetHasSelector('.inline-question-card')) chunks.push(inlineCss);
    if (!chunks.length) return;
    style.textContent = chunks.join('\n');
    const host = document.head || document.documentElement;
    if (host && typeof host.appendChild === 'function') host.appendChild(style);
  }


  const inlineControllers = new Map();
  let activeInline = null;
  let dockRefs = null;
  let currentThread = null;
  let currentThreadId = '';
  let currentPending = null;
  let currentQuestionId = '';

  function makeElement(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function pendingRawId(pending) {
    if (!pending || typeof pending !== 'object') return '';
    const value = pending.id ?? pending.question_id ?? pending.question?.id;
    return value == null ? '' : String(value);
  }

  function draftKey(threadId, questionId) {
    const text = String(questionId == null ? '' : questionId);
    return String(threadId || '') + '\0' + (text || '__active_question__');
  }

  function resolveThreadId(thread) {
    const value = thread && typeof thread === 'object' ? (thread.id ?? thread.thread_id) : null;
    return value == null ? '' : String(value);
  }

  function pendingThreadId(pending, explicitThreadId) {
    const value = explicitThreadId ?? pending?.thread_id ?? pending?.threadId;
    return value == null ? '' : String(value);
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
    return String(pending?.message || pending?.title || pending?.prompt || '需要你的选择');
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
    const source = Array.isArray(pending?.questions) ? pending.questions
      : (pending && pending.question ? [pending.question] : []);
    return source.filter((question) => question && typeof question === 'object').map((question, index) => {
      const kind = questionKind(question);
      const secret = Boolean(question.is_secret || question.isSecret || question.secret);
      const multiline = kind === 'text' && !secret && Boolean(question.multiline || question.textarea
        || ['textarea', 'editor', 'long_text', 'multiline', '多行'].includes(String(question.input_kind ?? question.type ?? question.kind ?? '').toLowerCase()));
      const optionSource = Array.isArray(question.options) ? question.options : [];
      const rawKind = String(question.input_kind ?? question.type ?? question.kind ?? '').toLowerCase();
      // Pi confirm 与 AGY boolean 常不带选项，统一补成可直接点击的是非双选。
      const normalizedOptions = !optionSource.length && ['confirm', 'boolean'].includes(rawKind)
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
    const key = draftKey(threadId, questionId);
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

  function questionHint(pending) {
    return pending?.mode === 'live' ? '原轮等待中 · 提交后直接继续'
      : pending?.mode === 'followup' ? '等待回复 · 提交后自动续聊' : '选择后继续';
  }

  // 解析子代理详情抽屉入口：优先同 bundle 作用域的 openSubagent，其次 window 挂载的同名函数。
  function resolveOpenSubagent() {
    if (typeof openSubagent === 'function') return openSubagent;
    if (typeof window !== 'undefined' && typeof window.openSubagent === 'function') return window.openSubagent;
    return null;
  }

  function subagentOriginInfo(pending) {
    if (!pending || typeof pending !== 'object') return null;
    const runId = String(pending.source_run_id ?? pending.run_id ?? '').trim();
    if (pending.source !== 'subagent' && !runId) return null;
    return { runId, label: String(pending.source_label || pending.subagent_label || '').trim() };
  }

  function showToast(text, kind) {
    if (typeof hooks.onToast !== 'function') return;
    try { hooks.onToast(text, kind || 'info'); } catch (_) { /* 提示失败不影响草稿与主流程 */ }
  }

  function formatDurationMs(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value) || value <= 0) return '';
    if (value < 1000) return Math.round(value) + ' ms';
    if (value < 60000) {
      const seconds = value / 1000;
      return (seconds < 10 ? Math.round(seconds * 10) / 10 : Math.round(seconds)) + ' 秒';
    }
    const minutes = Math.floor(value / 60000), seconds = Math.round((value % 60000) / 1000);
    return minutes + ' 分' + (seconds ? ' ' + seconds + ' 秒' : '');
  }

  function parseMaybeJson(value) {
    if (value && typeof value === 'object') return value;
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text) return null;
    try { return JSON.parse(text); } catch (_) {}
    const candidates = [text.indexOf('{'), text.indexOf('[')].filter((index) => index >= 0);
    if (!candidates.length) return null;
    const start = Math.min(...candidates);
    const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
    if (end > start) {
      try { return JSON.parse(text.slice(start, end + 1)); } catch (_) {}
    }
    return null;
  }

  function looksLikeQuestions(list) {
    return Array.isArray(list) && list.some((item) => item && typeof item === 'object'
      && (item.question || item.title || item.prompt || item.label || item.options));
  }

  // 从提问工具事件/原生提问条目/resolution 中提取问题、答案与备注，绝不把原始 JSON 当正文展示。
  function collectQuestionFields(source) {
    const out = { questions: [], title: '', message: '', answers: null, note: '', action: '', duration_ms: null };
    const seen = new Set();
    const visit = (obj, depth = 0) => {
      if (!obj || depth > 4) return;
      if (typeof obj === 'string') {
        const parsed = parseMaybeJson(obj);
        if (parsed && typeof parsed === 'object') visit(parsed, depth + 1);
        return;
      }
      if (Array.isArray(obj)) {
        if (!out.questions.length && looksLikeQuestions(obj)) out.questions = obj;
        else for (const item of obj.slice(0, 4)) {
          if (item && typeof item === 'object' && !looksLikeQuestions(obj)) visit(item, depth + 1);
        }
        return;
      }
      if (typeof obj !== 'object' || seen.has(obj)) return;
      seen.add(obj);
      if (!out.questions.length) {
        if (looksLikeQuestions(obj.questions)) out.questions = obj.questions;
        else if (looksLikeQuestions(obj.question)) out.questions = obj.question;
        else if (Array.isArray(obj.question)) out.questions = obj.question;
        else if (obj.question && typeof obj.question === 'object' && (obj.question.question || obj.question.title || obj.question.prompt || obj.question.options)) out.questions = [obj.question];
      }
      if (!out.title && typeof obj.title === 'string' && obj.title.trim()) out.title = obj.title.trim();
      if (!out.title && typeof obj.question_title === 'string' && obj.question_title.trim()) out.title = obj.question_title.trim();
      if (!out.message && typeof obj.message === 'string' && obj.message.trim()) out.message = obj.message.trim();
      if (!out.answers && obj.answers && typeof obj.answers === 'object') out.answers = obj.answers;
      if (!out.note && typeof obj.note === 'string' && obj.note.trim()) out.note = obj.note.trim();
      if (!out.action && typeof obj.action === 'string' && obj.action.trim()) out.action = obj.action.trim();
      if (out.duration_ms == null && Number.isFinite(Number(obj.duration_ms))) out.duration_ms = Number(obj.duration_ms);
      for (const key of ['question_resolution', 'payload', 'data', 'result', 'args', 'arguments', 'input', 'tool_input', 'parameters', 'detail', 'output', 'value']) {
        const child = obj[key];
        if (child == null) continue;
        if (typeof child === 'string') {
          const parsed = parseMaybeJson(child);
          if (parsed && typeof parsed === 'object') visit(parsed, depth + 1);
        } else if (typeof child === 'object') visit(child, depth + 1);
      }
    };
    visit(source);
    return out;
  }

  function normalizeAnswerEntry(rawAnswer) {
    if (rawAnswer == null) return null;
    if (typeof rawAnswer === 'string' || typeof rawAnswer === 'number') return { selected: [rawAnswer], other_text: '' };
    if (Array.isArray(rawAnswer)) return { selected: rawAnswer.slice(), other_text: '' };
    if (typeof rawAnswer === 'object') {
      let selected = rawAnswer.selected ?? rawAnswer.values ?? rawAnswer.value ?? rawAnswer.answers ?? rawAnswer.choice ?? rawAnswer.choices;
      if (selected == null && rawAnswer.answer != null) selected = rawAnswer.answer;
      if (!Array.isArray(selected)) selected = selected == null || selected === '' ? [] : [selected];
      const other = rawAnswer.other_text ?? rawAnswer.otherText ?? rawAnswer.text ?? rawAnswer.custom ?? rawAnswer.other ?? rawAnswer.note ?? '';
      return { selected, other_text: String(other || '') };
    }
    return null;
  }

  function answerForQuestion(answers, question, index, total) {
    if (!answers) return null;
    if (Array.isArray(answers)) {
      const hit = answers.find((item) => item && typeof item === 'object'
        && (String(item.id ?? item.question_id ?? '') === String(question.id)
          || String(item.question ?? item.title ?? '') === question.title)) || answers[index];
      return normalizeAnswerEntry(hit);
    }
    if (typeof answers === 'object') {
      const keys = [question.id, String(question.id), question.title, String(index), String(index + 1)];
      for (const key of keys) {
        if (key != null && Object.prototype.hasOwnProperty.call(answers, key)) return normalizeAnswerEntry(answers[key]);
      }
      if (total === 1) {
        const values = Object.values(answers);
        if (values.length === 1) return normalizeAnswerEntry(values[0]);
      }
    }
    return null;
  }

  function renderQuestionArticleHtml(question, answer, index, total) {
    const selected = Array.isArray(answer?.selected) ? answer.selected : [];
    const optionsHtml = question.options.map((option, optionIndex) => {
      const isSelected = selected.some((value) => value === option.value);
      return '<button type="button" class="iq-option' + (isSelected ? ' is-selected' : '') + '"'
        + ' data-option-index="' + optionIndex + '" data-mode="' + escapeHtml(question.kind) + '"'
        + ' role="' + (question.kind === 'multiple' ? 'checkbox' : 'radio') + '"'
        + ' aria-checked="' + String(isSelected) + '">'
        + '<span class="iq-option-index">[' + (optionIndex + 1) + ']</span>'
        + '<span class="iq-option-indicator" aria-hidden="true"></span>'
        + '<span class="iq-option-main"><span class="iq-option-label"><span class="iq-option-text">' + escapeHtml(option.label) + '</span>'
        + (option.recommended ? '<span class="iq-recommend">推荐</span>' : '')
        + '</span>' + (option.description ? '<span class="iq-option-description">' + escapeHtml(option.description) + '</span>' : '') + '</span></button>';
    }).join('');
    const list = question.options.length
      ? '<div class="iq-options" role="' + (question.kind === 'multiple' ? 'group' : 'radiogroup') + '" aria-label="' + escapeHtml(question.title) + '">' + optionsHtml + '</div>'
      : '';
    const otherLabel = question.kind === 'text' ? '你的回复' : '自定义回复';
    const optional = question.kind === 'text' && question.required ? '（必填）' : '（可选）';
    const value = escapeHtml(answer?.other_text || '');
    const editor = question.multiline
      ? '<textarea class="iq-editor" aria-label="自定义回复" autocomplete="off" spellcheck="false" placeholder="' + escapeHtml(question.placeholder || DEFAULT_PLACEHOLDER) + '">' + value + '</textarea>'
      : '<input class="iq-editor" type="' + (question.secret ? 'password' : 'text') + '" aria-label="自定义回复" autocomplete="off" spellcheck="false" placeholder="' + escapeHtml(question.placeholder || DEFAULT_PLACEHOLDER) + '" value="' + value + '">';
    return '<article class="iq-question' + (question.required ? ' is-required' : '') + '">'
      + '<div class="iq-question-head"><span class="iq-question-index">第 ' + (index + 1) + ' 题</span>'
      + '<h3 class="iq-question-title">' + escapeHtml(question.title) + '</h3>'
      + (question.required ? '<span class="iq-required">必答</span>' : '') + '</div>'
      + list
      + '<div class="iq-other-row">'
      + (question.options.length ? '' : '<label class="iq-other-label"><span>' + otherLabel + '</span><span class="iq-optional">' + optional + '</span></label>')
      + editor + '</div>'
      + '</article>';
  }

  function renderStepperHtml(questions, currentIndex, draft, busy) {
    if (questions.length <= 1) return '<div class="iq-stepper" aria-label="问题切换" hidden></div>';
    return '<div class="iq-stepper" aria-label="问题切换">' + questions.map((question, index) => {
      const answered = hasAnswer(question, answerFor(draft, question));
      return '<button type="button" class="iq-step' + (answered ? ' is-answered' : '') + (index === currentIndex ? ' is-current' : '') + '"'
        + ' data-step="' + index + '"' + (index === currentIndex ? ' aria-current="step"' : '')
        + ' aria-label="第 ' + (index + 1) + ' 题' + (answered ? '，已答' : '，未答') + '"' + (busy ? ' disabled' : '')
        + '><span class="iq-step-number">' + (index + 1) + '</span><span class="iq-step-check" aria-hidden="true">✓</span></button>';
    }).join('') + '</div>';
  }

  function renderOriginHtml(pending) {
    const info = subagentOriginInfo(pending);
    if (!info) {
      return '<div class="iq-subagent-origin" hidden><span class="iq-subagent-origin-label"></span><button type="button" class="iq-subagent-jump" data-jump-subagent="" disabled>查看子代理</button></div>';
    }
    return '<div class="iq-subagent-origin"><span class="iq-subagent-origin-label">' + escapeHtml(info.label ? '来自子代理：' + info.label : '来自子代理') + '</span>'
      + '<button type="button" class="iq-subagent-jump" data-jump-subagent="' + escapeHtml(info.runId) + '"' + (info.runId ? '' : ' disabled') + '>查看子代理</button></div>';
  }

  function inlineQuestionSummaryText(questions, currentIndex, question, pending) {
    const title = String(question?.title || pendingTitle(pending || {}) || '').trim();
    return (questions.length > 1 ? '第 ' + (currentIndex + 1) + '/' + questions.length + ' 题 · ' : '') + title;
  }

  function renderInlinePendingQuestionCard(pending, msg, explicitThreadId, explicitViewId = '') {
    const questions = normalizeQuestions(pending);
    if (!questions.length) return '';
    const questionId = pendingRawId(pending);
    const threadId = pendingThreadId(pending, explicitThreadId);
    const key = draftKey(threadId, questionId);
    const draft = drafts.get(key) || createDraft(threadId, questionId, questions);
    const currentIndex = Math.max(0, Math.min(Number(draft.current_index) || 0, questions.length - 1));
    const question = questions[currentIndex];
    const answer = answerFor(draft, question);
    const collapsed = collapsedQuestions.has(key);
    const summaryText = inlineQuestionSummaryText(questions, currentIndex, question, pending);
    let answered = 0;
    questions.forEach((item) => { if (hasAnswer(item, answerFor(draft, item))) answered += 1; });
    return '<section class="inline-question-card is-pending' + (collapsed ? ' is-collapsed' : '') + '" data-inline-question-id="' + escapeHtml(questionId) + '"'
      + ' data-inline-thread-id="' + escapeHtml(threadId) + '" data-inline-view-id="' + escapeHtml(String(explicitViewId || msg?.viewId || '')) + '"'
      + ' data-inline-question-kind="pending" data-msg-id="' + escapeHtml(String(msg?.id ?? '')) + '"'
      + ' data-question-count="' + questions.length + '" role="group" aria-label="交互式提问">'
      + '<div class="iq-inline-head"><div class="iq-inline-heading">'
      + '<span class="iq-status-pill"><span class="iq-status-dot" aria-hidden="true"></span>待回答</span>'
      + '<h3 class="iq-card-title">' + escapeHtml(pendingTitle(pending)) + '</h3>'
      + '<span class="iq-inline-summary">' + escapeHtml(summaryText) + '</span>'
      + '</div><div class="iq-inline-actions">'
      + '<span class="iq-inline-hint">' + escapeHtml(questionHint(pending)) + '</span>'
      + '<button type="button" class="iq-inline-collapse-btn" data-action="toggle-inline-collapse" aria-expanded="' + String(!collapsed) + '" aria-label="' + (collapsed ? '展开提问' : '收起提问') + '">' + (collapsed ? '展开' : '收起') + '</button>'
      + '</div></div>'
      + renderOriginHtml(pending)
      + renderStepperHtml(questions, currentIndex, draft, false)
      + '<div class="iq-body">' + renderQuestionArticleHtml(question, answer, currentIndex, questions.length) + '</div>'
      + '<div class="iq-feedback" role="status" aria-live="polite" hidden></div>'
      + '<div class="iq-footer"><div class="iq-footer-nav"' + (questions.length <= 1 ? ' hidden' : '') + '>'
      + '<button type="button" class="iq-btn" data-action="prev"' + (questions.length <= 1 || currentIndex <= 0 ? ' disabled' : '') + '><span class="iq-spinner" aria-hidden="true"></span><span class="iq-btn-label">上一题</span></button>'
      + '<span class="iq-progress"' + (questions.length > 1 ? '' : ' hidden') + '>已答 ' + answered + ' / ' + questions.length + ' 题</span>'
      + '<button type="button" class="iq-btn" data-action="next"' + (questions.length <= 1 || currentIndex >= questions.length - 1 ? ' disabled' : '') + '><span class="iq-spinner" aria-hidden="true"></span><span class="iq-btn-label">下一题</span></button>'
      + '</div><div class="iq-footer-actions">'
      + '<button type="button" class="iq-btn iq-btn-skip" data-action="skip"><span class="iq-spinner" aria-hidden="true"></span><span class="iq-btn-label">跳过</span></button>'
      + '<button type="button" class="iq-btn iq-btn-primary" data-action="submit"><span class="iq-spinner" aria-hidden="true"></span><span class="iq-btn-label">提交并继续</span></button>'
      + '</div></div></section>';
  }

  function renderInlineAnsweredQuestionCard(itemOrTool, msg) {
    const resolution = itemOrTool?.question_resolution && typeof itemOrTool.question_resolution === 'object' ? itemOrTool.question_resolution : null;
    const payload = collectQuestionFields(itemOrTool);
    const rawQuestions = resolution && Array.isArray(resolution.questions) && resolution.questions.length
      ? resolution.questions : payload.questions;
    const questions = normalizeQuestions({ questions: rawQuestions });
    const answers = (resolution && resolution.answers && typeof resolution.answers === 'object') ? resolution.answers : payload.answers;
    const globalNote = String(resolution?.note ?? payload.note ?? '').trim();
    const action = String(resolution?.action ?? payload.action ?? itemOrTool?.action ?? itemOrTool?.status ?? '').toLowerCase();
    const skipped = ['skip', 'skipped', 'decline', 'cancel', 'cancelled', 'canceled'].includes(action);
    const durationText = formatDurationMs(resolution?.duration_ms ?? payload.duration_ms ?? itemOrTool?.duration_ms);
    let title = String(resolution?.title || payload.title || itemOrTool?.question_title
      || (itemOrTool?.kind === 'question' ? (itemOrTool.title || itemOrTool.message || '') : '') || '').trim();
    // 工具名不是提问标题，避免把内部工具名展示给用户。
    if (/^(?:Tool:\s*)?(?:ask_?question|askuserquestion|request_?user_?input|requestuserinput|elicitation)$/i.test(title)) title = '';
    const message = String(payload.message || (itemOrTool?.kind === 'question' ? itemOrTool.message || '' : '') || '').trim();
    const id = resolution?.question_id ?? resolution?.id ?? itemOrTool?.question_id ?? itemOrTool?.id ?? '';
    const statusLabel = skipped ? '已跳过' : '已回答';
    const questionRows = questions.map((question, index) => {
      const answer = answerForQuestion(answers, question, index, questions.length);
      const selectedRaw = Array.isArray(answer?.selected) ? answer.selected : [];
      const selectedLabels = selectedRaw.map((value) => {
        const matched = question.options.find((option) => option.value === value || String(option.value) === String(value) || option.label === String(value));
        return matched ? matched.label : String(value);
      });
      const otherText = String(answer?.other_text || '').trim();
      const hasResolvedAnswer = selectedLabels.length > 0 || Boolean(otherText);
      const optionsHtml = question.options.map((option) => {
        const isSelected = selectedRaw.some((value) => option.value === value || String(option.value) === String(value) || option.label === String(value));
        return '<span class="iq-answered-option' + (isSelected ? ' is-selected' : '') + '">' + escapeHtml(option.label)
          + (option.recommended ? '<span class="iq-recommend">推荐</span>' : '') + '</span>';
      }).join('');
      const answerHtml = hasResolvedAnswer
        ? '<div class="iq-answered-answer"><span class="iq-answered-label">已选</span><span class="iq-answered-values">'
          + (selectedLabels.length ? selectedLabels.map((label) => '<span class="iq-answered-chip">' + escapeHtml(label) + '</span>').join('') : '<span class="iq-answered-chip">未选择选项</span>')
          + '</span></div>'
          + (otherText ? '<div class="iq-answered-note-wrap"><span class="iq-answered-label">补充说明</span><span class="iq-answered-note">' + escapeHtml(otherText) + '</span></div>' : '')
        : '<div class="iq-answered-options">' + (optionsHtml || '<span class="iq-answered-empty">未记录选项</span>') + '</div>';
      const noteHtml = globalNote && !otherText
        ? '<div class="iq-answered-note-wrap"><span class="iq-answered-label">备注</span><span class="iq-answered-note">' + escapeHtml(globalNote) + '</span></div>'
        : '';
      return '<div class="iq-answered-question" data-question-id="' + escapeHtml(String(question.id)) + '">'
        + '<div class="iq-answered-q-title"><span class="iq-question-index">第 ' + (index + 1) + ' 题</span>'
        + '<span class="iq-answered-q-text">' + escapeHtml(question.title) + '</span></div>'
        + answerHtml + noteHtml + '</div>';
    }).join('');
    const customTitle = title && title !== '交互提问' ? '<span class="iq-card-title">' + escapeHtml(title) + '</span>' : '';
    const messageText = message && !/^\s*[[{]/.test(message) ? '<div class="iq-card-message">' + escapeHtml(message) + '</div>' : '';
    return '<section class="inline-question-card is-answered" data-inline-question-id="' + escapeHtml(String(id)) + '"'
      + ' data-inline-question-kind="answered" data-question-status="' + (skipped ? 'skipped' : 'answered') + '">'
      + '<div class="iq-card-head"><span class="iq-card-kicker">交互提问</span>' + customTitle
      + '<span class="iq-card-status ' + (skipped ? 'is-skipped' : 'is-answered') + '">' + statusLabel
      + (durationText ? ' · ' + escapeHtml(durationText) : '') + '</span></div>'
      + messageText
      + '<div class="iq-answered-list">' + (questionRows || '<div class="iq-answered-empty">已完成该提问</div>') + '</div></section>';
  }

  function renderInlineExpiredQuestionCard(pending, msg, draft, threadId, viewId) {
    const questions = normalizeQuestions(pending);
    const rows = questions.map((question, index) => {
      const answer = answerFor(draft || createDraft(threadId, pendingRawId(pending), questions), question);
      const selectedLabels = question.options.filter((option) => answer.selected.some((value) => value === option.value))
        .map((option) => option.label);
      const otherText = String(answer.other_text || '');
      return '<div class="iq-answered-question" data-question-id="' + escapeHtml(String(question.id)) + '">'
        + '<div class="iq-answered-q-title"><span class="iq-question-index">第 ' + (index + 1) + ' 题</span>'
        + '<span class="iq-answered-q-text">' + escapeHtml(question.title) + '</span></div>'
        + (selectedLabels.length ? '<div class="iq-answered-answer"><span class="iq-answered-label">已选</span><span class="iq-answered-values">'
          + selectedLabels.map((label) => '<span class="iq-answered-chip">' + escapeHtml(label) + '</span>').join('') + '</span></div>' : '')
        + (otherText ? '<div class="iq-answered-note-wrap"><span class="iq-answered-label">补充说明</span><span class="iq-answered-note">' + escapeHtml(otherText) + '</span></div>' : '')
        + '</div>';
    }).join('');
    const title = String(pending?.title || pending?.message || '交互提问');
    return '<section class="inline-question-card is-expired" data-inline-question-id="' + escapeHtml(pendingRawId(pending)) + '"'
      + ' data-inline-thread-id="' + escapeHtml(String(threadId || '')) + '" data-inline-view-id="' + escapeHtml(String(viewId || '')) + '"'
      + ' data-inline-question-kind="expired" data-question-status="expired" data-msg-id="' + escapeHtml(String(msg?.id ?? pending?.message_id ?? '')) + '">'
      + '<div class="iq-card-head"><span class="iq-card-kicker">交互提问</span><span class="iq-card-title">' + escapeHtml(title) + '</span>'
      + '<span class="iq-card-status is-skipped">已过期或已处理</span></div>'
      + '<div class="iq-card-message">该提问已不可提交，以下已选内容与输入草稿保留供查看或复制。</div>'
      + '<div class="iq-answered-list">' + (rows || '<div class="iq-answered-empty">未记录选项</div>') + '</div></section>';
  }

  function controllerKey(threadId, questionId) {
    return draftKey(threadId, questionId);
  }

  function readControllerRefs(card) {
    const find = (selector) => (typeof card.querySelector === 'function' ? card.querySelector(selector) : null);
    const refs = {
      card,
      head: find('.iq-inline-head'),
      title: find('.iq-card-title'),
      summary: find('.iq-inline-summary'),
      hint: find('.iq-inline-hint'),
      collapseBtn: find('.iq-inline-collapse-btn'),
      footerNav: find('.iq-footer-nav'),
      origin: find('.iq-subagent-origin'),
      originLabel: find('.iq-subagent-origin-label'),
      originJump: find('.iq-subagent-jump'),
      stepper: find('.iq-stepper'),
      body: find('.iq-body'),
      feedback: find('.iq-feedback'),
      prev: find('[data-action="prev"]'),
      next: find('[data-action="next"]'),
      progress: find('.iq-progress'),
      skip: find('[data-action="skip"]'),
      submit: find('[data-action="submit"]'),
      skipLabel: find('[data-action="skip"] .iq-btn-label'),
      submitLabel: find('[data-action="submit"] .iq-btn-label'),
      view: null,
    };
    if (refs.feedback) refs.feedback.hidden = true;
    return refs;
  }

  function controllerQuestionSignature(controller) {
    const question = controller.questions[controller.currentIndex];
    return question ? questionsSignature([question]) + '\n' + controller.currentIndex : '';
  }

  function bindViewFromDom(controller) {
    const body = controller.refs?.body;
    const question = controller.questions[controller.currentIndex];
    if (!body || !question) { controller.refs.view = null; return; }
    const article = typeof body.querySelector === 'function' ? body.querySelector('.iq-question') : null;
    const optionEls = typeof body.querySelectorAll === 'function' ? Array.from(body.querySelectorAll('.iq-option')) : [];
    controller.refs.view = {
      article,
      question,
      signature: controllerQuestionSignature(controller),
      questionIndex: controller.currentIndex,
      optionRefs: optionEls.map((element, index) => ({ element, option: question.options[index] })).filter((item) => item.option),
      editor: typeof body.querySelector === 'function' ? body.querySelector('.iq-editor') : null,
    };
  }

  function captureEditorState(card) {
    const editor = typeof card?.querySelector === 'function' ? card.querySelector('.iq-editor') : null;
    if (!editor) return null;
    const controller = card?._iqController;
    const view = controller?.refs?.view;
    return {
      value: String(editor.value ?? ''),
      focused: typeof document !== 'undefined' && document.activeElement === editor,
      selectionStart: typeof editor.selectionStart === 'number' ? editor.selectionStart : null,
      selectionEnd: typeof editor.selectionEnd === 'number' ? editor.selectionEnd : null,
      scrollTop: Number(editor.scrollTop) || 0,
      question: view?.question || null,
      questionIndex: controller?.currentIndex,
    };
  }

  function syncControllerEditorDraft(controller, editorState) {
    if (!controller || !editorState) return;
    const question = editorState.question || controller.questions[controller.currentIndex];
    if (!question) return;
    const answer = answerFor(controller.draft, question);
    const value = String(editorState.value ?? '');
    if (String(answer.other_text ?? '') === value) return;
    answer.other_text = value;
    drafts.set(draftKey(controller.threadId, controller.questionId), controller.draft);
  }

  function restoreEditorState(card, editorState) {
    if (!card || !editorState) return;
    const editor = typeof card.querySelector === 'function' ? card.querySelector('.iq-editor') : null;
    if (!editor) return;
    const view = card._iqController?.refs?.view;
    const sameQuestion = !editorState.question || Boolean(view
      && view.questionIndex === editorState.questionIndex
      && String(view.question?.id ?? '') === String(editorState.question.id ?? ''));
    // 真实切题时 value 属于旧题草稿，只迁移焦点；同位重建才恢复原输入值。
    if (sameQuestion) editor.value = String(editorState.value ?? '');
    if (editorState.focused) {
      try { editor.focus({ preventScroll: true }); } catch (_) { try { editor.focus(); } catch (_) {} }
    }
    if (sameQuestion && editorState.selectionStart != null && editorState.selectionEnd != null) {
      const length = String(editor.value ?? '').length;
      const start = Math.max(0, Math.min(Number(editorState.selectionStart) || 0, length));
      const end = Math.max(0, Math.min(Number(editorState.selectionEnd) || 0, length));
      try {
        if (typeof editor.setSelectionRange === 'function') editor.setSelectionRange(start, end);
        else { editor.selectionStart = start; editor.selectionEnd = end; }
      } catch (_) {}
    }
    editor.scrollTop = editorState.scrollTop;
  }

  function renderControllerBody(controller, force = false) {
    const question = controller.questions[controller.currentIndex];
    const body = controller.refs?.body;
    if (!question || !body) return;
    const signature = controllerQuestionSignature(controller);
    const view = controller.refs.view;
    const canReuse = !force && view?.article && view.article.isConnected !== false
      && body.isConnected !== false
      && (typeof body.contains !== 'function' || body.contains(view.article))
      && view.signature === signature;
    if (canReuse) {
      // normalizeQuestions 每次都会生成新对象；结构不变时只刷新引用，绝不重写 body。
      bindViewFromDom(controller);
      return;
    }
    const editorState = captureEditorState(controller.refs.card);
    syncControllerEditorDraft(controller, editorState);
    const answer = answerFor(controller.draft, question);
    body.innerHTML = renderQuestionArticleHtml(question, answer, controller.currentIndex, controller.questions.length);
    bindViewFromDom(controller);
    restoreEditorState(controller.refs.card, editorState);
  }

  function clearControllerFeedback(controller) {
    const feedback = controller.refs?.feedback;
    if (!feedback) return;
    feedback.hidden = true;
    feedback.textContent = '';
    feedback.classList?.remove?.('is-error');
    feedback.setAttribute('role', 'status');
  }

  function showControllerFeedback(controller, text, isError) {
    const feedback = controller.refs?.feedback;
    if (!feedback) return;
    feedback.textContent = String(text || '');
    feedback.classList?.toggle?.('is-error', Boolean(isError));
    feedback.setAttribute('role', isError ? 'alert' : 'status');
    feedback.hidden = false;
  }

  function refreshController(controller) {
    if (!controller || !controller.refs) return;
    const refs = controller.refs;
    const questions = controller.questions;
    const question = questions[controller.currentIndex];
    const draft = controller.draft;
    if (!question) return;
    const busy = Boolean(controller.busyAction) || Boolean(controller.expired);
    const collapsed = collapsedQuestions.has(draftKey(controller.threadId, controller.questionId));
    if (refs.card) refs.card.classList?.toggle?.('is-collapsed', collapsed);
    if (refs.collapseBtn) {
      refs.collapseBtn.setAttribute('aria-expanded', String(!collapsed));
      refs.collapseBtn.setAttribute('aria-label', collapsed ? '展开提问' : '收起提问');
      refs.collapseBtn.textContent = collapsed ? '展开' : '收起';
    }
    if (refs.summary) refs.summary.textContent = inlineQuestionSummaryText(questions, controller.currentIndex, question);
    if (refs.footerNav) refs.footerNav.hidden = questions.length <= 1;
    if (refs.title) refs.title.textContent = pendingTitle(controller.pending);
    if (refs.hint) refs.hint.textContent = questionHint(controller.pending);
    const info = subagentOriginInfo(controller.pending);
    if (refs.origin) {
      refs.origin.hidden = !info;
      if (info) {
        if (refs.originLabel) refs.originLabel.textContent = info.label ? '来自子代理：' + info.label : '来自子代理';
        if (refs.originJump) { refs.originJump.setAttribute('data-jump-subagent', info.runId || ''); refs.originJump.disabled = !info.runId; }
      } else if (refs.originJump) {
        refs.originJump.setAttribute('data-jump-subagent', '');
        refs.originJump.disabled = true;
      }
    }
    if (refs.stepper) {
      refs.stepper.hidden = questions.length <= 1;
      const steps = Array.from(refs.stepper.children || []);
      steps.forEach((step, index) => {
        const item = questions[index];
        if (!item) return;
        const isAnswered = Boolean(hasAnswer(item, answerFor(draft, item)));
        step.classList?.toggle?.('is-answered', isAnswered);
        step.classList?.toggle?.('is-current', index === controller.currentIndex);
        step.disabled = busy;
        if (index === controller.currentIndex) step.setAttribute('aria-current', 'step');
        else step.removeAttribute?.('aria-current');
        step.setAttribute('aria-label', '第 ' + (index + 1) + ' 题' + (isAnswered ? '，已答' : '，未答'));
      });
    }
    renderControllerBody(controller, false);
    const view = refs.view;
    if (view) {
      const answer = answerFor(draft, question);
      view.article?.classList?.toggle?.('is-required', question.required);
      view.optionRefs.forEach(({ element, option }) => {
        const isSelected = (answer.selected || []).some((value) => value === option.value);
        element.classList?.toggle?.('is-selected', isSelected);
        element.setAttribute('aria-checked', String(isSelected));
      });
      const editor = view.editor;
      if (editor) {
        const nextValue = String(answer.other_text || '');
        if (document.activeElement !== editor && String(editor.value || '') !== nextValue) editor.value = nextValue;
        editor.setAttribute('enterkeyhint', questions.length > 1 && controller.currentIndex < questions.length - 1 ? 'next' : 'done');
      }
    }
    let answered = 0;
    questions.forEach((item) => { if (hasAnswer(item, answerFor(draft, item))) answered += 1; });
    if (refs.progress) {
      refs.progress.textContent = '已答 ' + answered + ' / ' + questions.length + ' 题';
      refs.progress.hidden = questions.length <= 1;
    }
    if (refs.prev) refs.prev.disabled = busy || questions.length <= 1 || controller.currentIndex <= 0;
    if (refs.next) refs.next.disabled = busy || questions.length <= 1 || controller.currentIndex >= questions.length - 1;
    if (refs.submit) {
      refs.submit.disabled = busy;
      refs.submit.classList?.toggle?.('is-loading', controller.busyAction === 'submit');
      refs.submit.setAttribute('aria-busy', String(controller.busyAction === 'submit'));
    }
    if (refs.skip) {
      refs.skip.disabled = busy;
      refs.skip.classList?.toggle?.('is-loading', controller.busyAction === 'skip');
      refs.skip.setAttribute('aria-busy', String(controller.busyAction === 'skip'));
    }
    if (refs.submitLabel) refs.submitLabel.textContent = controller.expired ? '已过期' : controller.busyAction === 'submit' ? '提交中…' : '提交并继续';
    if (refs.skipLabel) refs.skipLabel.textContent = controller.expired ? '已过期' : controller.busyAction === 'skip' ? '跳过中…' : '跳过';
  }

  function playControllerQuestionEnter(controller) {
    const article = controller.refs?.view?.article;
    if (!article || typeof article.classList?.add !== 'function') return;
    try { if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return; } catch (_) {}
    const finish = () => {
      article.classList.remove('is-entering');
      if (typeof article.removeEventListener === 'function') {
        article.removeEventListener('animationend', onAnimationEnd);
        article.removeEventListener('animationcancel', onAnimationEnd);
      }
    };
    const onAnimationEnd = (event) => {
      if (!event || event.target === article) finish();
    };
    article.classList.add('is-entering');
    if (typeof article.addEventListener === 'function') {
      article.addEventListener('animationend', onAnimationEnd);
      article.addEventListener('animationcancel', onAnimationEnd);
    }
  }

  function goToController(controller, index, focusEditor) {
    cancelAutoAdvance();
    if (!controller || controller.busyAction || controller.expired) return;
    const questions = controller.questions;
    if (!questions.length) return;
    const nextIndex = Math.max(0, Math.min(Number(index) || 0, questions.length - 1));
    clearControllerFeedback(controller);
    if (nextIndex === controller.currentIndex) {
      refreshController(controller);
      if (focusEditor && controller.refs?.view?.editor) controller.refs.view.editor.focus?.();
      return;
    }
    controller.currentIndex = nextIndex;
    controller.draft.current_index = nextIndex;
    drafts.set(draftKey(controller.threadId, controller.questionId), controller.draft);
    renderControllerBody(controller, true);
    refreshController(controller);
    playControllerQuestionEnter(controller);
    if (focusEditor && controller.refs?.view?.editor) controller.refs.view.editor.focus?.();
  }

  function toggleOptionController(controller, index) {
    cancelAutoAdvance();
    if (!controller || controller.busyAction || controller.expired) return;
    const question = controller.questions[controller.currentIndex];
    const option = question?.options[index];
    if (!option) return;
    drafts.set(draftKey(controller.threadId, controller.questionId), controller.draft);
    const answer = answerFor(controller.draft, question);
    const exists = answer.selected.some((value) => value === option.value);
    if (question.kind === 'multiple') {
      answer.selected = exists ? answer.selected.filter((value) => value !== option.value) : answer.selected.concat([option.value]);
    } else {
      // 再次点击同一单选可取消，便于改为纯自定义回复。
      answer.selected = exists ? [] : [option.value];
    }
    clearControllerFeedback(controller);
    refreshController(controller);
    const questions = controller.questions;
    const fromIndex = controller.currentIndex;
    if (!controller.busyAction && controller.cardActive !== false && question.kind === 'single'
      && !exists && answer.selected.length > 0
      && questions.length > 1 && fromIndex < questions.length - 1) {
      const targetIndex = fromIndex + 1;
      const key = controller.key;
      const questionId = controller.questionId;
      autoAdvanceTimer = setTimeout(() => {
        autoAdvanceTimer = null;
        const current = controller.questions[controller.currentIndex];
        const currentAnswer = current ? answerFor(controller.draft, current) : null;
        if (controller.busyAction || controller.cardActive === false || activeInline !== controller
          || controller.questionId !== questionId || controller.key !== key
          || controller.currentIndex !== fromIndex || !current || current.kind !== 'single'
          || !currentAnswer || currentAnswer.selected.length === 0) return;
        goToController(controller, targetIndex);
      }, autoAdvanceDelay());
    }
  }

  function buildSubmitPayload(controller) {
    const answers = {};
    controller.questions.forEach((question) => {
      const answer = answerFor(controller.draft, question);
      const selected = question.options.filter((option) => answer.selected.some((value) => value === option.value))
        .map((option) => option.value);
      answers[question.id] = { selected, other_text: String(answer.other_text || '').trim() };
    });
    return { question_id: controller.pendingId, action: 'submit', answers, note: '' };
  }

  function buildSkipPayload(controller) {
    return { question_id: controller.pendingId, action: 'skip', answers: {}, note: '' };
  }

  function isExpiredQuestionError(error) {
    const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status ?? 0);
    const reason = String(error?.message || error?.detail || error || '');
    return status === 409 || /(?:提问.{0,12}(?:已)?(?:过期|失效|处理)|(?:已|已经)(?:被)?(?:回答|处理)|(?:expired|stale|already\s+(?:answered|handled|processed)|no\s+longer\s+(?:active|pending)))/i.test(reason);
  }

  function expireControllerCard(controller) {
    if (!controller) return;
    const key = draftKey(controller.threadId, controller.questionId);
    expiredQuestions.add(key);
    let card = controller.refs?.card;
    if (!card || card.isConnected === false) card = findInlineCard(controller.questionId, controller.threadId, controller.view);
    const attached = card?._iqController;
    const draft = drafts.get(key) || attached?.draft || controller.draft;
    const pending = attached?.pending || controller.pending;
    const msg = pending?.message_id != null ? {id: pending.message_id} : null;
    const html = renderInlineExpiredQuestionCard(pending, msg, draft, controller.threadId, controller.view?.viewId);
    if (html) {
      const holder = document.createElement('template');
      holder.innerHTML = html;
      const fresh = holder.content?.firstElementChild;
      if (fresh) {
        if (card) {
          card.className = fresh.className;
          card.innerHTML = fresh.innerHTML;
          for (const attr of Array.from(card.attributes || [])) {
            if (attr.name !== 'class') card.removeAttribute?.(attr.name);
          }
          for (const attr of Array.from(fresh.attributes || [])) card.setAttribute?.(attr.name, attr.value);
        } else {
          // 刷新可能已把服务端答案归档；此时仍把本地草稿作为过期卡片留在同一目标视图，供查看/复制。
          const root = controller.view?.container || document;
          const cards = typeof root?.querySelectorAll === 'function' ? Array.from(root.querySelectorAll('.inline-question-card')) : [];
          const archived = cards.find((item) => String(item?.dataset?.inlineQuestionId ?? '') === String(controller.questionId)
            && (!item?.dataset?.inlineThreadId || String(item.dataset.inlineThreadId) === String(controller.threadId)));
          if (archived?.parentNode) archived.parentNode.insertBefore(fresh, archived.nextSibling);
          else {
            const owner = cards.find((item) => String(item?.dataset?.msgId ?? '') === String(pending?.message_id ?? ''))
              || (typeof root?.querySelectorAll === 'function' ? Array.from(root.querySelectorAll('[data-msg-id]')).find((item) => String(item?.dataset?.msgId ?? '') === String(pending?.message_id ?? '')) : null);
            const host = owner?.querySelector?.('.worklog-body') || owner || root;
            if (typeof host?.appendChild === 'function') host.appendChild(fresh);
            else if (typeof root?.appendChild === 'function') root.appendChild(fresh);
          }
          card = fresh;
        }
      }
    }
    if (card) {
      delete card._iqController;
      delete card._iqBound;
    }
    controller.expired = true;
    controller.busyAction = '';
    controller.cardActive = false;
    inlineControllers.delete(key);
    if (activeInline === controller) activeInline = null;
  }

  async function performControllerAction(action, controller, payload) {
    cancelAutoAdvance();
    controller.busyAction = action;
    clearControllerFeedback(controller);
    refreshController(controller);
    try {
      const handler = hooks[action === 'submit' ? 'onSubmit' : 'onSkip'];
      if (typeof handler !== 'function') throw new Error('回调尚未配置');
      await handler(controller.threadId, payload);
    } catch (error) {
      if (isExpiredQuestionError(error)) {
        const expiredKey = draftKey(controller.threadId, controller.questionId);
        expiredQuestions.add(expiredKey);
        controller.expired = true;
        controller.busyAction = '';
        refreshController(controller);
        showControllerFeedback(controller, '提问已过期或已处理，正在刷新最新状态；你的选择与输入已保留。', false);
        let refreshed = null;
        let refreshFailed = false;
        if (typeof hooks.onExpired === 'function') {
          try {
            refreshed = await hooks.onExpired(controller.threadId, controller.pendingId, {pending: controller.pending, view: controller.view});
          } catch (refreshError) {
            refreshFailed = true;
          }
        }
        if (refreshFailed || refreshed === false || refreshed?.expired === false) {
          if (refreshFailed) {
            expireControllerCard(controller);
            showToast('提问已过期或已处理，状态刷新失败；草稿已保留', 'err');
          } else {
            expiredQuestions.delete(expiredKey);
            const activeController = inlineControllers.get(expiredKey) || controller;
            activeController.expired = false;
            activeController.busyAction = '';
            refreshController(activeController);
            showControllerFeedback(activeController, '刷新后提问仍在等待回答，可以继续提交。', false);
          }
        } else {
          expireControllerCard(controller);
        }
        return;
      }
      controller.busyAction = '';
      refreshController(controller);
      const reason = error && error.message ? String(error.message) : '';
      const message = (action === 'submit' ? '提交失败，请稍后重试' : '跳过失败，请稍后重试')
        + (reason ? '：' + reason : '') + '；你的选择与输入已保留。';
      showControllerFeedback(controller, message, true);
      showToast(message, 'err');
      return;
    }
    controller.busyAction = '';
    const key = draftKey(controller.threadId, controller.questionId);
    drafts.delete(key);
    expiredQuestions.delete(key);
    collapsedQuestions.delete(key);
    if (activeInline === controller) activeInline = null;
    controller.cardActive = false;
    inlineControllers.delete(controller.key);
    const pending = controller.pending;
    const actionKind = action === 'skip' ? 'skip' : 'answer';
    if (typeof finalizeAnsweredQuestionUI === 'function') {
      const targetView = controller.view || (typeof messageViewForThread === 'function' ? messageViewForThread(controller.threadId) : null);
      try { finalizeAnsweredQuestionUI(controller.threadId, pending, actionKind, action === 'submit' ? payload : { answers: {}, note: '' }, targetView); } catch (_) {}
    } else {
      if (currentPending && pendingRawId(currentPending) === String(controller.pendingId)) {
        currentPending = null;
        currentQuestionId = '';
        updateLocatorDom(false, 0, '');
      }
    }
    const mainTarget = typeof mainMessageView !== 'undefined' && controller.view === mainMessageView
      && typeof state !== 'undefined' && String(state.activeThreadId) === String(controller.threadId);
    if (mainTarget && typeof syncComposerActions === 'function') {
      try { syncComposerActions(); } catch (_) {}
    }
    refreshLocator();
  }

  function submitQuestionController(controller) {
    cancelAutoAdvance();
    if (!controller || controller.busyAction || controller.expired) return;
    const questions = controller.questions;
    const requiredQuestions = questions.filter((question) => question.required);
    const validationQuestions = requiredQuestions.length ? requiredQuestions : questions;
    const hasRequiredAnswer = validationQuestions.some((question) => hasAnswer(question, answerFor(controller.draft, question)));
    if (!hasRequiredAnswer) {
      const current = questions[controller.currentIndex];
      const target = validationQuestions.includes(current) ? controller.currentIndex : questions.indexOf(validationQuestions[0]);
      goToController(controller, target, true);
      showControllerFeedback(controller, '请先选择至少一个选项或填写自定义回复', false);
      return;
    }
    return performControllerAction('submit', controller, buildSubmitPayload(controller));
  }

  function skipQuestionController(controller) {
    cancelAutoAdvance();
    if (!controller || controller.busyAction || controller.expired) return;
    return performControllerAction('skip', controller, buildSkipPayload(controller));
  }

  function openSubagentFromController(controller, button) {
    const runId = button?.getAttribute?.('data-jump-subagent') || '';
    const open = resolveOpenSubagent();
    if (open && runId) {
      try { open(runId); } catch (_) { showToast('打开子代理详情失败'); }
    } else if (!open) {
      showToast('当前环境暂不支持查看子代理详情');
    }
  }

  function setInlineCollapsed(controller, collapsed) {
    if (!controller) return;
    const next = Boolean(collapsed);
    if (next) cancelAutoAdvance();
    const key = draftKey(controller.threadId, controller.questionId);
    if (next) collapsedQuestions.add(key);
    else collapsedQuestions.delete(key);
    if (controller.refs?.card) controller.refs.card.classList?.toggle?.('is-collapsed', next);
    refreshController(controller);
    scheduleLocatorVisibilitySync();
  }

  function expandInlineQuestion(questionId, context = {}) {
    const opts = typeof context === 'string' ? {threadId: context} : (context || {});
    const threadId = String(opts.threadId ?? currentThreadId ?? '');
    const key = draftKey(threadId, questionId);
    const had = collapsedQuestions.delete(key);
    const target = String(questionId ?? '');
    let expanded = had;
    for (const controller of inlineControllers.values()) {
      if (controller.key !== key || String(controller.questionId) !== target) continue;
      controller.refs?.card?.classList?.remove?.('is-collapsed');
      refreshController(controller);
      expanded = true;
    }
    const card = findInlineCard(questionId, threadId, opts.view);
    if (card) {
      card.classList?.remove?.('is-collapsed');
      expanded = true;
    }
    return expanded;
  }

  function bindControllerCard(card, controller) {
    if (!card || card._iqBound) return;
    card._iqBound = true;
    if (typeof card.addEventListener !== 'function') return;
    const current = () => card._iqController || null;
    card.addEventListener('click', (event) => {
      const controller = current();
      if (!controller) return;
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      const actionBtn = target.closest('[data-action]');
      if (actionBtn && card.contains?.(actionBtn)) {
        const action = actionBtn.getAttribute('data-action');
        if (action === 'toggle-inline-collapse') {
          setInlineCollapsed(controller, !collapsedQuestions.has(draftKey(controller.threadId, controller.questionId)));
          return;
        }
        if (action === 'prev') goToController(controller, controller.currentIndex - 1);
        else if (action === 'next') goToController(controller, controller.currentIndex + 1);
        else if (action === 'skip') skipQuestionController(controller);
        else if (action === 'submit') submitQuestionController(controller);
        return;
      }
      const headEl = target.closest('.iq-inline-head');
      if (headEl && card.contains?.(headEl) && collapsedQuestions.has(draftKey(controller.threadId, controller.questionId))) {
        setInlineCollapsed(controller, false);
        return;
      }
      const stepBtn = target.closest('[data-step]');
      if (stepBtn && card.contains?.(stepBtn)) { goToController(controller, Number(stepBtn.getAttribute('data-step')) || 0); return; }
      const optionBtn = target.closest('[data-option-index]');
      if (optionBtn && card.contains?.(optionBtn)) { toggleOptionController(controller, Number(optionBtn.getAttribute('data-option-index')) || 0); return; }
      const jumpBtn = target.closest('[data-jump-subagent]');
      if (jumpBtn && card.contains?.(jumpBtn)) openSubagentFromController(controller, jumpBtn);
    });
    card.addEventListener('input', (event) => {
      const controller = current();
      const target = event.target;
      if (!controller || !target || !target.classList?.contains?.('iq-editor')) return;
      cancelAutoAdvance();
      const question = controller.questions[controller.currentIndex];
      if (!question) return;
      const answer = answerFor(controller.draft, question);
      answer.other_text = String(target.value || '');
      drafts.set(draftKey(controller.threadId, controller.questionId), controller.draft);
      clearControllerFeedback(controller);
      refreshController(controller);
    });
    card.addEventListener('focusin', (event) => {
      const controller = current();
      if (!controller) return;
      if (event.target?.classList?.contains?.('iq-editor')) cancelAutoAdvance();
      activeInline = controller;
      controller.cardActive = true;
    });
  }

  function rebuildControllerDom(controller, pending, msg, editorState) {
    const state = editorState === undefined ? captureEditorState(controller.refs.card) : editorState;
    syncControllerEditorDraft(controller, state);
    const html = renderInlinePendingQuestionCard(pending, msg, controller.threadId, controller.view?.viewId);
    if (!html) return false;
    const holder = document.createElement('template');
    holder.innerHTML = html;
    const fresh = holder.content?.firstElementChild;
    if (!fresh) return false;
    controller.refs.card.innerHTML = fresh.innerHTML;
    controller.refs = readControllerRefs(controller.refs.card);
    controller.signature = questionsSignature(controller.questions);
    bindViewFromDom(controller);
    restoreEditorState(controller.refs.card, state);
    return true;
  }

  function mountInlinePendingCard(card, pending, msg, threadId, view = null) {
    if (!card || !pending) return null;
    threadId = pendingThreadId(pending, threadId);
    if (!threadId) return null;
    const questions = normalizeQuestions(pending);
    if (!questions.length) return null;
    const id = pendingRawId(pending);
    const key = controllerKey(threadId, id);
    const attached = card._iqController && String(card._iqController.questionId) === id
      && card._iqController.key === key ? card._iqController : null;
    let controller = inlineControllers.get(key) || attached;
    if (controller && controller.key !== key) {
      inlineControllers.delete(controller.key);
      controller.key = key;
      controller.threadId = threadId;
      inlineControllers.set(key, controller);
    }
    if (!controller) {
      const draft = ensureDraft(threadId, id, questions);
      controller = {
        key,
        questionId: id,
        pendingId: pending.id ?? pending.question_id ?? '',
        threadId,
        view,
        viewId: view?.viewId || '',
        pending,
        questions,
        draft,
        currentIndex: Math.max(0, Math.min(Number(draft.current_index) || 0, questions.length - 1)),
        signature: questionsSignature(questions),
        busyAction: '',
        cardActive: true,
        refs: readControllerRefs(card),
      };
      controller.refs.card = card;
      inlineControllers.set(key, controller);
      card._iqController = controller;
      card._iqPid = id;
      card.dataset.inlineThreadId = threadId;
      card.dataset.inlineViewId = view?.viewId || '';
      bindViewFromDom(controller);
      bindControllerCard(card, controller);
    } else {
      const previousCard = controller.refs?.card;
      const previousIndex = controller.currentIndex;
      const editorState = captureEditorState(previousCard || card);
      controller.threadId = threadId;
      controller.view = view;
      controller.viewId = view?.viewId || '';
      controller.pending = pending;
      controller.pendingId = pending.id ?? pending.question_id ?? '';
      controller.cardActive = true;
      if (previousCard !== card) {
        controller.refs = readControllerRefs(card);
        controller.refs.card = card;
        card._iqController = controller;
        card._iqPid = id;
      }
      card.dataset.inlineThreadId = threadId;
      card.dataset.inlineViewId = view?.viewId || '';
      const nextSignature = questionsSignature(questions);
      const draft = ensureDraft(threadId, id, questions);
      controller.draft = draft;
      controller.questions = questions;
      const nextIndex = Math.max(0, Math.min(Number(draft.current_index ?? controller.currentIndex) || 0, questions.length - 1));
      controller.currentIndex = nextIndex;
      const canReuseCard = previousCard === card
        && controller.signature === nextSignature
        && previousIndex === nextIndex
        && controller.refs?.body?.isConnected
        && controller.refs?.view?.article?.isConnected
        && (typeof card.contains !== 'function'
          || (card.contains(controller.refs.body) && card.contains(controller.refs.view.article)));
      if (canReuseCard) bindViewFromDom(controller);
      else rebuildControllerDom(controller, pending, msg, editorState);
      bindControllerCard(card, controller);
    }
    activeInline = controller;
    refreshController(controller);
    scheduleLocatorVisibilitySync();
    return controller;
  }

  function findInlineCard(questionId, threadId = '', view = null) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null;
    const root = view?.container || document;
    if (!root || typeof root.querySelectorAll !== 'function') return null;
    const target = String(questionId ?? '');
    const targetThreadId = String(threadId || '');
    for (const card of root.querySelectorAll('.inline-question-card.is-pending')) {
      const value = String(card?.dataset?.inlineQuestionId ?? card?.getAttribute?.('data-inline-question-id') ?? '');
      if (value !== target) continue;
      const cardThreadId = String(card?.dataset?.inlineThreadId ?? card?.getAttribute?.('data-inline-thread-id') ?? '');
      // 新卡片始终带归属；旧测试/历史卡片无归属时才保留单卡片兼容。
      if (targetThreadId && cardThreadId && cardThreadId !== targetThreadId) continue;
      return card;
    }
    return null;
  }

  function mountOrSyncInlineQuestionDom(root, msg, pending, context = {}) {
    if (!root) return;
    const opts = typeof context === 'string' ? {threadId: context} : (context || {});
    const view = opts.view || null;
    let targetPending = pending && typeof pending === 'object' ? pending : null;
    const threadId = pendingThreadId(targetPending, opts.threadId || view?.threadId || view?.thread?.id);
    if (!targetPending && typeof inlinePendingQuestionForMessage === 'function') {
      try { targetPending = inlinePendingQuestionForMessage(msg, undefined, view || (typeof mainMessageView !== 'undefined' ? mainMessageView : null)); } catch (_) {}
    }
    if (!targetPending || !threadId) return;
    const cards = [];
    if (root.classList?.contains?.('inline-question-card')) cards.push(root);
    if (typeof root.querySelectorAll === 'function') {
      for (const card of root.querySelectorAll('.inline-question-card.is-pending')) if (!cards.includes(card)) cards.push(card);
    }
    const targetId = pendingRawId(targetPending);
    for (const card of cards) {
      const cardId = String(card?.dataset?.inlineQuestionId ?? card?.getAttribute?.('data-inline-question-id') ?? targetId);
      if (targetId && cardId && cardId !== targetId) continue;
      const cardThreadId = String(card?.dataset?.inlineThreadId ?? card?.getAttribute?.('data-inline-thread-id') ?? '');
      if (cardThreadId && cardThreadId !== threadId) continue;
      mountInlinePendingCard(card, targetPending, msg, threadId, view);
    }
  }

  function isInlineCardVisible(questionId, threadId = currentThreadId) {
    const card = findInlineCard(questionId, threadId);
    if (!card) return false;
    const rect = typeof card.getBoundingClientRect === 'function' ? card.getBoundingClientRect() : null;
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    if (typeof card.closest === 'function') {
      const details = card.closest('details');
      if (details && !details.open) return false;
    }
    let viewTop = 0;
    let viewBottom = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : Infinity;
    const scroller = (typeof document.getElementById === 'function' ? document.getElementById('chatScroll') : null)
      || (typeof document.querySelector === 'function' ? document.querySelector('#chatScroll') : null);
    if (scroller && typeof scroller.getBoundingClientRect === 'function') {
      const scrollerRect = scroller.getBoundingClientRect();
      if (scrollerRect && scrollerRect.height > 0) {
        viewTop = Math.max(viewTop, scrollerRect.top);
        viewBottom = Math.min(viewBottom, scrollerRect.bottom);
      }
    }
    return rect.bottom > viewTop + 4 && rect.top < viewBottom - 4;
  }

  function ensureLocatorDock() {
    if (dock && dockRefs) return dock;
    if (typeof document.createElement !== 'function') return null;
    const probe = makeElement('section', 'iq-dock iq-locator');
    if (!probe || typeof probe.appendChild !== 'function' || typeof probe.setAttribute !== 'function') return null;
    dock = probe;
    dock.id = 'questionDock';
    dock.hidden = true;
    dock.setAttribute('role', 'region');
    dock.setAttribute('aria-label', '待回答提问定位');
    const text = makeElement('div', 'iq-locator-text');
    const dot = makeElement('span', 'iq-locator-dot');
    dot.setAttribute('aria-hidden', 'true');
    const label = makeElement('span', 'iq-locator-label', '待你回答');
    const title = makeElement('span', 'iq-locator-title');
    text.appendChild(dot);
    text.appendChild(label);
    text.appendChild(title);
    const button = makeElement('button', 'iq-locator-btn', '定位到问题 ↑');
    button.type = 'button';
    button.setAttribute('data-action', 'locate-question');
    button.addEventListener('click', () => {
      const pending = currentPending;
      if (!pending) return;
      const id = pendingRawId(pending);
      if (typeof locateInlineQuestion === 'function') {
        try { if (locateInlineQuestion(id, { focus: true, pending })) return; } catch (_) {}
      }
      const card = findInlineCard(id, currentThreadId);
      if (!card) return;
      if (typeof card.closest === 'function') {
        let details = card.closest('details');
        while (details) {
          details.open = true;
          details.setAttribute?.('open', '');
          details = details.parentElement ? details.parentElement.closest?.('details') : null;
        }
      }
      expandInlineQuestion(id);
      try {
        const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (typeof markChatScrollIntent === 'function') markChatScrollIntent();
        if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
      } catch (_) {}
      const control = typeof card.querySelector === 'function'
        ? card.querySelector('button.iq-option:not(:disabled), .iq-editor:not(:disabled), button[data-action="submit"]:not(:disabled), button:not(:disabled)')
        : null;
      try { control?.focus?.({ preventScroll: true }); } catch (_) { try { control?.focus?.(); } catch (_) {} }
    });
    dock.appendChild(text);
    dock.appendChild(button);
    dockRefs = { label, title, button };
    return dock;
  }

  function mountDock(hostEl) {
    if (!dock) return;
    let host = hostEl;
    if (host && host.classList && host.classList.contains('composer-island')) host = host.parentNode;
    if (!host) host = typeof document.querySelector === 'function' ? document.querySelector('.composer-inner') : null;
    if (!host || typeof host.appendChild !== 'function') return;
    const island = typeof host.querySelector === 'function' ? host.querySelector('.composer-island') : null;
    // 已处于正确位置时绝不移动节点，避免重复同步打断输入焦点。
    if (dock.parentNode === host && ((island && dock.nextSibling === island) || (!island && host.lastChild === dock))) return;
    if (island && typeof host.insertBefore === 'function') host.insertBefore(dock, island);
    else host.appendChild(dock);
  }

  function updateLocatorDom(show, count, title) {
    const hidden = !show;
    if (dock && dock.hidden !== hidden) dock.hidden = hidden;
    if (!dockRefs) return;
    const countText = '待你回答（' + Math.max(0, Number(count) || 0) + ' 题）';
    if (dockRefs.label && dockRefs.label.textContent !== countText) dockRefs.label.textContent = countText;
    const titleText = String(title || '');
    if (dockRefs.title && dockRefs.title.textContent !== titleText) dockRefs.title.textContent = titleText;
  }

  let locatorShown = false;
  let locatorCount = 0;
  let locatorTitle = '';
  let viewportBound = false;
  let visibilityFrame = 0;
  const boundScrollers = typeof WeakSet === 'function' ? new WeakSet() : null;

  function scheduleLocatorVisibilitySync() {
    if (typeof window === 'undefined') return;
    bindViewportWatchers();
    if (visibilityFrame) return;
    const raf = typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame.bind(window)
      : (fn) => setTimeout(fn, 16);
    visibilityFrame = raf(() => {
      visibilityFrame = 0;
      syncLocatorVisibility(false);
    });
  }

  function bindViewportWatchers() {
    if (viewportBound) return;
    viewportBound = true;
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const handler = () => {
      if (!currentPending) return;
      scheduleLocatorVisibilitySync();
    };
    window.addEventListener('scroll', handler, { passive: true, capture: true });
    window.addEventListener('resize', handler, { passive: true });
    const scroller = typeof document.getElementById === 'function' ? document.getElementById('chatScroll') : null;
    if (scroller && typeof scroller.addEventListener === 'function' && (!boundScrollers || !boundScrollers.has(scroller))) {
      if (boundScrollers) boundScrollers.add(scroller);
      scroller.addEventListener('scroll', handler, { passive: true });
    }
  }

  function syncLocatorVisibility(force = false) {
    if (!currentPending) {
      if (force || locatorShown) { locatorShown = false; locatorCount = 0; locatorTitle = ''; updateLocatorDom(false, 0, ''); }
      return;
    }
    const questions = normalizeQuestions(currentPending);
    if (!questions.length) {
      if (force || locatorShown) { locatorShown = false; updateLocatorDom(false, 0, ''); }
      return;
    }
    const title = pendingTitle(currentPending);
    const visible = isInlineCardVisible(pendingRawId(currentPending), currentThreadId);
    const show = !visible;
    // 仅当显隐、题数或标题真正变化时才写 DOM，避免滚动观察回调反复触发死循环。
    if (!force && show === locatorShown && questions.length === locatorCount && title === locatorTitle) return;
    locatorShown = show;
    locatorCount = questions.length;
    locatorTitle = title;
    updateLocatorDom(show, questions.length, title);
  }

  function refreshLocator() {
    if (typeof window !== 'undefined') bindViewportWatchers();
    syncLocatorVisibility(true);
  }

  const locallyAutoLocated = new Set();
  function localAutoLocateKey(threadId, pending) {
    const firstQuestion = Array.isArray(pending?.questions) ? pending.questions[0] : null;
    const text = String(firstQuestion?.question || firstQuestion?.title || firstQuestion?.prompt || firstQuestion?.label || pending?.question || '').replace(/\s+/g, ' ').trim().slice(0, 48);
    return [threadId || '', pending?.id ?? '', pending?.question_id ?? '', pending?.tool_id ?? '', pending?.message_id ?? '', text].join('\0');
  }
  function localAutoLocate(pending, threadId) {
    const key = localAutoLocateKey(threadId, pending);
    if (locallyAutoLocated.has(key)) return;
    const attempt = () => {
      if (!currentPending || localAutoLocateKey(currentThreadId || threadId, currentPending) !== key) return;
      const card = findInlineCard(pending.id ?? pending.question_id ?? '', threadId);
      if (!card) return;
      if (typeof card.closest === 'function') {
        let details = card.closest('details');
        while (details) {
          details.open = true;
          details.setAttribute?.('open', '');
          details = details.parentElement ? details.parentElement.closest?.('details') : null;
        }
      }
      let located = false;
      try {
        const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (typeof card.scrollIntoView === 'function') {
          if (typeof markChatScrollIntent === 'function') markChatScrollIntent();
          card.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
          located = true;
        }
      } catch (_) {}
      // 只有真实卡片完成滚动后才记账，未渲染时保留后续自动定位机会。
      if (located && currentPending && localAutoLocateKey(currentThreadId || threadId, currentPending) === key) locallyAutoLocated.add(key);
      scheduleLocatorVisibilitySync();
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => setTimeout(attempt, 0));
    } else {
      setTimeout(attempt, 0);
    }
  }

  function sync(thread, hostEl) {
    const source = thread && typeof thread === 'object' ? thread : null;
    const pending = source?.pending_question || null;
    const threadId = resolveThreadId(source) || (!source ? String(hooks.getActiveThreadId?.() || '') : '');
    const previousThreadId = currentThreadId;
    const previousQuestionId = currentQuestionId;
    const hasThreadContext = Boolean(source) || Boolean(threadId);
    currentThread = source;
    currentThreadId = threadId;
    if (!pending) {
      cancelAutoAdvance();
      if (previousQuestionId) {
        const key = draftKey(previousThreadId || threadId, previousQuestionId);
        if (hasThreadContext && !expiredQuestions.has(key)) drafts.delete(key);
        collapsedQuestions.delete(key);
        const controller = inlineControllers.get(controllerKey(previousThreadId || threadId, previousQuestionId));
        if (controller) controller.cardActive = false;
      }
      currentPending = null;
      currentQuestionId = '';
      locatorShown = false;
      locatorCount = 0;
      locatorTitle = '';
      if (dock) dock.hidden = true;
      return dock;
    }
    if (!ensureLocatorDock()) return null;
    mountDock(hostEl);
    const questions = normalizeQuestions(pending);
    const questionId = pendingRawId(pending);
    const resolvedThreadId = threadId || pendingThreadId(pending) || String(hooks.getActiveThreadId?.() || '');
    const questionChanged = Boolean(previousQuestionId && previousQuestionId !== questionId);
    const threadChanged = Boolean(previousThreadId && resolvedThreadId && previousThreadId !== resolvedThreadId);
    if (questionChanged || threadChanged) {
      cancelAutoAdvance();
      if (previousQuestionId) {
        const key = draftKey(previousThreadId || resolvedThreadId, previousQuestionId);
        if (!expiredQuestions.has(key)) drafts.delete(key);
        collapsedQuestions.delete(key);
        if (questionChanged || threadChanged) {
          const stale = inlineControllers.get(controllerKey(previousThreadId || resolvedThreadId, previousQuestionId));
          if (stale) { stale.cardActive = false; inlineControllers.delete(stale.key); }
        }
      }
    }
    if (!questions.length) {
      cancelAutoAdvance();
      currentPending = null;
      currentQuestionId = '';
      locatorShown = false;
      updateLocatorDom(false, 0, '');
      return dock;
    }
    currentPending = pending;
    currentQuestionId = questionId;
    ensureDraft(resolvedThreadId, questionId, questions);
    // 只同步主线定位器对应的卡片；分支卡片由目标 view 显式挂载。
    let existingCard = findInlineCard(questionId, resolvedThreadId);
    if (!existingCard && threadChanged && typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
      // 主线切走再切回时可能复用同一卡片节点；仅允许主线/无视图归属的旧节点迁移，绝不抓取侧边分支同题卡片。
      for (const card of document.querySelectorAll('.inline-question-card.is-pending')) {
        if (String(card?.dataset?.inlineQuestionId ?? '') !== questionId) continue;
        const ownerView = card._iqController?.view;
        if (!ownerView || (typeof mainMessageView !== 'undefined' && ownerView === mainMessageView)) { existingCard = card; break; }
      }
    }
    if (existingCard) mountInlinePendingCard(existingCard, pending, null, resolvedThreadId, typeof mainMessageView !== 'undefined' ? mainMessageView : null);
    locatorCount = questions.length;
    locatorTitle = pendingTitle(pending);
    syncLocatorVisibility(true);
    const scheduleLocatorRun = () => {
      if (typeof scheduleAutoLocatePendingQuestion === 'function') {
        try { scheduleAutoLocatePendingQuestion(resolvedThreadId, pending); } catch (_) { localAutoLocate(pending, resolvedThreadId); }
      } else {
        localAutoLocate(pending, resolvedThreadId);
      }
      scheduleLocatorVisibilitySync();
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => setTimeout(scheduleLocatorRun, 0));
    } else {
      setTimeout(scheduleLocatorRun, 0);
    }
    return dock;
  }

  function clearDraft(questionId, threadId = currentThreadId) {
    cancelAutoAdvance();
    const resolvedThreadId = String(threadId || currentThreadId || '');
    const key = draftKey(resolvedThreadId, questionId);
    const existed = drafts.delete(key);
    expiredQuestions.delete(key);
    collapsedQuestions.delete(key);
    const controller = inlineControllers.get(controllerKey(resolvedThreadId, questionId));
    if (controller) {
      controller.draft = createDraft(controller.threadId, controller.pendingId, controller.questions);
      controller.index = 0;
      controller.currentIndex = 0;
      refreshController(controller);
    } else if (currentPending && pendingRawId(currentPending) === String(questionId)
      && (!resolvedThreadId || resolvedThreadId === String(currentThreadId))) {
      const questions = normalizeQuestions(currentPending);
      ensureDraft(currentThreadId, questionId, questions);
    }
    return existed;
  }

  function getDraft(questionId, threadId = currentThreadId) {
    return copyDraft(drafts.get(draftKey(threadId || currentThreadId, questionId)));
  }

  function isAwaitingInput(thread) {
    return Boolean(thread && (thread.awaiting_input || thread.pending_question));
  }

  function statusBadgeHtml(thread, opts) {
    if (!isAwaitingInput(thread)) return '';
    const extra = opts && opts.className ? ' ' + escapeHtml(opts.className) : '';
    return '<span class="iq-status-pill' + extra + '"><span class="iq-status-dot" aria-hidden="true"></span>待回答</span>';
  }

  function getPendingQuestionForMessage(msg, index, thread) {
    if (!msg) return null;
    const sourceThread = thread && typeof thread === 'object' ? thread
      : (typeof state !== 'undefined' && state.activeThread ? state.activeThread : currentThread);
    const pending = sourceThread && typeof sourceThread.pending_question === 'object' ? sourceThread.pending_question : null;
    if (!pending) return null;
    const msgId = String(msg.id ?? '');
    if (pending.message_id != null && String(pending.message_id) === msgId) return pending;
    if (pending.message_id != null && typeof state !== 'undefined' && Array.isArray(state.messages)) {
      if (state.messages.some((item) => item?.role === 'assistant' && String(item.id) === String(pending.message_id))) return null;
    }
    if (typeof state !== 'undefined' && Array.isArray(state.messages)) {
      let msgIndex = Number.isInteger(index) ? index : state.messages.indexOf(msg);
      let lastAssistant = -1;
      state.messages.forEach((item, i) => { if (item?.role === 'assistant') lastAssistant = i; });
      if (msgIndex < 0 && state.messages.at(-1) === msg) msgIndex = state.messages.length - 1;
      return msgIndex >= 0 && msgIndex === lastAssistant ? pending : null;
    }
    return null;
  }

  function activeInlineController() {
    if (activeInline && activeInline.refs?.card && activeInline.cardActive !== false && inlineControllers.has(activeInline.key)) return activeInline;
    const focused = typeof document !== 'undefined' ? document.activeElement : null;
    if (focused) {
      for (const controller of inlineControllers.values()) {
        if (controller.cardActive !== false && controller.refs?.card?.contains?.(focused)) return controller;
      }
    }
    return activeInline && activeInline.cardActive !== false ? activeInline : null;
  }

  function handleKeydown(event) {
    if (!event || event.defaultPrevented) return;
    const controller = activeInlineController();
    if (!controller || controller.busyAction || !controller.refs?.view) return;
    const card = controller.refs.card;
    if (!card || card.hidden) return;
    if (isComposing(event)) return;
    const target = event.target;
    const editor = controller.refs.view.editor;
    if (target === editor && event.key === 'Enter' && editor.tagName === 'INPUT' && !event.shiftKey) {
      event.preventDefault();
      const questions = controller.questions;
      if (questions.length > 1 && controller.currentIndex < questions.length - 1) goToController(controller, controller.currentIndex + 1, true);
      else submitQuestionController(controller);
      return;
    }
    if (target && typeof target.closest === 'function' && target.closest('input, textarea, select, [contenteditable]')) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
    if (/^[1-9]$/.test(String(event.key || ''))) {
      const index = Number(event.key) - 1;
      if (controller.refs.view.question.options[index]) {
        event.preventDefault();
        toggleOptionController(controller, index);
      }
    }
  }

  function configure(nextHooks) {
    if (nextHooks && typeof nextHooks === 'object') {
      ['onSubmit', 'onSkip', 'onExpired', 'onToast', 'getActiveThreadId'].forEach((name) => {
        if (typeof nextHooks[name] === 'function') hooks[name] = nextHooks[name];
      });
    }
    return api;
  }

  const api = {
    configure,
    isAwaitingInput,
    statusBadgeHtml,
    sync,
    clearDraft,
    getDraft,
    getPendingQuestionForMessage,
    renderInlinePendingQuestionCard,
    renderInlineAnsweredQuestionCard,
    mountOrSyncInlineQuestionDom,
    expandInlineQuestion,
    refreshLocator,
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
