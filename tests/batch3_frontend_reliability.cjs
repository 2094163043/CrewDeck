'use strict';
// 批次 3 前端可靠性契约测试：纯 Node + vm，不启动服务、不构建产物。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const source = file => fs.readFileSync(path.join(root, file), 'utf8');
function between(text, start, end) {
  const a = text.indexOf(start);
  assert.ok(a >= 0, 'missing start marker: ' + start);
  const b = text.indexOf(end, a + start.length);
  assert.ok(b > a, 'missing end marker: ' + end);
  return text.slice(a, b);
}
function context(extra = {}) {
  return vm.createContext({ console, URL, URLSearchParams, AbortController, Date, Math, JSON, Number, String, Boolean, Array, Object, Promise, setTimeout, clearTimeout, setInterval, clearInterval, ...extra });
}

async function multiChatRecovery() {
  const text = source('static/src/86_multi_chat_board.js');
  const helpers = between(text, '  function isUncertainDelivery(err)', '  const uncertainDeliveries');
  const c = context({ board: { drafts: new Map() }, autosizeInput() {} });
  vm.runInContext(helpers + '\nthis.helpers = { isUncertainDelivery, restoreFailedDraft };', c);
  assert.equal(c.helpers.isUncertainDelivery({status: 502}), true);
  assert.equal(c.helpers.isUncertainDelivery(new Error('network timeout')), true);
  assert.equal(c.helpers.isUncertainDelivery({status: 400}), false);
  const input = {value: ''};
  assert.equal(c.helpers.restoreFailedDraft({id: 'abc'}, input, '  完整原文\n第二行  '), true);
  assert.equal(input.value, '  完整原文\n第二行  ');
  assert.equal(c.board.drafts.get('abc'), input.value);
  input.value = '用户新输入';
  assert.equal(c.helpers.restoreFailedDraft({id: 'abc'}, input, '旧原文'), false);
  assert.equal(input.value, '用户新输入');
  assert.match(text, /请求可能已送达，请先核对再重试/);
  assert.match(text, /uncertainDeliveries\.set\(id, text\)/);
  assert.match(text, /restoreFailedDraft\(panel, input, rawText\)/);
  assert.match(text, /panel\.messages = panel\.messages\.filter\(msg => msg !== optimistic\)/);

  // 完整 sendMessage 流程：请求期间用户写了新内容，4xx 失败仍须独立保留旧原文。
  const inputNew = {value: ''};
  const panel = {id: 'flow', card: {querySelector: () => inputNew}, messages: [], failedDrafts: [], sending: false, error: ''};
  let rejectSend, sendCalls = 0;
  const flow = context({
    board: {panels: new Map([['flow', panel]]), drafts: new Map()},
    input: null, buildSendPayload: (id, text) => ({text}), autosizeInput() {},
    syncHead() {}, hostToast() {}, renderMessages() {}, isThreadRunning: () => false,
    threadOf: () => ({}),
    apiFetch: () => { sendCalls++; return new Promise((resolve, reject) => { rejectSend = reject; }); }
  });
  const sendCode = between(text, '  function isUncertainDelivery(err)', '  async function stopThread(id)');
  vm.runInContext(sendCode + '\nthis.sendMessage = sendMessage;', flow);
  inputNew.value = '  请求前完整原文  ';
  const sending = flow.sendMessage('flow');
  assert.equal(inputNew.value, '');
  inputNew.value = '请求期间的新内容';
  rejectSend({status: 400, message: 'bad request'});
  await sending;
  assert.equal(inputNew.value, '请求期间的新内容', '不得覆盖用户新输入');
  assert.equal(panel.failedDrafts.length, 1);
  assert.equal(panel.failedDrafts[0].text, '  请求前完整原文  ');
  assert.equal(panel.failedDrafts[0].uncertain, false);
  assert.equal(panel.messages.length, 0, '明确失败占位应移除');
  assert.match(panel.error, /发送失败/);

  // 5xx 不确定送达：保留失败态与原文，首次重发只提示，第二次明确确认才发第二次请求。
  panel.messages = []; panel.failedDrafts = []; panel.error = '';
  inputNew.value = '可能已送达原文';
  const uncertainSend = flow.sendMessage('flow');
  rejectSend({status: 502, message: 'bad gateway'});
  await uncertainSend;
  assert.equal(panel.failedDrafts[0].uncertain, true);
  assert.match(panel.error, /请求可能已送达，请先核对再重试/);
  assert.equal(panel.messages[0].failed, true);
  await flow.sendMessage('flow');
  assert.equal(sendCalls, 2, '不确定送达的首次重发只能提示');
  void flow.sendMessage('flow');
  assert.equal(sendCalls, 3, '明确确认后才允许重发');
}

