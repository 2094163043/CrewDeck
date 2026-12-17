const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../static/app.js'), 'utf8');

// —— 轻量 DOM 桩：同一 id 复用同一节点，classList 闭包绑定本节点 _c
const nodes = new Map();
function node(id) {
  if (nodes.has(id)) return nodes.get(id);
  const el = {id, hidden: true, disabled: false, textContent: '', title: '', className: '', style: {}, dataset: {}, events: {}, _c: new Set()};
  el.classList = {
    toggle(k, on) { const a = on === undefined ? !el._c.has(k) : Boolean(on); a ? el._c.add(k) : el._c.delete(k); return a; },
    contains: k => el._c.has(k)
  };
  el.addEventListener = (t, f) => { el.events[t] = f; };
  el.setAttribute = (k, v) => { el[k] = v; };
  el.focus = () => {}; el.contains = () => false;
  el.getBoundingClientRect = () => ({left: 0, top: 0});
  nodes.set(id, el);
  return el;
}
const get = id => node(id);
Object.assign(get('document'), {getElementById: get});
const env = {navigator: {}, window: get('window'), document: get('document'),
  localStorage: {getItem: () => null, setItem() {}},
  sessionStorage: {getItem: () => null, setItem() {}}, requestAnimationFrame() {}};
vm.runInNewContext(source.replace('  init();', '  Object.assign(globalThis,{state,bindMeters,computeActiveContextStats,updateConversationMeters,renderContextAlertBanner,mergeCompactResult,isAwaitingCompactRefresh,syncComposerActions,setCompactFn:fn=>compactFromComposer=fn});'), env);
const {state, bindMeters, computeActiveContextStats, updateConversationMeters, renderContextAlertBanner, mergeCompactResult, isAwaitingCompactRefresh, syncComposerActions} = env;

// 统一 100k 窗口；每 1% 对应 1000 输入 token，便于精确落在边界
state.contextWindows = {models: {codex: {A: {tokens: 100000, source: 'configured'}}}, defaults: {}, fallback: 0};
Object.assign(state, {selectedEngine: 'codex', selectedModel: 'A', activeThreadId: 't1',
  activePcSessionId: null, activeThread: null, compactionStatus: null, compactEvents: [], slashCaps: {compact: true}});
state.compactingThreads.clear();
let seq = 10;
const stepMsg = (pct, over = {}) => ({id: ++seq, role: 'assistant', engine: 'codex', status: 'done', content: '',
  stage_metrics: {usage_source: 'reported', exact_usage: true,
    api_steps: [{input_tokens: pct * 1000, output_tokens: 0, exact_usage: true}]}, ...over});
const banner = () => get('contextAlertBanner');
const render = msgs => { state.messages = Array.isArray(msgs) ? msgs : typeof msgs === 'number' ? [stepMsg(msgs)] : [msgs]; const ctx = computeActiveContextStats(); renderContextAlertBanner(ctx); return ctx; };

// 1. 70% / 84.9% 未达阈值，提示条保持隐藏
for (const pct of [70, 84.9]) { const ctx = render(pct); assert.equal(ctx.verifiedPct, pct); assert.equal(banner().hidden, true); }

// 2. 85% / 90% 进入危险档：文案给精确用量、窗口、1 位小数百分比与压缩建议
for (const pct of [85, 90]) {
  const ctx = render(pct);
  assert.equal(ctx.verifiedPct, pct); assert.equal(banner().hidden, false);
  assert.equal(banner().classList.contains('is-danger'), true);
  assert.equal(banner().classList.contains('is-critical'), false);
  assert.match(get('contextAlertDot').className, /is-warn/);
  const text = get('contextAlertText').textContent;
  assert.match(text, new RegExp(pct + '(\\.0)?k / 100k'));
  assert.ok(text.includes('（' + pct.toFixed(1) + '%）'));
  assert.match(text, /上下文已用/); assert.match(text, /建议执行 \/compact/);
}

