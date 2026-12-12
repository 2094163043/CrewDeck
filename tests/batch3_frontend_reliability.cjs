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

  // 更新协调器：忙碌时只提示；空闲点击先 flush，再通知 waiting SW 激活。
  const updater = between(text, '  function installSafeWebUpdater(initialRegistration)', '  // —— 跨会话零耗接力');
  const elements = [];
  class El {
    constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this.isConnected = false; this.listeners = {}; }
    setAttribute() {} append(...nodes) { this.children.push(...nodes); } appendChild(node) { this.children.push(node); node.isConnected = true; } addEventListener(t, fn) { this.listeners[t] = fn; }
    remove() { this.isConnected = false; }
  }
  let flushed = 0, posted = 0, reloaded = 0;
  const worker = {state: 'installing', listeners: {}, postMessage(msg) { assert.equal(msg.type, 'SKIP_WAITING'); posted++; }, addEventListener(t, fn) { this.listeners[t] = fn; }};
  const reg = {installing: null, waiting: null, listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; }};
  const swListeners = {}, timeouts = [];
  const w = {
    location: {reload() { reloaded++; }},
    addEventListener() {}, setTimeout(fn, delay) { timeouts.push({fn, delay}); return timeouts.length; }, setInterval() { return 1; }
  };
  const d = {
    hidden: false, activeElement: null, body: new El('body'),
    querySelectorAll() { return []; }, createElement(tag) { const el = new El(tag); elements.push(el); return el; }
  };
  const u = context({
    window: w, document: d, navigator: {serviceWorker: {controller: {}, addEventListener(t, fn) { swListeners[t] = fn; }, getRegistration: async () => reg}},
    state: {messages: [], activeThread: {running: true}},
    flushReloadDraft() { flushed++; }, hasUnsentAttachments() { return false; }, disposed: false,
    setInterval() { return 1; }, setTimeout(fn, delay) { timeouts.push({fn, delay}); return timeouts.length; }
  });
  vm.runInContext(updater + '\nthis.install = installSafeWebUpdater;', u);
  u.install(reg);
  assert.equal(elements.some(el => el.children.some(n => n.textContent === '无损刷新')), false);
  reg.installing = worker;
  assert.equal(typeof reg.listeners.updatefound, 'function', '无候选版本时也必须监听 updatefound');
  reg.listeners.updatefound();
  assert.equal(elements.some(el => el.children.some(n => n.textContent === '无损刷新')), false, 'installing 不应提示');
  worker.state = 'installed'; reg.waiting = worker; worker.listeners.statechange();
  const bar = elements.find(el => el.children.some(n => n.textContent === '无损刷新'));
  assert.ok(bar, '进入 waiting 后应立即显示非阻塞提示条');
  const apply = bar.children.find(el => el.textContent === '无损刷新');
  apply.listeners.click();
  assert.equal(posted, 0); assert.equal(flushed, 0);
  u.state.activeThread.running = false;
  apply.listeners.click();
  assert.equal(flushed, 1); assert.equal(posted, 1);
  assert.equal(timeouts.some(t => t.delay === 90000), false, '受控页面不得设置自动激活兜底');
  assert.match(updater, /发现新版本，点击无损刷新/);
  assert.match(updater, /window\.__tailaiComposerComposing/);
  assert.match(text, /hasUnsentAttachments\(\) && !window\.confirm/);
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
  // 模拟前端已观察到 waiting 并显示提示，随后用户确认发送消息。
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