async function undoDetachedNode() {
  const text = source('static/src/84_ux_palette_undo.js');
  const code = between(text, '  async function commitOptimisticThreadAction(item)', '  // 行动画独立于');
  const calls = [];
  const c = context({
    toggleThreadArchive: id => calls.push(['archive', id]),
    apiFetch: async (url, opts) => { calls.push(['delete', url, opts.method]); },
    state: {threads: [{id: 'a'}, {id: 'b', parent_thread_id: 'a'}], activeThreadId: 'b', uiPrefs: {sidebar_manual_order: ['a'], archived_threads: ['a']}},
    isThreadArchived: () => true, saveUiPrefs: p => { calls.push(['prefs', p]); Object.assign(c.state.uiPrefs, p); },
    closeSheet() {}, closeBranch() {}, renderThreads() {}, evictDetailCache() {}
  });
  vm.runInContext(code + '\nthis.commit = commitOptimisticThreadAction;', c);
  // 不提供任何旧按钮：业务动作仍必须按 threadId 完成。
  assert.equal(await c.commit({action: 'archive', threadId: 'a'}), true);
  assert.deepEqual(calls[0], ['archive', 'a']);
  assert.equal(await c.commit({action: 'delete', threadId: 'a'}), true);
  assert.deepEqual(calls[1], ['delete', '/api/threads/a', 'DELETE']);
  assert.equal(c.state.threads.length, 1);
  assert.equal(c.state.threads[0].parent_thread_id, null);
  assert.ok(!c.state.uiPrefs.sidebar_manual_order.includes('a'));
  const listener = between(text, '  function installOptimisticSidebar()', '  installOptimisticSidebar();');
  assert.match(listener, /const item = \{ action: isArchive \? 'archive' : 'delete', threadId: tid/);
  assert.match(listener, /const ok = await commitOptimisticThreadAction\(item\)/);
  assert.doesNotMatch(listener, /showUndoToast\([^\n]*replayClick/);
}

async function reloadDraftAndUpdater() {
  const text = source('static/src/90_events_init.js');
  const code = between(text, '  function reloadDraftScope()', '  // 统一刷新入口：')
    + between(text, '  async function restoreReloadDraft()', '  // 安全 Web 更新协调器：');
  const store = new Map();
  store.set('tailai_reload_draft_v1', JSON.stringify({scope: 'cloud', id: 'a', text: 'A 的原文', ts: Date.now()}));
  const state = {activeThreadId: 'b', activePcSessionId: null};
  const input = {value: '', dispatchEvent() {}};
  const c = context({
    state, sessionStorage: {getItem: k => store.get(k), setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k)},
    $: id => id === 'promptInput' ? input : null,
    selectThread: async id => { state.activeThreadId = id; },
    selectPcSession: async id => { state.activeThreadId = null; state.activePcSessionId = id; },
    Event: class { constructor(type) { this.type = type; } }
  });
  vm.runInContext(code + '\nthis.api = {reloadDraftScope, flushReloadDraft, restoreReloadDraft};', c);
  await c.api.restoreReloadDraft();
  assert.equal(state.activeThreadId, 'a', '必须先切回草稿所属会话');
  assert.equal(input.value, 'A 的原文');
  input.value = '本机草稿'; state.activePcSessionId = 'pc1';
  assert.deepEqual(JSON.parse(JSON.stringify(c.api.reloadDraftScope())), {scope: 'pc', id: 'pc1'});
  assert.equal(c.api.flushReloadDraft().scope, 'pc');
  // 无对应会话时不能把草稿写进当前会话。
  store.set('tailai_reload_draft_v1', JSON.stringify({scope: 'cloud', id: 'missing', text: '不应恢复', ts: Date.now()}));
  input.value = ''; state.activeThreadId = 'b'; state.activePcSessionId = null;
  c.selectThread = async id => { if (id !== 'missing') throw new Error('not found'); };
  await c.api.restoreReloadDraft();
  assert.equal(input.value, '');
  assert.match(text, /new URLSearchParams\(location\.search\)\.get\('thread'\)/);
  assert.match(text, /\^#thread=\(\[0-9a-f\]\{12\}\)/i);

  // 历史检索开启 + ?thread 冷启动：引导完成后必须打开，重复调用按当前会话去重。
  const deepCode = between(text, '    const openThreadHash = () => {', "    window.addEventListener('hashchange'");
  const deepState = {threadHistoryEnabled: true, activeThreadId: null, activePcSessionId: null};
  const opened = [];
  const dc = context({
    state: deepState, location: {hash: '', search: '?thread=abcdef123456'}, URLSearchParams,
    document: {documentElement: {getAttribute: () => null}},
    jumpHistory: async id => { opened.push(id); deepState.activeThreadId = id; },
    openInboxThread() { throw new Error('history enabled must use jumpHistory'); },
    showToast() {}, window: {TailMotion: {syncSliders() {}}}
  });
  vm.runInContext(deepCode + '\nthis.openThreadHash = openThreadHash;', dc);
  dc.openThreadHash(); dc.openThreadHash();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(opened, ['abcdef123456']);
  assert.match(text, /await loadBootstrap\(\);[\s\S]*?openThreadHash\(\);/);
  assert.doesNotMatch(text, /if \(!state\.threadHistoryEnabled\) openThreadHash\(\);/);

  // 更新协调器：首次安装不误弹、只拦真正组合输入/新会话提交，并与其他页签状态收口。
  const updater = between(text, '  function installSafeWebUpdater(initialRegistration)', '  // —— 跨会话零耗接力');
  class El {
    constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this.isConnected = false; this.listeners = {}; }
    setAttribute(name, value) { this[name] = value; } append(...nodes) { this.children.push(...nodes); } appendChild(node) { this.children.push(node); node.isConnected = true; } addEventListener(t, fn) { this.listeners[t] = fn; }
    remove() { this.isConnected = false; }
  }
  function makeWorker(state = 'installing') {
    return {state, posted: [], listeners: {}, postMessage(msg) { this.posted.push(msg); }, addEventListener(t, fn) { this.listeners[t] = fn; }};
  }
  function makeRegistration() {
    return {installing: null, waiting: null, updates: 0, listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; }, update() { this.updates++; return Promise.resolve(); }};
  }
  function updaterHarness({controller = {}, registration = makeRegistration(), hidden = false} = {}) {
    const elements = [], swHandlers = {}, intervals = [], timeouts = [];
    const swListeners = {};
    let flushed = 0, reloaded = 0, getCalls = 0;
    const worker = makeWorker();
    const w = {location: {reload() { reloaded++; }}, addEventListener() {}};
    const d = new El('document');
    d.hidden = hidden; d.body = new El('body'); d.listeners = {};
    d.createElement = tag => { const el = new El(tag); elements.push(el); return el; };
    const u = context({
      window: w, document: d, navigator: {serviceWorker: {controller, addEventListener(t, fn) {
        if (!swListeners[t]) swListeners[t] = () => (swHandlers[t] || []).forEach(handler => handler());
        (swHandlers[t] ||= []).push(fn);
      }, getRegistration: async () => { getCalls++; return registration; }}},
      state: {messages: [], activeThread: {running: true}, activePcSession: {running: true}},
      flushReloadDraft() { flushed++; }, hasUnsentAttachments() { return false; },
      setInterval(fn, delay) { intervals.push({fn, delay}); return intervals.length; },
      setTimeout(fn, delay) { timeouts.push({fn, delay}); return timeouts.length; }
    });
    vm.runInContext(updater + '\nthis.install = installSafeWebUpdater;', u);
    return {u, w, d, worker, reg: registration, swListeners, elements, intervals, timeouts, get flushed() { return flushed; }, get reloaded() { return reloaded; }, get getCalls() { return getCalls; }};
  }
  const visibleBar = h => h.elements.filter(el => el.isConnected && el.id === 'tailaiSwUpdateBar').at(-1);
  const click = (h, label) => visibleBar(h).children.find(el => el.textContent === label).listeners.click();

  // 首次安装没有旧 controller：即使 installing -> installed 也不弹，更无 90 秒兜底。
  const first = updaterHarness({controller: null});
  first.u.install(first.reg); first.reg.installing = first.worker; first.reg.listeners.updatefound();
  first.worker.state = 'installed'; first.worker.listeners.statechange();
  assert.equal(visibleBar(first), undefined, '首次无主控安装不得误弹');
  assert.equal(first.timeouts.some(t => t.delay === 90000), false);

  // 有旧 controller，安装完成后才弹；输入框仅聚焦、云端 running/流式输出均不拦主动刷新。
  const h = updaterHarness();
  h.d.activeElement = {tagName: 'TEXTAREA'};
  h.u.install(h.reg); h.reg.installing = h.worker; h.reg.listeners.updatefound();
  assert.equal(visibleBar(h), undefined, 'installing 不应提示');
  h.worker.state = 'installed'; h.reg.waiting = h.worker; h.worker.listeners.statechange();
  const bar = visibleBar(h);
  assert.ok(bar?.id, '有旧 controller 的 waiting 应立即提示');
  assert.equal(bar.children[1].style.cssText.includes('var(--'), true, '按钮须使用主题变量');
  assert.equal(bar.children[2].style.cssText.includes('var(--'), true);
  click(h, '无损刷新');
  assert.equal(h.flushed, 1); assert.equal(h.worker.posted.length, 1);
  assert.equal(h.worker.posted[0].type, 'SKIP_WAITING');
  assert.equal(visibleBar(h).children[0].textContent, '刷新中…');
  assert.equal(visibleBar(h).children[1].disabled, true, '刷新中须防连点');
  click(h, '无损刷新');
  assert.equal(h.worker.posted.length, 1, '重复点击不得重复发送');
  h.swListeners.controllerchange();
  assert.equal(h.reloaded, 1); assert.equal(visibleBar(h), undefined, 'controllerchange 须自动收起');

  for (const reason of ['ime', 'pending']) {
    const blocked = updaterHarness();
    blocked.u.install(blocked.reg); blocked.reg.waiting = blocked.worker; blocked.worker.state = 'installed';
    blocked.w.__tailaiWatchSafeWebUpdater(blocked.reg);
    if (reason === 'ime') blocked.w.__tailaiComposerComposing = true;
    else blocked.u.state.pendingNewThreads = new Set(['temp']);
    click(blocked, '无损刷新');
    assert.equal(blocked.worker.posted.length, 0, reason + ' 必须拦截');
    assert.equal(blocked.flushed, 0);
    assert.equal(visibleBar(blocked).children[0].textContent, '正在输入法组合或提交新会话，请稍候再刷新');
  }

  for (const nextState of ['activating', 'activated', 'redundant']) {
    const ended = updaterHarness();
    ended.u.install(ended.reg); ended.reg.waiting = ended.worker; ended.worker.state = 'installed';
    ended.w.__tailaiWatchSafeWebUpdater(ended.reg);
    assert.ok(visibleBar(ended));
    ended.worker.state = nextState; ended.worker.listeners.statechange();
    assert.equal(visibleBar(ended), undefined, nextState + ' 后须自动移除提示条');
  }

  // 稍后屏蔽同一 worker，并在免打扰冷却窗口内抑制高频连续新构建轰炸；冷却期满后对新实例补弹一次。
  let fakeNow = 100000;
  const later = updaterHarness();
  later.w.__tailaiSwNow = () => fakeNow;
  later.w.__tailaiSwSnoozeMs = 900000;
  later.u.install(later.reg); later.reg.waiting = later.worker; later.worker.state = 'installed';
  later.w.__tailaiWatchSafeWebUpdater(later.reg);
  click(later, '稍后');
  assert.equal(visibleBar(later), undefined);
  later.d.listeners.visibilitychange(); later.intervals[0].fn();
  assert.equal(visibleBar(later), undefined, '同版 waiting 不得重复提示');
  const newer = makeWorker('installed'); later.reg.waiting = newer;
  later.w.__tailaiWatchSafeWebUpdater(later.reg);
  assert.equal(visibleBar(later), undefined, '稍后冷却窗口内的新构建不得立刻重复打断用户');
  const wakeTimer = later.timeouts.at(-1);
  assert.ok(wakeTimer && wakeTimer.delay === 900000, '冷却期须安排到期唤醒检查');
  fakeNow += 900000;
  wakeTimer.fn();
  assert.ok(visibleBar(later), '冷却期满后不同 waiting 实例须补弹提示');
  await new Promise(resolve => setImmediate(resolve));

  // 同版静默接管：原生 F5 / 下拉刷新后页面资源哈希已追平 waiting 版本时，静默 SKIP_WAITING 且不弹条。
  const sameVer = updaterHarness();
  sameVer.w.__tailaiPageShellKey = 'tailai-shell-aabbccdde0';
  sameVer.worker.shellKey = 'tailai-shell-aabbccdde0';
  sameVer.worker.state = 'installed';
  sameVer.reg.waiting = sameVer.worker;
  sameVer.u.install(sameVer.reg);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(visibleBar(sameVer), undefined, '页面已是同版最新资源时不得重复弹无损刷新');
  assert.equal(sameVer.worker.posted.length, 1);
  assert.equal(sameVer.worker.posted[0].type, 'SKIP_WAITING', '同版 waiting 应静默发送 SKIP_WAITING 接管');

  // 异版 waiting：页面仍为旧版资源时正常弹出提示。
  const diffVer = updaterHarness();
  diffVer.w.__tailaiPageShellKey = 'tailai-shell-1111111111';
  diffVer.worker.shellKey = 'tailai-shell-2222222222';
  diffVer.worker.state = 'installed';
  diffVer.reg.waiting = diffVer.worker;
  diffVer.u.install(diffVer.reg);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(visibleBar(diffVer), '页面资源落后于 waiting 版本且未在冷却期时须提示');

  // 无 waiting 时轮询收起旧条并检查更新（默认轮询间隔降频至 300s）；隐藏页不执行轮询。
  assert.equal(later.intervals[0].delay, 300000, '默认更新轮询间隔应为 5 分钟');
  later.reg.waiting = null; later.intervals[0].fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(visibleBar(later), undefined); assert.equal(later.reg.updates, 1);
  later.d.hidden = true; later.intervals[0].fn();
  assert.equal(later.reg.updates, 1, '后台页不得轮询');

  // 重复调用 ready 保护不得丢弃新的 registration；全局 controllerchange 只绑定一次。
  const repeated = updaterHarness();
  repeated.u.install(repeated.reg);
  const originalControllerListener = repeated.swListeners.controllerchange;
  const another = makeRegistration(); another.waiting = makeWorker('installed');
  repeated.u.install(another);
  assert.equal(typeof another.listeners.updatefound, 'function', '重复调用仍须 watch 新 registration');
  assert.ok(visibleBar(repeated));
  assert.equal(repeated.swListeners.controllerchange, originalControllerListener, '全局监听不得重复绑定');
  assert.equal(repeated.intervals.length, 1);

  // 顶栏统一刷新：已有 waiting 时先发 SKIP_WAITING，等 controllerchange 后进入重载钩子。
  const reloadCode = between(text, '  function reloadWorkbenchApp()', '  window.reloadWorkbenchApp = reloadWorkbenchApp;');
  const waitingWorker = makeWorker('installed'); waitingWorker.postMessage = msg => { assert.equal(msg.type, 'SKIP_WAITING'); swChanges.controllerchange(); };
  const reloadReg = {waiting: waitingWorker, updates: 0, update() { this.updates++; }};
  const swChanges = {}; let hooked = 0, updateChecks = 0;
  const refreshButton = {classList: {add() {}, remove() {}}, setAttribute() {}, removeAttribute() {}, disabled: false};
  const rc = context({
    window: {__tailaiReloadHook() { hooked++; }, location: {reload() { throw new Error('must use hook'); }}},
    document: {querySelector() { return null; }}, $: id => id === 'topRefreshBtn' ? refreshButton : null,
    navigator: {serviceWorker: {getRegistration: async () => { updateChecks++; return reloadReg; }, addEventListener(t, fn) { swChanges[t] = fn; }, removeEventListener() {}}},
    hasUnsentAttachments() { return false; }, flushReloadDraft() {},
    rememberOperationButton() {}, setOperationResult() {},
    setTimeout(fn) { return setTimeout(fn, 10); }, clearTimeout
  });
  vm.runInContext(reloadCode + '\nthis.reloadWorkbenchApp = reloadWorkbenchApp;', rc);
  rc.reloadWorkbenchApp();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(updateChecks, 1); assert.equal(hooked, 1, 'waiting 激活后应继续重载');
  assert.equal(refreshButton.disabled, false, '钩子路径须恢复按钮');
  assert.match(reloadCode, /Promise\.race\(\[checkServiceWorkerUpdate\(\), new Promise\(resolve => setTimeout\(resolve, 1500\)\)\]\)/);
  // 重载前不得再展示「已刷新 ✓」或空等 700ms，改为写入一次性标记后立即重载。
  assert.doesNotMatch(reloadCode, /700/, '重载入口不得保留 700ms 重载前空等');
  assert.doesNotMatch(reloadCode, /setOperationResult\([^)]*已刷新/, '重载前不得提前渲染已刷新提示');
  assert.match(reloadCode, /tailai_reload_done_v1/, '真实重载分支须写入一次性完成标记');

  // 真实浏览器重载分支：保持按钮加载态，写入时间戳与触发源后立即调用 location.reload。
  const realStore = new Map();
  const realClasses = new Set();
  const realButtons = {
    topRefreshBtn: {classList: {add: c => realClasses.add(c), remove: c => realClasses.delete(c)}, setAttribute() {}, removeAttribute() {}, disabled: false},
    sideRefreshBtn: {classList: {add: c => realClasses.add(c), remove: c => realClasses.delete(c)}, setAttribute() {}, removeAttribute() {}, disabled: false},
  };
  let realReloads = 0, reloadSnapshot = null;
  const realCtx = context({
    window: {
      location: {reload() {
        realReloads++;
        reloadSnapshot = {
          marker: realStore.get('tailai_reload_done_v1'),
          spinning: realClasses.has('is-spinning'),
          disabledSide: realButtons.sideRefreshBtn.disabled,
        };
      }},
    },
    document: {querySelector() { return null; }},
    $: id => realButtons[id] || null,
    navigator: {serviceWorker: {getRegistration: async () => null}},
    sessionStorage: {getItem: k => realStore.has(k) ? realStore.get(k) : null, setItem: (k, v) => realStore.set(k, v), removeItem: k => realStore.delete(k)},
    hasUnsentAttachments() { return false; }, flushReloadDraft() {},
    rememberOperationButton() {}, setOperationResult() {},
  });
  vm.runInContext(reloadCode + '\nthis.reloadWorkbenchApp = reloadWorkbenchApp;', realCtx);
  realCtx.reloadWorkbenchApp('side');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(realReloads, 1, '真实路径须立即触发一次页面重载');
  assert.equal(reloadSnapshot.spinning, true, '重载前须保持旋转加载态');
  assert.equal(reloadSnapshot.disabledSide, true, '重载前须保持刷新按钮禁用加载态');
  const doneMarker = JSON.parse(reloadSnapshot.marker);
  assert.equal(doneMarker.source, 'side', '完成标记须记录触发源');
  assert.ok(Number.isFinite(doneMarker.ts) && Math.abs(Date.now() - doneMarker.ts) < 5000, '完成标记须记录合法时间戳');

  // 重载后消费标记契约：仅有效且 30 秒内的标记触发反馈，并立即清除。
  const consumeCode = between(text, '  function consumeReloadDoneFeedback()', '  let pendingStartupCompletion = null;');
  const makeFeedbackHarness = ({ rawMarker, topVisible = false, sideVisible = true, sideLeft = 100 } = {}) => {
    const store = new Map();
    if (rawMarker !== undefined) store.set('tailai_reload_done_v1', rawMarker);
    const buttons = {
      topRefreshBtn: {
        hidden: false, visible: topVisible, rect: {left: 10, top: 10, right: 44, bottom: 44, width: 34, height: 34},
        getAttribute: () => null, getBoundingClientRect() { return this.visible ? this.rect : {left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0}; },
      },
      sideRefreshBtn: {
        hidden: false, visible: sideVisible, rect: {left: sideLeft, top: 10, right: sideLeft + 34, bottom: 44, width: 34, height: 34},
        getAttribute: () => null, getBoundingClientRect() { return this.visible ? this.rect : {left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0}; },
      },
    };
    const results = [], toasts = [];
    const c = context({
      sessionStorage: {getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k)},
      $: id => buttons[id] || null,
      window: {
        innerWidth: 1440, innerHeight: 900,
        getComputedStyle: el => ({display: el.visible ? 'inline-flex' : 'none', visibility: 'visible'}),
      },
      setOperationResult: (btn, text, ok, restoreMs) => results.push({id: Object.keys(buttons).find(key => buttons[key] === btn), text, ok, restoreMs}),
      showToast: (text, durationMs) => toasts.push({text, durationMs}),
    });
    vm.runInContext(consumeCode + '\nthis.consumeReloadDoneFeedback = consumeReloadDoneFeedback;', c);
    c.consumeReloadDoneFeedback();
    return {results, toasts, store};
  };
  const validSide = makeFeedbackHarness({rawMarker: JSON.stringify({ts: Date.now(), source: 'side'})});
  assert.deepEqual(validSide.results.map(r => [r.id, r.text, r.ok, r.restoreMs]), [['sideRefreshBtn', '已刷新 ✓', true, 1400]], '有效标记须对可见按钮展示完成态');
  assert.deepEqual(validSide.toasts, [], '触发源按钮可见时不重复弹轻提示');
  assert.equal(validSide.store.has('tailai_reload_done_v1'), false, '有效标记消费后须立即清除');
  const hiddenSource = makeFeedbackHarness({rawMarker: JSON.stringify({ts: Date.now(), source: 'side'}), topVisible: true, sideVisible: false});
  assert.deepEqual(hiddenSource.results.map(r => r.id), ['topRefreshBtn'], '仅对当前视口可见按钮展示完成态');
  assert.deepEqual(hiddenSource.toasts, [{text: '已刷新 ✓', durationMs: 1500}], '触发源按钮不可见时须补轻提示');
  assert.equal(hiddenSource.store.has('tailai_reload_done_v1'), false, '触发轻提示后标记同样须清除');
  const expired = makeFeedbackHarness({rawMarker: JSON.stringify({ts: Date.now() - 31000, source: 'top'})});
  assert.deepEqual(expired.results, [], '过期标记不得触发按钮反馈');
  assert.deepEqual(expired.toasts, [], '过期标记不得触发轻提示');
  assert.equal(expired.store.has('tailai_reload_done_v1'), false, '过期标记也须清除');
  const noMarker = makeFeedbackHarness({});
  assert.deepEqual(noMarker.results, [], '无标记时不得误触发按钮反馈');
  assert.deepEqual(noMarker.toasts, [], '无标记时不得误触发轻提示');
  assert.match(updater, /发现新版本，点击无损刷新/);
  assert.match(updater, /稍后/);
  assert.match(updater, /window\.__tailaiComposerComposing/);
  assert.match(text, /hasUnsentAttachments\(\) && !window\.confirm/);
  assert.match(text, /function installSafeWebUpdater\(initialRegistration\)/);
}

