// 报错态与完成态的前端契约测试：仅在内存中拼接执行源码，不写入公共静态产物。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const sourceDir = path.join(root, 'static', 'src');
// 与打包脚本一致：按模块文件名排序拼接，依赖后续源码中的声明在运行时解析。
const files = fs.readdirSync(sourceDir).filter(name => name.endsWith('.js')).sort();
const bundle = files.map(name => fs.readFileSync(path.join(sourceDir, name), 'utf8')).join('\n');
const noop = () => {};
const element = new Proxy({}, {
  get(target, key) {
    if (key === 'classList') return {toggle: noop, contains: () => false, add: noop, remove: noop};
    if (key === 'dataset') return {};
    if (key === 'style') return {setProperty: noop};
    if (key === 'children' || key === 'childNodes') return [];
    if (key === 'addEventListener' || key === 'removeEventListener') return noop;
    return element;
  },
  set() { return true; },
});
const document = new Proxy({}, {
  get(target, key) {
    if (key === 'documentElement') return element;
    if (key === 'readyState') return 'loading';
    if (key === 'querySelectorAll') return () => [];
    if (key === 'querySelector') return () => element;
    if (key === 'getElementById') return () => element;
    if (key === 'createElement' || key === 'createDocumentFragment') return () => element;
    if (key === 'addEventListener') return noop;
    return element;
  },
});
const storage = new Map();
const sandbox = {
  console,
  document,
  navigator: {userAgent: 'node', platform: 'Linux'},
  location: {protocol: 'http:', host: 'localhost', pathname: '/', search: '', hash: ''},
  history: {replaceState: noop, pushState: noop},
  localStorage: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
  },
  sessionStorage: {getItem: () => null, setItem: noop, removeItem: noop},
  setTimeout: () => 0,
  clearTimeout: noop,
  setInterval: () => 0,
  clearInterval: noop,
  requestAnimationFrame: () => 0,
  queueMicrotask: noop,
  cancelAnimationFrame: noop,
  fetch: async () => ({ok: true, status: 200, json: async () => ({}), headers: {get: () => null}}),
  performance: {now: () => 0},
  URL,
  URLSearchParams,
  TextEncoder,
  TextDecoder,
  AbortController,
  MutationObserver: class {observe() {} disconnect() {}},
  ResizeObserver: class {observe() {} disconnect() {}},
  WebSocket: class {close() {}},
  Event: class {},
  CustomEvent: class {},
  atob: value => Buffer.from(value, 'base64').toString('binary'),
  btoa: value => Buffer.from(value, 'binary').toString('base64'),
  crypto: require('node:crypto').webcrypto,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.innerWidth = 1280;
sandbox.innerHeight = 800;
sandbox.matchMedia = () => ({matches: false, addEventListener: noop, removeEventListener: noop});
sandbox.getComputedStyle = () => ({getPropertyValue: () => ''});
sandbox.IntersectionObserver = class {observe() {} disconnect() {}};
const context = vm.createContext(sandbox);
const expose = `
globalThis.__errorNotDoneTest = {
  state, renderCard, rowTime, rowState, rowSub, isCloudThreadDone, sidebarStatusKey,
  renderErrorCard, messageDoneAt, overviewProgress, buildTurnTimeline, effectiveTurnOutcome, projectStreamMessage
};
`;
vm.runInContext(bundle.replace("  init();", expose), context, {filename: 'static/src/bundle.js'});
const ui = sandbox.__errorNotDoneTest;
assert.ok(ui && ui.state, '源码 bundle 必须可执行并暴露测试接口');

const {state, renderCard, rowTime, rowState, rowSub, isCloudThreadDone, sidebarStatusKey, messageDoneAt, overviewProgress, buildTurnTimeline, effectiveTurnOutcome, projectStreamMessage} = ui;
state.activeThreadId = 't1';
state.activeThread = {id: 't1'};
state.activePcSessionId = null;
state.permissionMode = 'auto';
state.messages = [];
state.exits = [];
state.thinkTranslations = new Map();
state.thinkTranslatePending = new Set();
state.traceOpenOverrides = new Map();
state.compactingThreads = new Map();
state.compactEvents = [];

function renderMessage(status, errorText, extra = {}) {
  const msg = {
    id: 'm1', role: 'assistant', engine: 'agy', model: 'test-model', status,
    content: '', thinking: '', created_at: 1700000000, duration_ms: 5000,
    done_at: 1700000005, error_text: errorText, tool_events: [], ...extra,
  };
  state.messages = [msg];
  return {msg, html: renderCard(msg, 0, '')};
}

// 有错误文本与错误文本瞬空两种情况，都必须保留红色错误框并隔离完成态。
for (const errorText of ['执行失败：服务异常', '']) {
  const {msg, html} = renderMessage('error', errorText);
  assert.equal(messageDoneAt(msg), 0, 'error 消息不得有完成时间');
  assert.match(html, /class="msg-error(?:\s|")/, 'error 消息必须渲染红色错误卡片');
  for (const forbidden of ['完成于', 'msg-done-time', 'msg-done-hover', 'data-learn', '沉淀经验']) {
    assert.ok(!html.includes(forbidden), `error 消息不得包含完成态标记：${forbidden}`);
  }
}

