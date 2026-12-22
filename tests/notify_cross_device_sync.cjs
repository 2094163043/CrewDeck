'use strict';
// 跨设备通知同步专项测试：验证 Web Push 优先、已读/已确认拦截、已弹键持久化、通知栏撤回与 SW 自动关闭。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const root = path.resolve(__dirname, '..');
const SW = fs.readFileSync(path.join(root, 'static/sw.js'), 'utf8');

// 默认读取构建产物；USE_SRC_BUNDLE=1 时按文件名顺序拼接源码分片，便于未构建时独立验收。
function loadAppSource() {
  const srcDir = path.join(root, 'static/src');
  const sourceBundle = () => {
    const parts = fs.readdirSync(srcDir)
      .filter(name => name.endsWith('.js'))
      .sort()
      .map(name => fs.readFileSync(path.join(srcDir, name), 'utf8'));
    return "(() => {\n  'use strict';\n" + parts.join('') + '})();\n';
  };
  if (process.env.USE_SRC_BUNDLE === '1') return sourceBundle();
  const built = fs.readFileSync(path.join(root, 'static/app.js'), 'utf8');
  if (!built.includes('tailai_notified_inbox_v1')) return sourceBundle();
  return built;
}

const APP = loadAppSource();
// 用导出替代 init()：暴露被测函数并保留与真实入口一致的 SW 互斥消息监听。
const BOOT = `
  const __testSwMessage = event => { const msg = event.data;
    if (msg?.type === 'TAILAI_QUERY_VIEWING') {
      const viewing = typeof isViewingNotificationTarget === 'function' ? isViewingNotificationTarget(msg.scope, msg.id) : false;
      event.ports?.[0]?.postMessage?.({ viewing });
      return;
    }
    if (msg?.type === 'tailai_system_notified' && ['cloud', 'pc'].includes(msg.scope) && typeof msg.id === 'string' && msg.id) noteSystemNotified(msg.scope, msg.id); };
  if (typeof navigator !== 'undefined' && navigator.serviceWorker && typeof navigator.serviceWorker.addEventListener === 'function') navigator.serviceWorker.addEventListener('message', __testSwMessage);
  renderThreads = () => {};
  refreshOverview = () => {};
  syncPcStatusUI = () => {};
  syncControlsUI = () => {};
  Object.assign(globalThis, {
    state, notifyInbox, applyThreadEvent, markThreadRead, clearPcSessionUnread,
    closeSystemNotificationsForTarget, buildSystemNotifyTag, pushLocalSubscription,
    getLocalPushDeviceId, computePushEndpointHash, ensurePushStateHydrated,
    inboxItems, refreshInbox, noteSystemNotified, settingsContent, swMessage: __testSwMessage,
    isViewingNotificationTarget,
    __inboxState: () => ({ inboxRemote, inboxAcks, notifiedInbox })
  });
`;
const appScript = new vm.Script(APP.replace('  init();', BOOT));

// 等待若干轮微任务与 setImmediate，覆盖 getRegistration/getNotifications 异步链。
async function tick(rounds = 4) {
  for (let index = 0; index < rounds; index++) await new Promise(resolve => setImmediate(resolve));
}

const thread = (id, extra = {}) => ({
  id,
  title: '任务 ' + id,
  last_msg_id: 1,
  last_status: 'done',
  last_preview: '已完成',
  updated_at: 1,
  ...extra,
});