async function serviceWorkerContracts() {
  const text = source('static/sw.js');
  const handlers = {};
  const shellKey = /const SHELL = '([^']+)'/.exec(text)[1];
  const staticKey = /const STATIC = '([^']+)'/.exec(text)[1];
  let skipped = 0, opened = 0, put = 0;
  const entries = new Map();
  const cache = {
    put: async (key, response) => { put++; entries.set(key, response); },
    match: async key => entries.get(key)
  };
  const c = context({
    self: {location: {origin: 'https://test.invalid'}, addEventListener: (t, fn) => { handlers[t] = fn; }, skipWaiting: async () => { skipped++; }, clients: {claim: async () => {}}},
    caches: {open: async () => { opened++; return cache; }, keys: async () => [shellKey, staticKey, 'tailai-shell-deadbeef', 'other-cache'], delete: async () => true},
    fetch: async () => ({ok: true, status: 200, clone() { return {shell: true}; }}),
    URL
  });
  vm.runInContext(text, c);
  let installPromise, lifecycle = 'installing';
  handlers.install({waitUntil(p) { installPromise = p.then(() => { lifecycle = 'waiting'; }); }});
  await installPromise;
  assert.equal(opened, 1); assert.equal(put, 1);
  assert.equal(lifecycle, 'waiting', '预缓存完成后 install 必须结束并进入 waiting');
  assert.equal(skipped, 0, 'waiting 提示必须先于任何自动激活出现');
  // 模拟前端查询 SW 壳版本元数据后，确认发送 SKIP_WAITING。
  let metaReply = null;
  handlers.message({data: {type: 'GET_SW_META'}, ports: [{postMessage(payload) { metaReply = payload; }}]});
  assert.equal(metaReply?.shell, shellKey);
  assert.equal(metaReply?.static, staticKey);
  assert.equal(lifecycle === 'waiting' && skipped === 0, true);
  handlers.message({data: {type: 'SKIP_WAITING'}});
  await Promise.resolve();
  assert.equal(skipped, 1);

  // 安装失败：不能 skipWaiting、不能打开/清空缓存。
  opened = put = skipped = 0;
  c.fetch = async () => ({ok: false, status: 503});
  handlers.install({waitUntil(p) { installPromise = p; }});
  await assert.rejects(installPromise, /shell precache HTTP 503/);
  assert.equal(skipped, 0); assert.equal(opened, 0); assert.equal(put, 0);

  // activate 只清理明确版本化旧缓存。
  const deleted = [];
  c.caches.delete = async key => { deleted.push(key); return true; };
  let activatePromise;
  handlers.activate({waitUntil(p) { activatePromise = p; }});
  await activatePromise;
  assert.deepEqual(deleted, ['tailai-shell-deadbeef']);

  // 导航 5xx 必须回退缓存外壳，且不能缓存错误页。
  const cached = {cached: true};
  c.caches.open = async () => ({match: async () => cached, put: async () => { throw new Error('must not cache 5xx'); }});
  c.fetch = async () => ({ok: false, status: 502});
  let navigation;
  handlers.fetch({request: {url: 'https://test.invalid/', method: 'GET', mode: 'navigate', headers: {get: () => ''}}, respondWith(p) { navigation = p; }});
  assert.equal(await navigation, cached);
}