// 侧栏历史完成时间不能覆盖最新一轮异常状态。
const thread = {
  id: 't1', title: '报错会话', last_status: 'error', last_done_at: 1700000000,
  updated_at: 1700000100, last_duration_ms: 5000, unread_done: 0, running: false,
};
state.threads = [thread];
assert.equal(isCloudThreadDone(thread), false, '异常会话不得判定为完成');
const timeHtml = rowTime(thread);
assert.ok(!timeHtml.includes('完成于'), '异常会话侧栏时间不得显示完成于');
assert.ok(!timeHtml.includes('thread-done-hover'), '异常会话侧栏不得显示完成时钟');
const subHtml = rowSub(thread);
assert.ok(subHtml.includes('执行异常'), '异常会话清除未读后仍须显示执行异常');
assert.ok(!subHtml.includes('完成 '), '异常会话侧栏不得显示完成文案');

// 后端把中断态与旧未读完成标同时下发时，中断必须优先于完成勾、完成文案和完成分组。
const interruptedDoneThread = {...thread, last_status: 'done', inbox_kind: 'interrupted', unread_done: 1};
assert.match(rowState(interruptedDoneThread), /is-err-unread/, '中断态必须显示异常图标');
assert.doesNotMatch(rowState(interruptedDoneThread), /is-done-unread|✓/, '中断态不得显示完成勾');
const interruptedSubHtml = rowSub(interruptedDoneThread);
assert.match(interruptedSubHtml, /已中断/, '中断态副信息必须显示已中断');
assert.doesNotMatch(interruptedSubHtml, /已完成/, '中断态副信息不得显示已完成');
assert.ok(!rowTime(interruptedDoneThread).includes('完成于'), '中断态侧栏时间不得显示完成于');
assert.equal(isCloudThreadDone(interruptedDoneThread), false, '中断态即使 unread_done=1 也不得判定为完成');
assert.equal(sidebarStatusKey(interruptedDoneThread, false), 'status:inbox', '中断态必须归入需处理');

// 二次核验触发的自动切号必须展示专用原因。
const {html: switchHtml} = renderMessage('done', '', {
  stage_metrics: {account_switches: [{
    trigger: 'agy_verification_required', from_label: '主账号', to_label: '备用账号',
  }]},
});
assert.ok(switchHtml.includes('触发二次核验拦截'), '二次核验切号提示条必须可见');
assert.ok(switchHtml.includes('主账号') && switchHtml.includes('备用账号'), '切号提示须保留账号名称');
assert.ok(switchHtml.includes('data-account-switch-banner="1"'), '切号提示条契约类名必须保留');

const planMessage = (status, statuses, extra = {}) => ({
  role: 'assistant', status, duration_ms: 5000, tool_events: [{
    name: 'TodoWrite', detail: {todos: statuses.map((stepStatus, index) => ({content: `步骤${index + 1}`, status: stepStatus}))},
  }], ...extra,
});
const closedPlanProgress = overviewProgress(planMessage('done', ['completed', 'completed', 'completed', 'completed', 'skipped']));
assert.match(closedPlanProgress, /任务进度 5\/5/, 'done 与 skipped 都应计入已收束步骤');
assert.match(closedPlanProgress, /已完成/, '全部 done\/skipped 必须显示已完成');
assert.match(closedPlanProgress, /100%/, '全部 done\/skipped 进度必须为 100%');
for (const status of ['failed', 'pending', 'in_progress']) {
  const html = overviewProgress(planMessage('done', ['completed', status]));
  assert.match(html, /已中断/, `已结束但残留 ${status} 步骤必须显示已中断`);
  assert.doesNotMatch(html, /已完成|进行中/, `已结束但残留 ${status} 步骤不得显示完成或进行中`);
}
assert.match(overviewProgress(planMessage('streaming', ['completed', 'in_progress'])), /进行中/, '流式未完成计划仍应显示进行中');
assert.match(overviewProgress(planMessage('done', ['completed', 'skipped'], {stage_metrics: {silence_watchdog: {state: 'auto_ended'}}})), /已中断/, '看门狗自动收尾必须显示已中断');
assert.match(overviewProgress(planMessage('interrupted', ['completed', 'skipped'])), /已中断/, '非流式中断状态必须显示已中断');

const timelineTerminal = msg => buildTurnTimeline({}, msg).at(-1).status;
assert.equal(timelineTerminal({status: 'done', tool_events: []}), '完成', '无计划完成消息保持原行为');
assert.equal(timelineTerminal(planMessage('done', ['completed', 'completed', 'skipped'])), '完成', '全部 done\/skipped 计划保持完成');
for (const status of ['failed', 'pending', 'in_progress']) {
  assert.equal(timelineTerminal(planMessage('done', ['completed', status])), '中断', `未完计划 ${status} 的时间线终态必须为中断`);
}
assert.equal(timelineTerminal({status: 'done', stage_metrics: {silence_watchdog: {state: 'auto_ended'}}}), '中断', '看门狗自动收尾的时间线终态必须为中断');
assert.equal(timelineTerminal({status: 'streaming', stage_metrics: {silence_watchdog: {state: 'auto_ended'}}}), '进行中', '流式看门狗标记不得提前结束时间线');