// 干净沙盒工厂：每个场景独立 state、通知记录、卡片栈、存储与服务端通知列表。
function createEnv({ permission = 'granted', storage = null, fetchImpl = undefined, registration = null, offline = false } = {}) {
  const notes = [];
  const swListeners = [];
  const store = storage || new Map();
  const stack = {
    children: [],
    appendChild(el) { el.parent = this; this.children.push(el); return el; },
  };
  const makeEl = () => ({
    className: '', innerHTML: '', parent: null,
    addEventListener() {},
    contains: () => false,
    remove() {
      const parent = this.parent;
      if (parent) {
        const index = parent.children.indexOf(this);
        if (index >= 0) parent.children.splice(index, 1);
      }
      this.parent = null;
    },
  });
  const document = {
    hidden: false,
    readyState: 'loading',
    visibilityState: 'visible',
    hasFocus: () => !document.hidden,
    documentElement: { dataset: { theme: 'light', chatWidth: 'full' }, getAttribute: () => null, setAttribute() {} },
    addEventListener() {},
    removeEventListener() {},
    getElementById: id => id === 'taskPopupStack' ? stack : null,
    createElement: makeEl,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const storageObj = {
    getItem: key => store.has(key) ? store.get(key) : null,
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: key => store.delete(key),
  };
  const reg = registration || {
    async getNotifications() { return []; },
    async showNotification() {},
  };
  const serviceWorker = {
    addEventListener(type, fn) { if (type === 'message') swListeners.push(fn); },
    ready: Promise.resolve(reg),
    register: () => ({ catch() {} }),
    getRegistration: async () => reg,
  };
  const navigator = { platform: 'Linux x86_64', userAgent: 'node-test', maxTouchPoints: 0, serviceWorker };
  const windowListeners = new Map();
  const window = {
    navigator,
    document,
    isSecureContext: false,
    focus() {},
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    matchMedia: () => ({ matches: false }),
  };
  class FakeNotification {
    static permission = permission;
    constructor(title, options) { notes.push({ title, options }); }
    close() {}
  }
  const timers = [];
  const sandbox = {
    window, document, navigator, localStorage: storageObj, sessionStorage: storageObj,
    location: { origin: 'https://hub', href: 'https://hub/' },
    Notification: FakeNotification, Date, URL, TextEncoder, crypto: crypto.webcrypto,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {},
    matchMedia: () => ({ matches: false }), isSecureContext: false,
    console: { log() {}, error() {}, warn() {} },
  };
  if (!offline) {
    sandbox.fetch = fetchImpl || (async () => ({ ok: true, json: async () => ({}) }));
  }
  const context = vm.createContext(sandbox);
  appScript.runInContext(context);
  return {
    state: context.state,
    notes,
    stack,
    document,
    storage: store,
    storageObj,
    timers,
    api: context,
    notify: (...args) => context.notifyInbox(...args),
    dispatch(msg, extra = {}) { for (const fn of swListeners) fn({ data: msg, ...extra }); },
    // 触发窗口事件（如 focus），覆盖页面重新获得焦点后的自动已读逻辑。
    dispatchWindow(type, event = {}) { for (const fn of windowListeners.get(type) || []) fn(event); },
  };
}

// 构造带积压通知与关闭记录的 Service Worker 注册对象。
function createRegistration(noteList, counter) {
  return {
    async getNotifications() {
      if (counter) counter.calls++;
      return noteList;
    },
    async showNotification() {},
  };
}

// 构造 Service Worker 运行环境，记录展示、通知关闭、fetch 与超时设置。
function createSwEnv({ clients = [], notes = [], fetchImpl = null, navigator = {} } = {}) {
  const handlers = {};
  const shown = [];
  const timeouts = [];
  const registration = {
    async showNotification(title, options) { shown.push({ title, options }); },
    async getNotifications() { return notes; },
  };
  const self = {
    location: { origin: 'https://hub', href: 'https://hub/sw.js' },
    navigator,
    registration,
    clients: {
      matchAll: async () => clients,
      openWindow: async url => { shown.push({ opened: url }); },
    },
    addEventListener: (type, fn) => { handlers[type] = fn; },
  };
  const sandbox = {
    self,
    URL,
    console,
    AbortController,
    MessageChannel: typeof MessageChannel === 'function' ? MessageChannel : undefined,
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
    clearTimeout() {},
  };
  if (fetchImpl) sandbox.fetch = fetchImpl;
  vm.runInNewContext(SW, sandbox);
  return { handlers, shown, timeouts };
}

// 构造可响应 TAILAI_QUERY_VIEWING 询问的同源窗口客户端。
function makeClient(url, { focused = false, visibilityState = 'visible', viewing = false, onMessage = null } = {}) {
  return {
    url,
    focused,
    visibilityState,
    postMessage(msg, transfer) {
      if (typeof onMessage === 'function') onMessage(msg);
      if (msg?.type === 'TAILAI_QUERY_VIEWING') {
        const port = Array.isArray(transfer) ? transfer[0] : null;
        port?.postMessage?.({ viewing });
      }
    },
  };
}

// 触发一次 push 事件并等待 waitUntil 链完成。
async function firePush(env, payload) {
  let waited;
  env.handlers.push({
    data: { json: async () => payload },
    waitUntil: promise => { waited = promise; },
  });
  await waited;
}

async function main() {
  // 1. 设备标识、端点哈希、订阅匹配与空闲预热。
  const env1 = createEnv();
  assert.equal(
    env1.api.buildSystemNotifyTag('cloud', 'c3', thread('c3', { last_msg_id: 7 }), 'done', 'fallback'),
    'tailai:cloud:c3:msg:7:done',
    '云端有消息编号时保持既有 tag 规则'
  );
  assert.equal(
    env1.api.buildSystemNotifyTag('cloud', 'c3', thread('c3', { last_msg_id: 7, last_status: 'done' }), 'needs_confirm', 'fallback'),
    'tailai:cloud:c3:msg:7:done',
    'needs_confirm 后缀应回落到后端 done 状态'
  );
  assert.equal(
    env1.api.buildSystemNotifyTag('cloud', 'c3', thread('c3', { last_msg_id: 7, last_status: 'error' }), 'needs_confirm', 'fallback'),
    'tailai:cloud:c3:msg:7:error',
    'needs_confirm 后缀应回落到后端 error 状态'
  );
  assert.ok(
    env1.api.buildSystemNotifyTag('pc', 'p1', thread('p1'), 'done', 'token-p1').startsWith('tailai:pc:p1:'),
    'PC 回退 tag 应使用 tailai:pc:<id>: 前缀'
  );
  assert.ok(
    env1.api.buildSystemNotifyTag('cloud', 'c1', thread('c1', { last_msg_id: null }), 'done', 'token-c1').startsWith('tailai:cloud:c1:'),
    '云端无消息编号回退 tag 应使用 tailai:cloud:<id>: 前缀'
  );

  const endpoint = 'https://push.test/device-a';
  const expectedHash = crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 16);
  assert.equal(await env1.api.computePushEndpointHash(endpoint), expectedHash, '端点哈希应为 SHA-256 前 16 位小写 hex');
  env1.state.localPushEndpointHash = expectedHash;
  env1.state.localPushEndpoint = '';
  assert.equal(
    env1.api.pushLocalSubscription({ subscriptions: [
      { id: 'other', endpoint_hash: 'ffffffffffffffff' },
      { id: 'by-hash', endpoint_hash: expectedHash },
    ] }).id,
    'by-hash',
    '应优先按端点哈希精确匹配本机订阅'
  );
  const deviceId = env1.api.getLocalPushDeviceId();
  assert.ok(deviceId && env1.storage.get('tailai_push_device_id') === deviceId, '设备标识应持久化到 localStorage');
  assert.equal(env1.api.getLocalPushDeviceId(), deviceId, '设备标识在多次读取间应保持稳定');
  env1.state.localPushEndpointHash = '';
  assert.equal(
    env1.api.pushLocalSubscription({ subscriptions: [
      { id: 'other-device', device_id: 'other' },
      { id: 'by-device', device_id: deviceId },
    ] }).id,
    'by-device',
    '应优先按设备标识精确匹配本机订阅'
  );

  // 空闲预热应静默填充端点、哈希与推送配置。
  const hydrateEndpoint = 'https://push.test/hydrate';
  const hydrateConfig = { web_push_enabled: true, events: { done: true }, subscriptions: [] };
  const hydrated = createEnv({
    registration: { async getNotifications() { return []; }, pushManager: { async getSubscription() { return { endpoint: hydrateEndpoint }; } } },
    fetchImpl: async url => ({ ok: true, json: async () => url === '/api/push/config' ? hydrateConfig : {} }),
  });
  await hydrated.api.ensurePushStateHydrated();
  assert.equal(hydrated.state.localPushEndpoint, hydrateEndpoint, '预热应填充本机推送端点');
  assert.equal(
    hydrated.state.localPushEndpointHash,
    crypto.createHash('sha256').update(hydrateEndpoint).digest('hex').slice(0, 16),
    '预热应计算端点哈希'
  );
  assert.equal(hydrated.state.pushConfig.web_push_enabled, true, '预热应拉取并填充推送配置');
  const offlineEnv = createEnv({ offline: true });
  await assert.doesNotReject(() => offlineEnv.api.ensurePushStateHydrated(), '缺少 fetch 的离线夹具不得抛错');

  // 2. 本机 Web Push 开启时，网页端不得再调用 new Notification。
  const pushEnv = createEnv();
  pushEnv.state.uiPrefs.browser_notify = true;
  pushEnv.state.activeThreadId = 'other';
  pushEnv.document.hidden = true;
  pushEnv.state.localPushEndpoint = endpoint;
  pushEnv.state.pushConfig = {
    web_push_enabled: true,
    events: { done: true, needs_confirm: true, error: true, pc_done: true },
    subscriptions: [{ id: 'sub-1', endpoint }],
  };
  pushEnv.notify(thread('wp1', { last_msg_id: 11 }), 'done');
  assert.equal(pushEnv.notes.length, 0, 'Web Push 开启时 notifyInbox 不得调用 new Notification');
  assert.equal(pushEnv.stack.children.length, 0, 'Web Push 已覆盖时不得再弹页面卡片');
  assert.ok(
    JSON.parse(pushEnv.storage.get('tailai_notified_inbox_v1') || '[]').some(key => key.includes('"wp1"')),
    'Web Push 短路时应同步记录已弹键'
  );
  // 端点哈希命中同样视为本机已订阅。
  const hashPushEnv = createEnv();
  hashPushEnv.state.uiPrefs.browser_notify = true;
  hashPushEnv.state.activeThreadId = 'other';
  hashPushEnv.document.hidden = true;
  hashPushEnv.state.localPushEndpoint = '';
  hashPushEnv.state.localPushEndpointHash = expectedHash;
  hashPushEnv.state.pushConfig = {
    web_push_enabled: true,
    events: { done: true },
    subscriptions: [{ id: 'sub-hash', endpoint_hash: expectedHash }],
  };
  hashPushEnv.notify(thread('wp2', { last_msg_id: 12 }), 'done');
  assert.equal(hashPushEnv.notes.length, 0, '端点哈希匹配时也应跳过 new Notification');

  // 3. 服务端已读(unread_done===0)与本地 ack 拦截、通知栏撤回与持久化恢复。
  const interceptClosed = [];
  const interceptNotes = [
    { tag: 'tailai:cloud:r0:msg:9:done', data: { scope: 'cloud', id: 'r0' }, close() { interceptClosed.push('r0'); } },
    { tag: 'tailai:cloud:a1:msg:5:done', data: { scope: 'cloud', id: 'a1' }, close() { interceptClosed.push('a1'); } },
  ];
  const interceptStore = new Map();
  interceptStore.set('tailai_inbox_acks', JSON.stringify({ a1: { mid: 5, ts: 100 } }));
  const interceptEnv = createEnv({
    storage: interceptStore,
    registration: createRegistration(interceptNotes),
  });
  interceptEnv.state.uiPrefs.browser_notify = true;
  interceptEnv.document.hidden = true;
  interceptEnv.state.activeThreadId = 'other';
  const readThread = thread('r0', { last_msg_id: 9, unread_done: 0, updated_at: 100 });
  const ackedThread = thread('a1', { last_msg_id: 5, unread_done: 1, updated_at: 100 });
  interceptEnv.state.threads = [readThread, ackedThread];
  interceptEnv.notify(readThread, 'done');
  interceptEnv.notify(ackedThread, 'done');
  await tick();
  assert.equal(interceptEnv.notes.length, 0, '服务端已读与本地已 ack 的旧消息均不得补弹系统通知');
  assert.equal(interceptEnv.stack.children.length, 0, '被拦截的旧消息不得补弹页面卡片');
  assert.ok(interceptClosed.includes('r0'), 'unread_done===0 应关闭本机旧系统通知');
  assert.ok(interceptClosed.includes('a1'), 'inboxAcks 命中应关闭本机旧系统通知');
  const persistedKeys = JSON.parse(interceptStore.get('tailai_notified_inbox_v1') || '[]');
  assert.ok(persistedKeys.some(key => key.includes('"r0"')), '已读拦截应持久化已弹键');
  assert.ok(persistedKeys.some(key => key.includes('"a1"')), 'ack 拦截应持久化已弹键');

  // 同一存储重新启动后，恢复的已弹键应阻止旧消息再次提醒。
  const reloadEnv = createEnv({
    storage: interceptStore,
    registration: createRegistration([]),
  });
  reloadEnv.state.uiPrefs.browser_notify = true;
  reloadEnv.document.hidden = true;
  reloadEnv.state.activeThreadId = 'other';
  reloadEnv.notify(thread('r0', { last_msg_id: 9, unread_done: 1, updated_at: 100 }), 'done');
  assert.equal(reloadEnv.notes.length, 0, '刷新后应从 localStorage 恢复已弹键且不得重弹旧消息');

  // 只恢复最近 256 条：更早的键应被淘汰。
  const capStore = new Map();
  const allKeys = [];
  for (let index = 0; index < 300; index++) allKeys.push(JSON.stringify(['cloud', 'cap', index]));
  capStore.set('tailai_notified_inbox_v1', JSON.stringify(allKeys));
  const capEnv = createEnv({ storage: capStore, registration: createRegistration([]) });
  capEnv.state.uiPrefs.browser_notify = true;
  capEnv.document.hidden = true;
  capEnv.state.activeThreadId = 'other';
  capEnv.notify(thread('cap', { last_msg_id: 299, updated_at: 299 }), 'done');
  assert.equal(capEnv.notes.length, 0, '最近 256 条已弹键应被恢复');
  capEnv.notify(thread('cap', { last_msg_id: 0, updated_at: 0 }), 'done');
  assert.equal(capEnv.notes.length, 1, '超出 256 条的旧已弹键应被淘汰');

  // 4. thread_read / inbox_ack / events_snapshot 联动关闭系统通知栏。
  const eventClosed = [];
  const eventNotes = [
    { tag: 'tailai:cloud:t1:msg:11:done', data: { scope: 'cloud', id: 't1' }, close() { eventClosed.push('t1'); } },
    { tag: 'tailai:cloud:t2:msg:12:done', data: { scope: 'cloud', id: 't2' }, close() { eventClosed.push('t2'); } },
    { tag: 'tailai:cloud:t3:msg:13:done', data: { scope: 'cloud', id: 't3' }, close() { eventClosed.push('t3'); } },
  ];
  const eventCounter = { calls: 0 };
  const eventStore = new Map();
  const eventEnv = createEnv({
    storage: eventStore,
    registration: createRegistration(eventNotes, eventCounter),
    fetchImpl: async url => {
      if (String(url).startsWith('/api/inbox')) {
        return {
          ok: true,
          json: async () => ({
            items: [{ thread_id: 't2', kind: 'unread_done', title: 't2', updated_at: 1, last_msg_id: 12, excerpt: '待处理' }],
            counts: { all: 1 },
          }),
        };
      }
      return { ok: true, json: async () => ({}) };
    },
  });
  eventEnv.state.threads = [
    thread('t1', { last_msg_id: 11, unread_done: 1 }),
    thread('t2', { last_msg_id: 12, unread_done: 1 }),
    thread('t3', { last_msg_id: 13, unread_done: 0 }),
  ];
  eventEnv.api.markThreadRead('t1');
  await tick();
  assert.ok(eventClosed.includes('t1'), 'markThreadRead 应关闭对应系统通知');
  assert.ok(!eventClosed.includes('t2'), 'markThreadRead 不得误关其他会话通知');

  eventClosed.length = 0;
  eventEnv.api.applyThreadEvent({ type: 'thread_read', thread_id: 't2' });
  await tick();
  assert.ok(eventClosed.includes('t2'), 'thread_read 广播应关闭对应系统通知');

  // 先建立远端待办列表，再验证 inbox_ack 合并 ack、清理待办并关闭通知。
  await eventEnv.api.refreshInbox();
  assert.equal(eventEnv.api.inboxItems().length, 1, '前置条件：待办列表应包含 t2');
  eventClosed.length = 0;
  eventEnv.api.applyThreadEvent({ type: 'inbox_ack', acks: { t2: 12 } });
  await tick();
  assert.equal(eventEnv.api.inboxItems().length, 0, 'inbox_ack 应移除已确认的远端待办');
  const mergedAcks = JSON.parse(eventStore.get('tailai_inbox_acks') || '{}');
  assert.equal(mergedAcks.t2?.mid, 12, 'inbox_ack 应合并更新并回写本地 ack');
  assert.ok(eventClosed.includes('t2'), 'inbox_ack 应关闭对应系统通知');

  eventClosed.length = 0;
  eventCounter.calls = 0;
  eventEnv.api.applyThreadEvent({
    type: 'events_snapshot',
    version: 'snap-1',
    threads: [{ id: 't3', title: 't3', last_status: 'done', last_msg_id: 13, unread_done: 0, updated_at: 1, inbox_kind: null }],
  });
  await tick();
  assert.ok(eventClosed.includes('t3'), 'events_snapshot 应关闭已读会话的残留系统通知');
  assert.ok(!eventClosed.includes('t1') && !eventClosed.includes('t2'), 'events_snapshot 不得误关未读会话通知');
  assert.equal(eventCounter.calls, 1, 'events_snapshot 批量关闭只应调用一次 getNotifications');

  // 5. Service Worker：离线已读推送自动关闭、聚焦免弹、点击关闭积压并上报已读。
  const swClosed = [];
  let swFetch = null;
  let badgeSet = null;
  let badgeClear = 0;
  const swEnv1 = createSwEnv({
    clients: [makeClient('https://hub/', { focused: false, viewing: false })],
    notes: [
      { tag: 'tailai:cloud:c9:msg:77:done', data: { scope: 'cloud', id: 'c9' }, close() { swClosed.push('c9'); } },
      { tag: 'tailai:cloud:c9:msg:76:done', data: { scope: 'cloud', id: 'c9' }, close() { swClosed.push('old'); } },
      { tag: 'tailai:cloud:c10:msg:1:done', data: { scope: 'cloud', id: 'c10' }, close() { swClosed.push('other'); } },
    ],
    navigator: {
      async setAppBadge(count) { badgeSet = count; },
      async clearAppBadge() { badgeClear++; },
    },
    fetchImpl: async (url, options) => {
      swFetch = { url, options };
      return { ok: true, json: async () => ({ display: false, badge: 0 }) };
    },
  });
  await firePush(swEnv1, {
    title: '完成',
    body: '已完成',
    tag: 'tailai:cloud:c9:msg:77:done',
    data: { scope: 'cloud', id: 'c9' },
  });
  assert.equal(swEnv1.shown.length, 0, '离线已读旧推送应在展示前被拦截，绝不先弹再关');
  assert.ok(swFetch, '离线积压推送应在展示前发起 should-display 复核');
  assert.equal(
    swFetch.url,
    '/api/push/should-display?scope=cloud&id=c9&tag=' + encodeURIComponent('tailai:cloud:c9:msg:77:done') + '&mid=77',
    'should-display 查询参数应包含 scope/id/tag/mid'
  );
  assert.equal(swFetch.options.credentials, 'same-origin', 'should-display 应携带同源凭据');
  assert.equal(swFetch.options.cache, 'no-store', 'should-display 不得使用缓存');
  assert.ok(swEnv1.timeouts.some(item => item.ms === 1500), 'should-display 应设置 1500ms 超时');
  assert.ok(swEnv1.timeouts.some(item => item.ms === 150), '询问窗口是否正在查看应设置 150ms 超时');
  assert.deepEqual(swClosed.slice().sort(), ['c9', 'old'], '离线已读推送应自动关闭该通知及同会话旧通知');
  assert.equal(badgeClear, 1, '返回 badge=0 时应清除桌面角标');
  assert.equal(badgeSet, null, 'badge=0 时不应设置正数角标');

  // 同源窗口正聚焦当前会话时免弹系统通知。
  let focusFetchCalls = 0;
  const swEnv2 = createSwEnv({
    clients: [{ url: 'https://hub/#thread=c10', focused: true, visibilityState: 'visible', postMessage() {} }],
    fetchImpl: async () => { focusFetchCalls++; return { ok: true, json: async () => ({ display: true }) }; },
  });
  await firePush(swEnv2, {
    title: '完成',
    body: '已完成',
    tag: 'tailai:cloud:c10:msg:5:done',
    data: { scope: 'cloud', id: 'c10' },
  });
  assert.equal(swEnv2.shown.length, 0, '同源窗口正聚焦可见当前会话时应免弹系统通知');
  assert.equal(focusFetchCalls, 0, '免弹时无需再查询 should-display');

  // 点击通知：关闭同 scope+id 积压通知并上报服务端全局已读。
  const clickClosed = [];
  let clickFetch = null;
  const swEnv3 = createSwEnv({
    clients: [{ url: 'https://hub/', focus() {}, postMessage() {} }],
    notes: [
      { tag: 'tailai:cloud:c11:msg:9:done', data: { scope: 'cloud', id: 'c11' }, close() { clickClosed.push('same-1'); } },
      { tag: 'tailai:cloud:c11:msg:8:done', data: { scope: 'cloud', id: 'c11' }, close() { clickClosed.push('same-2'); } },
      { tag: 'tailai:cloud:c12:msg:7:done', data: { scope: 'cloud', id: 'c12' }, close() { clickClosed.push('other'); } },
    ],
    fetchImpl: async (url, options) => {
      clickFetch = { url, options };
      return { ok: true, json: async () => ({}) };
    },
  });
  let clickJob;
  swEnv3.handlers.notificationclick({
    notification: { data: { scope: 'cloud', id: 'c11' }, close() {} },
    waitUntil: promise => { clickJob = promise; },
  });
  await clickJob;
  assert.deepEqual(clickClosed.slice().sort(), ['same-1', 'same-2'], '点击应关闭同一 scope+id 的积压通知');
  assert.ok(clickFetch, '点击云端通知应立即上报服务端已读');
  assert.equal(clickFetch.url, '/api/threads/c11/read', '点击上报路径应为 /api/threads/{id}/read');
  assert.equal(clickFetch.options.method, 'POST', '点击上报应使用 POST');
  assert.equal(clickFetch.options.credentials, 'same-origin', '点击上报应携带同源凭据');

  // 6. 当前聚焦会话任务完成：右上角卡片不得被自动已读与 thread_read 回声秒缩。
  const stayReads = [];
  const stayEnv = createEnv({
    fetchImpl: async (url, options) => {
      if (String(url).includes('/read')) stayReads.push({ url, options });
      return { ok: true, json: async () => ({}) };
    },
  });
  stayEnv.state.uiPrefs.browser_notify = true;
  stayEnv.state.activeThreadId = 't_stay';
  stayEnv.document.hidden = false;
  stayEnv.document.hasFocus = () => true;
  stayEnv.api.applyThreadEvent({
    type: 'thread_state',
    finished_status: 'done',
    thread: thread('t_stay', { unread_done: 1, last_msg_id: 21 }),
  });
  await tick();
  assert.equal(stayEnv.stack.children.length, 1, '聚焦会话任务完成应弹出右上角任务卡片');
  assert.ok(stayReads.some(item => item.url === '/api/threads/t_stay/read'), '聚焦会话应自动上报已读');
  stayEnv.api.applyThreadEvent({ type: 'thread_read', thread_id: 't_stay' });
  await tick();
  assert.equal(stayEnv.stack.children.length, 1, '自动已读与 thread_read 回声后任务卡片仍应保留不被秒缩');

  // 7. 页面可见但窗口未聚焦时不得自动标已读秒关通知，切回焦点后才自动已读并清理。
  const bgClosed = [];
  const bgReads = [];
  const bgEnv = createEnv({
    registration: createRegistration([
      { tag: 'tailai:cloud:t_bg:msg:31:done', data: { scope: 'cloud', id: 't_bg' }, close() { bgClosed.push('t_bg'); } },
    ]),
    fetchImpl: async (url, options) => {
      if (String(url).includes('/read')) bgReads.push({ url, options });
      return { ok: true, json: async () => ({}) };
    },
  });
  bgEnv.state.uiPrefs.browser_notify = true;
  bgEnv.state.activeThreadId = 't_bg';
  bgEnv.document.hidden = false;
  bgEnv.document.hasFocus = () => false;
  bgEnv.api.applyThreadEvent({
    type: 'thread_state',
    finished_status: 'done',
    thread: thread('t_bg', { unread_done: 1, last_msg_id: 31 }),
  });
  await tick();
  assert.equal(bgEnv.notes.length, 1, '窗口未聚焦时任务完成应正常弹出系统通知');
  assert.equal(bgReads.length, 0, '窗口未聚焦时不得自动上报已读');
  assert.equal(
    Number(bgEnv.state.threads.find(item => item.id === 't_bg')?.unread_done),
    1,
    '窗口未聚焦时会话应保持未读'
  );
  bgEnv.document.hasFocus = () => true;
  bgEnv.dispatchWindow('focus');
  await tick();
  assert.ok(bgReads.some(item => item.url === '/api/threads/t_bg/read'), '窗口重新聚焦后才自动标记已读');
  assert.ok(bgClosed.includes('t_bg'), '窗口重新聚焦后应清理系统通知栏残留');

  // 8. Service Worker：新鲜实时推送跳过 should-display 不自关，陈旧离线推送正常撤回。
  let freshFetchCalls = 0;
  const freshClosed = [];
  const swFresh = createSwEnv({
    clients: [makeClient('https://hub/', { focused: false, viewing: false })],
    notes: [
      { tag: 'tailai:cloud:f1:msg:1:done', data: { scope: 'cloud', id: 'f1' }, close() { freshClosed.push('f1'); } },
    ],
    fetchImpl: async () => {
      freshFetchCalls++;
      return { ok: true, json: async () => ({ display: false, badge: 0 }) };
    },
  });
  await firePush(swFresh, {
    title: '完成',
    body: '已完成',
    tag: 'tailai:cloud:f1:msg:1:done',
    sent_at: Date.now() / 1000,
    data: { scope: 'cloud', id: 'f1' },
  });
  assert.equal(swFresh.shown.length, 1, '新鲜实时推送应正常展示系统通知');
  assert.equal(typeof swFresh.shown[0].options.data.shownAt, 'number', '展示系统通知时应写入 data.shownAt');
  assert.ok(swFresh.shown[0].options.data.shownAt > 0, 'data.shownAt 应为有效时间戳');
  assert.equal(freshFetchCalls, 0, '15 秒内的新鲜实时推送不得再查 should-display');
  assert.equal(freshClosed.length, 0, '新鲜实时推送展示后不得被自动关闭');

  let staleFetch = null;
  const staleClosed = [];
  const swStale = createSwEnv({
    clients: [makeClient('https://hub/', { focused: false, viewing: false })],
    notes: [
      { tag: 'tailai:cloud:s1:msg:2:done', data: { scope: 'cloud', id: 's1' }, close() { staleClosed.push('s1'); } },
    ],
    fetchImpl: async url => {
      staleFetch = url;
      return { ok: true, json: async () => ({ display: false, badge: 0 }) };
    },
  });
  await firePush(swStale, {
    title: '完成',
    body: '已完成',
    tag: 'tailai:cloud:s1:msg:2:done',
    sent_at: Date.now() / 1000 - 60,
    data: { scope: 'cloud', id: 's1' },
  });
  assert.equal(swStale.shown.length, 0, '陈旧离线推送在展示前复核为已读时应直接拦截，不得先弹再关');
  assert.ok(staleFetch && staleFetch.includes('/api/push/should-display'), '超过 15 秒的离线推送仍应查询 should-display');
  assert.deepEqual(staleClosed, ['s1'], '离线已读旧推送应被正常撤回关闭');

  // 9. Service Worker：无 URL hash 时通过 TAILAI_QUERY_VIEWING 询问窗口实时状态决定免弹。
  const queryMessages = [];
  let queryFetchCalls = 0;
  const swQueryViewing = createSwEnv({
    clients: [makeClient('https://hub/', {
      focused: false,
      viewing: true,
      onMessage: msg => { if (msg?.type === 'TAILAI_QUERY_VIEWING') queryMessages.push(msg); },
    })],
    fetchImpl: async () => { queryFetchCalls++; return { ok: true, json: async () => ({ display: true }) }; },
  });
  await firePush(swQueryViewing, {
    title: '完成',
    body: '已完成',
    tag: 'tailai:cloud:c20:msg:3:done',
    data: { scope: 'cloud', id: 'c20' },
  });
  assert.equal(queryMessages.length, 1, '无 hash 的同源可见窗口应收到 TAILAI_QUERY_VIEWING 询问');
  assert.equal(queryMessages[0].scope, 'cloud', '询问应携带 scope');
  assert.equal(queryMessages[0].id, 'c20', '询问应携带目标 id');
  assert.equal(swQueryViewing.shown.length, 0, '窗口回复 viewing=true 时即使无 URL hash 也应免弹系统通知');
  assert.equal(queryFetchCalls, 0, '确认正在查看后无需再查询 should-display');

  const swQueryNotViewing = createSwEnv({
    clients: [makeClient('https://hub/', { focused: false, viewing: false })],
  });
  await firePush(swQueryNotViewing, {
    title: '完成',
    body: '已完成',
    tag: 'tailai:cloud:c21:msg:4:done',
    sent_at: Date.now() / 1000,
    data: { scope: 'cloud', id: 'c21' },
  });
  assert.equal(swQueryNotViewing.shown.length, 1, '窗口回复 viewing=false 时应正常展示系统通知');
  assert.equal(typeof swQueryNotViewing.shown[0].options.data.shownAt, 'number', '正常展示应写入 data.shownAt');
  assert.ok(swQueryNotViewing.shown[0].options.data.shownAt > 0, 'data.shownAt 应为有效时间戳');

  // 10. 页面响应 TAILAI_QUERY_VIEWING：仅在窗口聚焦且正查看目标会话时回复 viewing=true。
  const pageViewEnv = createEnv();
  pageViewEnv.state.activeThreadId = 'v1';
  pageViewEnv.document.hidden = false;
  pageViewEnv.document.hasFocus = () => true;
  let pageReply = null;
  pageViewEnv.dispatch(
    { type: 'TAILAI_QUERY_VIEWING', scope: 'cloud', id: 'v1' },
    { ports: [{ postMessage: data => { pageReply = data; } }] }
  );
  assert.equal(pageReply?.viewing, true, '页面聚焦当前会话时应回复 viewing=true');
  pageReply = null;
  pageViewEnv.dispatch(
    { type: 'TAILAI_QUERY_VIEWING', scope: 'cloud', id: 'other' },
    { ports: [{ postMessage: data => { pageReply = data; } }] }
  );
  assert.equal(pageReply?.viewing, false, '页面查看其他会话时应回复 viewing=false');
  pageReply = null;
  pageViewEnv.document.hasFocus = () => false;
  pageViewEnv.dispatch(
    { type: 'TAILAI_QUERY_VIEWING', scope: 'cloud', id: 'v1' },
    { ports: [{ postMessage: data => { pageReply = data; } }] }
  );
  assert.equal(pageReply?.viewing, false, '窗口未聚焦时应回复 viewing=false');

  // 11. 页面清理系统通知时对 8 秒内新弹横幅启用保护期，旧通知立即关闭。
  const graceClosed = [];
  const graceEnv = createEnv({
    registration: createRegistration([
      { tag: 'tailai:cloud:g1:msg:1:done', data: { scope: 'cloud', id: 'g1', shownAt: Date.now() - 500 }, close() { graceClosed.push('fresh'); } },
      { tag: 'tailai:cloud:g1:msg:2:done', data: { scope: 'cloud', id: 'g1', shownAt: Date.now() - 20000 }, close() { graceClosed.push('old'); } },
    ]),
  });
  graceEnv.state.threads = [thread('g1', { last_msg_id: 2, unread_done: 1 })];
  const graceTimerStart = graceEnv.timers.length;
  graceEnv.api.applyThreadEvent({ type: 'thread_read', thread_id: 'g1' });
  await tick();
  assert.ok(graceClosed.includes('old'), '超过 8 秒保护期的旧通知应立即关闭');
  assert.ok(!graceClosed.includes('fresh'), '刚弹出 500ms 的新通知不得在保护期内立即关闭');
  const graceTimers = graceEnv.timers.slice(graceTimerStart).filter(item => item.ms >= 7000 && item.ms <= 8000);
  assert.equal(graceTimers.length, 1, '应为保护期内的新通知登记一个约 7.5 秒后的延迟清理定时器');
  graceTimers[0].fn();
  assert.ok(graceClosed.includes('fresh'), '保护期结束后应自动静默关闭新通知');

  console.log('跨设备通知同步专项测试全部通过');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