// 3. 95% 临界：升级为 is-critical，圆点转错误色，提示立即压缩
{
  const ctx = render(95);
  assert.equal(banner().hidden, false);
  assert.equal(banner().classList.contains('is-critical'), true);
  assert.equal(banner().classList.contains('is-danger'), false);
  assert.match(get('contextAlertDot').className, /is-err/);
  const text = get('contextAlertText').textContent;
  assert.match(text, /95(\.0)?k \/ 100k/); assert.match(text, /上下文已达临界/); assert.match(text, /建议立即执行 \/compact/);
}

// 4. AGY 快照：仅模型匹配、时效新鲜的 agy_acp / agy_native_step 才可验证
state.selectedEngine = 'agy'; state.selectedModel = 'A'; state.activeThread = null;
const agy = (snap, status = null, model = 'A') => {
  state.compactionStatus = status;
  return render({id: ++seq, role: 'assistant', engine: 'agy', model, status: 'done', content: '',
    stage_metrics: {agy_usage_scope: 'prompt', ...(snap ? {context_snapshot: snap} : {})}});
};
const snap = (over = {}) => ({source: 'agy_acp', session_id: 's1', used: 90000, size: 100000, observed_at: 200, model: 'A', ...over});
let agyCtx = agy(snap());
assert.equal(agyCtx.verified, true); assert.equal(banner().hidden, false);
// source 为 agy_native_step 的有效快照同样可精准触发
const agyNative = agy(snap({source: 'agy_native_step'}));
assert.equal(agyNative.verified, true); assert.equal(banner().hidden, false);
for (const c of [agy(snap({model: 'B'})), agy(snap(), {engine: 'agy', session_id: 's1', last_compacted_at: 300}), agy(null)]) {
  assert.equal(c.verified, false); assert.equal(banner().hidden, true);
}

// 5. 估算拦截：字符估算、estimated 来源、exact_usage=false、流式 pending 均不得抬升 verifiedPct
state.selectedEngine = 'codex'; state.selectedModel = 'A'; state.compactionStatus = null;
const blocked = [];
blocked.push(render({id: 1, role: 'user', content: '字'.repeat(200000)}));
blocked.push(render(stepMsg(85, {stage_metrics: {usage_source: 'estimated', exact_usage: true, api_steps: [{input_tokens: 85000, output_tokens: 0, exact_usage: true}]}})));
blocked.push(render(stepMsg(90, {stage_metrics: {usage_source: 'reported', exact_usage: true, api_steps: [{input_tokens: 90000, output_tokens: 0, exact_usage: false}]}})));
const ctxPending = render([stepMsg(80), {id: ++seq, role: 'assistant', status: 'streaming', content: '流'.repeat(600000)}]);
assert.equal(ctxPending.verifiedPct, 80); assert.equal(banner().hidden, true);
for (const c of blocked) { assert.equal(c.verified, false); assert.equal(banner().hidden, true); }

// 6. 多步累计防误报：有工具步缺分步 step 时整轮 input 不可信；单步精确实报可信
const multi = render({id: ++seq, role: 'assistant', engine: 'codex', status: 'done', content: '', tool_events: [{id: 'x'}],
  stage_metrics: {usage_source: 'reported', exact_usage: true, input_tokens: 120000, output_tokens: 0}});
assert.equal(multi.verified, false); assert.equal(banner().hidden, true);
const single = render({id: ++seq, role: 'assistant', engine: 'codex', status: 'done', content: '',
  stage_metrics: {usage_source: 'reported', exact_usage: true, input_tokens: 88000, output_tokens: 0}});
assert.equal(single.verified, true); assert.equal(single.verifiedPct, 88); assert.equal(banner().hidden, false);

// 7. 压缩待刷新：refreshed=false 或旧 after_msg_id 期间隐藏，新实报后按新占比恢复
const tid = 't1';
render(88); assert.equal(banner().hidden, false);
// 不手动调用 updateConversationMeters()：验证 mergeCompactResult 自身联动立即隐藏
mergeCompactResult(tid, {compaction_status: {mode: 'native', refreshed_after_compact: false}});
assert.equal(banner().hidden, true);
assert.equal(isAwaitingCompactRefresh(), true);
mergeCompactResult(tid, {compaction_status: null});
state.compactEvents = [{id: 1, after_msg_id: state.messages.at(-1).id}]; updateConversationMeters();
assert.equal(banner().hidden, true);
const fresh = stepMsg(88);
state.messages = [fresh]; state.compactionStatus = {refreshed_after_compact: true};
state.compactEvents = [{id: 1, after_msg_id: fresh.id - 1}]; updateConversationMeters();
assert.equal(banner().hidden, false);
state.messages = [stepMsg(80)]; updateConversationMeters(); assert.equal(banner().hidden, true);