// 有效完成契约：兼容仅传 thread 摘要，并覆盖所有假完成异常态。
const doneSummary = {id: 't1', running: false, last_status: 'done', unread_done: 0};
assert.equal(effectiveTurnOutcome(doneSummary).outcome, 'completed', '仅含 last_status 的侧栏摘要必须判为有效完成');
assert.equal(isCloudThreadDone(doneSummary), true, '侧栏完成筛选必须接受 last_status 摘要');
const outcomeCases = [
  [{status: 'done', stage_metrics: {silence_watchdog: {state: 'auto_ended'}}}, null, 'interrupted', 'watchdog_auto_ended'],
  [{status: 'done', tool_events: [{name: 'TodoWrite', detail: {todos: [{status: 'completed'}, {status: 'failed'}]}}]}, null, 'interrupted', 'plan_failed'],
  [{status: 'done', tool_events: [{name: 'TodoWrite', detail: {todos: [{status: 'completed'}, {status: 'in_progress'}]}}]}, null, 'interrupted', 'plan_unfinished'],
  [{status: 'done'}, {inbox_kind: 'interrupted'}, 'interrupted', 'inbox_kind'],
  [{status: 'done', inbox_kind: 'interrupted'}, {inbox_kind: 'unread_done'}, 'interrupted', 'inbox_kind'],
  [{status: 'done', unread_done: 2}, null, 'interrupted', 'unread_interrupted'],
  [{status: 'done'}, {awaiting_input: true, pending_question: {id: 'pq'}}, 'awaiting_input', 'awaiting_input'],
  [{status: 'error'}, null, 'failed', 'status_failed'],
  [{status: 'done', error_text: '用户已中断执行'}, null, 'interrupted', 'interruption_error'],
  [{status: 'streaming'}, null, 'pending', 'running'],
];
for (const [msg, thread, outcome, reason] of outcomeCases) {
  const actual = effectiveTurnOutcome(msg, thread);
  assert.equal(actual.outcome, outcome);
  assert.equal(actual.reason, reason);
  assert.equal(actual.isEffectiveDone, outcome === 'completed');
}

// 共享流式投影：无 DOM 依赖，返回字段供看板/分支侧栏直接消费。
const projectedDone = projectStreamMessage({id: 9, role: 'assistant', status: 'done', content: '<think>推理</think>正文', thinking: '', tool_events: []}, {index: 0, thread: null});
assert.deepEqual(Object.keys(projectedDone), ['parsed', 'sm', 'bodyState', 'body', 'provisionalBody', 'isPromoted', 'thinking', 'outcome', 'isStreaming', 'hasThinking']);
assert.equal(projectedDone.body, '正文');
assert.equal(projectedDone.thinking, '推理');
assert.equal(projectedDone.outcome.isEffectiveDone, true);

// status=done 不能绕过有效终态：watchdog / plan failed / plan unfinished / inbox_kind 均隐藏完成动作。
state.permissionMode = 'plan';
const falseDoneCases = [
  ['watchdog', {stage_metrics: {silence_watchdog: {state: 'auto_ended'}}}, {}],
  ['plan_failed', planMessage('done', ['completed', 'failed']), {}],
  ['plan_unfinished', planMessage('done', ['completed', 'pending']), {}],
  ['inbox_interrupted', {}, {inbox_kind: 'interrupted'}],
];
for (const [label, extra, threadExtra] of falseDoneCases) {
  state.activeThread = {id: 't1', ...threadExtra};
  const {html} = renderMessage('done', '', {content: '方案与执行说明', ...extra});
  assert.ok(!html.includes('批准方案并执行'), label + ' 假完成不得渲染批准执行');
  assert.ok(!html.includes('沉淀经验'), label + ' 假完成不得渲染沉淀经验');
  assert.ok(!html.includes('data-learn'), label + ' 假完成不得渲染经验动作标记');
  assert.ok(!html.includes('msg-done-time'), label + ' 假完成不得渲染完成时间');
}
state.activeThread = {id: 't1'};
const {html: trueDoneHtml} = renderMessage('done', '', {content: '方案与执行说明', tool_events: [{name: 'TodoWrite', detail: {todos: [{status: 'completed'}, {status: 'skipped'}]}}]});
assert.match(trueDoneHtml, /批准方案并执行/, '真完成必须保留批准执行');
assert.match(trueDoneHtml, /沉淀经验/, '真完成必须保留沉淀经验');

console.log(`error_not_done_ui: OK（已在内存中执行 ${files.length} 个源码模块）`);