async function monitorContracts() {
  const text = source('static/monitor.js');
  assert.doesNotMatch(text, /\/\?thread=/);
  assert.match(text, /href="\/#thread='/);
  assert.match(text, /ws\.send\(JSON\.stringify\(\{type: 'ping'/);
  assert.match(text, /Date\.now\(\) - lastMessageAt > 28000/);
  assert.match(text, /state\.snapshotAbort\?\.abort\(\)/);
  assert.match(text, /最后更新 /);

  const sync = between(text, '  async function fetchSnapshot()', '  function refresh()');
  const pending = [];
  const state = {hidden: false, snapshotSeq: 0, snapshotRequest: null, snapshotAbort: null, ws: null, snapshot: null};
  const c = context({
    state, document: {hidden: false}, READONLY_HEADER: {},
    AbortController: class { constructor() { this.signal = {aborted: false}; } abort() { this.signal.aborted = true; } },
    fetch: () => new Promise(resolve => pending.push(resolve)),
    markChannel() {}, renderAll() {}, orbit: {syncData() {}}
  });
  vm.runInContext(sync + '\nthis.fetchSnapshot = fetchSnapshot;', c);
  const first = c.fetchSnapshot();
  const inFlight = state.snapshotRequest;
  void c.fetchSnapshot();
  assert.equal(state.snapshotRequest, inFlight, '并发刷新必须复用同一在途请求');
  assert.equal(pending.length, 1);
  assert.equal(state.snapshotAbort.signal.aborted, false);
  // 隐藏取消旧请求并提升序号；旧慢响应即使随后完成也必须丢弃。
  state.hidden = true; state.snapshotSeq++; state.snapshotAbort.abort(); state.snapshotRequest = null;
  pending[0]({ok: true, json: async () => ({ok: true, value: 'old'})});
  assert.equal(await first, null);
  assert.equal(state.snapshot, null);
  state.hidden = false;
  const second = c.fetchSnapshot();
  pending[1]({ok: true, json: async () => ({ok: true, value: 'new'})});
  assert.equal((await second).value, 'new');
  assert.equal(state.snapshot.value, 'new');
  assert.equal(state.snapshotRequest, null);

  // 真实 connectWs 心跳与 28 秒无消息超时关闭。
  const wsCode = between(text, '  function connectWs()', '  let wsReconnectTimer');
  const pollCode = between(text, '  function enterPollMode()', '  function stopPolling()');
  const intervals = [];
  let now = 1000, socket, channel, reconnects = 0;
  class FakeWS {
    constructor() { socket = this; this.readyState = 1; this.sent = []; }
    send(v) { this.sent.push(JSON.parse(v)); }
    close() { this.readyState = 3; this.onclose(); }
  }
  const wc = context({
    state: {hidden: false, ws: null, wsRetry: 0, snapshot: {}}, WebSocket: FakeWS,
    document: {hidden: false}, fetchSnapshot() {},
    Date: class extends Date { static now() { return now; } },
    wsUrl: () => 'ws://test', stopPolling() {}, markChannel(ch) { channel = ch; },
    onWsPush() {}, scheduleWsReconnect() { reconnects++; },
    setInterval(fn) { intervals.push(fn); return intervals.length; }, clearInterval() {}, setTimeout() { return 1; }
  });
  // 必须保持与真实 monitor.js 相同的严格模式，未声明赋值会直接抛 ReferenceError。
  vm.runInContext("'use strict';\n" + wsCode + pollCode + '\nthis.connectWs = connectWs;', wc);
  wc.connectWs();
  assert.doesNotThrow(() => socket.onopen(), '严格模式 onopen 不应抛错');
  assert.equal(channel, 'live');
  assert.equal(intervals.length, 2, '心跳与 watchdog 必须启动');
  intervals[0](); // 心跳
  assert.deepEqual(socket.sent[0], {type: 'ping', ts: now});
  now += 10000; socket.onmessage({data: 'pong'});
  now += 28000; intervals[1](); // 距最后消息正好 28 秒，不误杀
  assert.equal(socket.readyState, 1);
  now += 1; intervals[1]();
  assert.equal(socket.readyState, 3);
  assert.equal(channel, 'poll', '半开连接必须立即降级');
  assert.equal(intervals.length, 3, '降级后必须恢复轮询定时器');
  assert.equal(wc.state.pollTimer, 3);
  assert.equal(reconnects, 1, '降级后必须安排重连');
}

async function viewports() {
  for (const file of ['static/index.html', 'static/monitor.html']) {
    const tag = source(file).match(/<meta name="viewport"[^>]*>/i)?.[0] || '';
    assert.doesNotMatch(tag, /user-scalable\s*=\s*no/i);
    assert.doesNotMatch(tag, /maximum-scale\s*=\s*1(?:\.0)?/i);
    assert.match(tag, /width=device-width/);
    assert.match(tag, /initial-scale=1\.0/);
    assert.match(tag, /viewport-fit=cover/);
  }
}

(async () => {
  const tests = [multiChatRecovery, undoDetachedNode, reloadDraftAndUpdater, serviceWorkerContracts, monitorContracts, viewports];
  for (const test of tests) {
    await test();
    console.log('ok - ' + test.name);
  }
  console.log('batch3 frontend reliability: ' + tests.length + ' contract groups passed');
})().catch(err => { console.error(err); process.exitCode = 1; });