// 8. 守卫：跨引擎、本机会话、无会话、压缩中一律隐藏
state.compactionStatus = null; state.compactEvents = []; state.activePcSessionId = null;
const reset88 = over => { state.activeThreadId = 't1'; state.activeThread = null; state.activePcSessionId = null;
  state.compactingThreads.clear(); return {id: ++seq, role: 'assistant', engine: 'codex', status: 'done', content: '',
    stage_metrics: {usage_source: 'reported', exact_usage: true, api_steps: [{input_tokens: 88000, output_tokens: 0, exact_usage: true}]}, ...over}; };
state.messages = [reset88({engine: 'claude'})]; let cg = computeActiveContextStats(); renderContextAlertBanner(cg);
assert.equal(cg.verified, false); assert.equal(banner().hidden, true);
state.messages = [reset88()]; state.activePcSessionId = 'pc1'; cg = computeActiveContextStats(); renderContextAlertBanner(cg); assert.equal(banner().hidden, true);
state.activePcSessionId = null; state.activeThreadId = null; cg = computeActiveContextStats(); renderContextAlertBanner(cg); assert.equal(banner().hidden, true);
state.activeThreadId = 't1'; state.compactingThreads.set('t1', {}); cg = computeActiveContextStats(); renderContextAlertBanner(cg); assert.equal(banner().hidden, true);
state.compactingThreads.clear(); state.activeThread = {compacting: true}; cg = computeActiveContextStats(); renderContextAlertBanner(cg); assert.equal(banner().hidden, true);

// 9. 按钮联动：运行中禁用并改文案，结束后可点，缺少压缩能力则隐藏按钮
state.messages = [reset88()]; state.activeThread = {id: 't1', running: true}; state.slashCaps = {compact: true};
let clicks = 0; env.setCompactFn(() => clicks++); bindMeters();
const btn = get('contextAlertCompactBtn');
syncComposerActions();
assert.equal(btn.disabled, true); assert.equal(btn.textContent, '结束后可压缩');
btn.events.click(); assert.equal(clicks, 0);
state.activeThread = {id: 't1', running: false}; syncComposerActions();
assert.equal(btn.disabled, false); assert.equal(btn.textContent, '执行 /compact');
btn.events.click(); assert.equal(clicks, 1);
state.slashCaps = {compact: false}; syncComposerActions();
assert.equal(btn.hidden, true); assert.match(get('contextAlertText').textContent, /建议适时新开会话/);

// 10. 关闭记忆：同一 msgId 保持关闭；升级 critical 或换新 msgId 重新提醒；回落后重置记忆
state.slashCaps = {compact: true}; state.activeThread = null; state.messages = [stepMsg(88)];
renderContextAlertBanner(computeActiveContextStats()); assert.equal(banner().hidden, false);
const dismiss = get('contextAlertDismissBtn');
dismiss.events.click(); assert.equal(banner().hidden, true);
renderContextAlertBanner(computeActiveContextStats()); assert.equal(banner().hidden, true);
// 同轮 danger 升级到 critical：复用同一 msgId，仍应重新提醒
const mId = state.messages[0].id;
render([stepMsg(96, {id: mId})]); assert.equal(banner().hidden, false);
dismiss.events.click(); assert.equal(banner().hidden, true);
render(88); assert.equal(banner().hidden, false);
dismiss.events.click(); assert.equal(banner().hidden, true);
const sameId = state.messages[0].id;
render([stepMsg(60, {id: sameId})]); assert.equal(banner().hidden, true);
render([stepMsg(88, {id: sameId})]); assert.equal(banner().hidden, false);
