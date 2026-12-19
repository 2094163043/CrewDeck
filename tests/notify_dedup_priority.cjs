'use strict';
// 通知去重与优先级专项测试：在 VM 沙盒加载构建产物，验证 9 项核心契约。
const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
const APP = fs.readFileSync(require.resolve('../static/app.js'), 'utf8');
const SW = fs.readFileSync(require.resolve('../static/sw.js'), 'utf8');
// 用导出替代 init()：暴露被测函数，并注册与 init 相同的 SW 互斥消息回调。
const BOOT = `
  const __testSwMessage = event => { const msg = event.data;
    if (msg?.type === 'tailai_system_notified' && ['cloud', 'pc'].includes(msg.scope) && typeof msg.id === 'string' && msg.id) noteSystemNotified(msg.scope, msg.id); };
  if (typeof navigator !== 'undefined' && navigator.serviceWorker && typeof navigator.serviceWorker.addEventListener === 'function') navigator.serviceWorker.addEventListener('message', __testSwMessage);
  Object.assign(globalThis, { state, notifyInbox, settingsContent, noteSystemNotified, swMessage: __testSwMessage });
`;
const appScript = new vm.Script(APP.replace('  init();', BOOT)), swScript = new vm.Script(SW);
const tick = () => new Promise(resolve => setImmediate(resolve));
// 干净沙盒工厂：每个场景独立 state、通知记录、卡片栈与假时钟。
function createEnv({ permission = 'granted', throwNotify = false, native = null, swReady = null, now = Date.now() } = {}) {
  const notes = [], swListeners = []; let clock = now;
  const stack = { children: [], appendChild(el) { el.parent = this; this.children.push(el); return el; } };
  const makeEl = () => ({ className: '', innerHTML: '', parent: null, addEventListener() {}, contains: () => false,
    remove() { const p = this.parent; if (p) { const i = p.children.indexOf(this); if (i >= 0) p.children.splice(i, 1); } this.parent = null; } });
  const document = { hidden: false, readyState: 'loading', hasFocus: () => !document.hidden,
    documentElement: { dataset: { theme: 'light', chatWidth: 'full' }, getAttribute: () => null },
    addEventListener() {}, removeEventListener() {},
    getElementById: id => id === 'taskPopupStack' ? stack : null, createElement: makeEl, querySelectorAll: () => [] };
  const store = new Map(), storage = { getItem: key => store.has(key) ? store.get(key) : null, setItem: (key, value) => store.set(key, String(value)), removeItem: key => store.delete(key) };
  const serviceWorker = { addEventListener(type, fn) { if (type === 'message') swListeners.push(fn); }, ready: swReady, register: () => ({ catch() {} }) };
  const navigator = { platform: 'Linux x86_64', userAgent: 'node-test', maxTouchPoints: 0, serviceWorker };
  const window = { navigator, document, isSecureContext: false, focus() {}, addEventListener() {}, matchMedia: () => ({ matches: false }) };
  if (native) window.TailAINative = native;
  class FakeNotification { static permission = permission; constructor(title, options) { if (throwNotify) throw new Error('blocked'); notes.push({ title, options }); } close() {} }
  class FakeDate extends Date { constructor(...args) { super(...(args.length ? args : [clock])); } static now() { return clock; } }
  const context = vm.createContext({ window, document, navigator, localStorage: storage, sessionStorage: storage,
    location: { origin: 'https://hub', href: 'https://hub/' }, Notification: FakeNotification, Date: FakeDate, URL,
    setTimeout: () => 0, clearTimeout() {}, matchMedia: () => ({ matches: false }), isSecureContext: false,
    console: { log() {}, error() {}, warn() {} } });
  appScript.runInContext(context);
  return { state: context.state, notes, stack, document, notify: (...args) => context.notifyInbox(...args),
    settings: tab => context.settingsContent(tab), dispatch(msg) { for (const fn of swListeners) fn({ data: msg }); }, advance(ms) { clock += ms; } };
}
const thread = (id, last_msg_id) => ({ id, title: '任务 ' + id, last_msg_id, last_status: 'done', last_preview: '已完成', updated_at: 1 });
const nativeBridge = notify => ({ version: '1.1.0', protocolVersion: 1, platform: 'android', arch: 'arm64', capabilities: { notify: true }, notify });
async function main() {
  // 1. browser_notify=false：云端与 PC 完成都只弹网页卡片。
  const env1 = createEnv();
  env1.state.uiPrefs.browser_notify = false;
  env1.notify(thread('c1', 1), 'done');
  env1.notify(thread('p1', 1), 'done', 'pc');
  assert.equal(env1.notes.length, 0, '关闭系统通知不创建 Notification');
  assert.equal(env1.stack.children.length, 2, '云端与 PC 各弹 1 张卡片');

  // 2. 当前会话聚焦走卡片；随后转后台同一任务不补发系统通知。
  const env2 = createEnv();
  env2.state.uiPrefs.browser_notify = true;
  env2.state.activeThreadId = 'c2';
  env2.notify(thread('c2', 5), 'done');
  assert.equal(env2.notes.length, 0); assert.equal(env2.stack.children.length, 1);
  env2.document.hidden = true;
  env2.notify(thread('c2', 5), 'done');
  assert.equal(env2.notes.length, 0, '同任务不因转后台补发系统通知'); assert.equal(env2.stack.children.length, 1);

  // 3. 非当前/后台且有权限：只发系统通知，tag 契约与重复触发去重。
  const env3 = createEnv();
  env3.state.uiPrefs.browser_notify = true;
  env3.notify(thread('c3', 7), 'done');
  assert.equal(env3.notes.length, 1); assert.equal(env3.stack.children.length, 0);
  assert.equal(env3.notes[0].options.tag, 'tailai:cloud:c3:msg:7:done', '云端消息 tag 规则');
  env3.state.activeThreadId = 'c3'; env3.document.hidden = false;
  env3.notify(thread('c3', 7), 'done');
  assert.equal(env3.notes.length, 1, '同任务重复触发不重复通知'); assert.equal(env3.stack.children.length, 0, '已发系统通知不再弹卡片');

  // 4. 原生壳通知优先；原生失败且浏览器无权限时回退卡片。
  const calls = [];
  const env4 = createEnv({ native: nativeBridge(payload => calls.push(payload)) });
  env4.state.uiPrefs.browser_notify = true;
  env4.notify(thread('n1', 1), 'done');
  assert.equal(calls.length, 1, '原生 notify 调用 1 次'); assert.equal(env4.stack.children.length, 0); assert.equal(env4.notes.length, 0);
  const env4b = createEnv({ permission: 'default', native: nativeBridge(() => { throw new Error('native down'); }) });
  env4b.state.uiPrefs.browser_notify = true;
  env4b.notify(thread('n2', 1), 'done');
  assert.equal(env4b.notes.length, 0); assert.equal(env4b.stack.children.length, 1, '原生失败且无权限兜底卡片');

  // 5. 权限 denied/default 时后台只兜底卡片。
  for (const permission of ['denied', 'default']) {
    const env = createEnv({ permission });
    env.state.uiPrefs.browser_notify = true; env.document.hidden = true;
    env.notify(thread('perm-' + permission, 1), 'done');
    assert.equal(env.notes.length, 0, permission + ' 不创建系统通知'); assert.equal(env.stack.children.length, 1, permission + ' 兜底 1 张卡片');
  }

  // 6. Notification 构造失败走 SW；成功不弹卡，失败/不可用时回退卡片。
  const shown = [];
  const env6 = createEnv({ throwNotify: true, swReady: Promise.resolve({ showNotification: (title, options) => { shown.push({ title, options }); return Promise.resolve(); } }) });
  env6.state.uiPrefs.browser_notify = true; env6.document.hidden = true;
  env6.notify(thread('sw6', 1), 'done'); await tick();
  assert.equal(shown.length, 1, 'SW showNotification 调用 1 次'); assert.equal(env6.stack.children.length, 0); assert.equal(env6.notes.length, 0);
  const env6b = createEnv({ throwNotify: true, swReady: Promise.resolve({ showNotification: () => Promise.reject(new Error('sw down')) }) });
  env6b.state.uiPrefs.browser_notify = true; env6b.document.hidden = true;
  env6b.notify(thread('sw6b', 1), 'done'); await tick();
  assert.equal(env6b.stack.children.length, 1, 'SW 失败回退卡片');
  const env6c = createEnv({ throwNotify: true });
  env6c.state.uiPrefs.browser_notify = true; env6c.document.hidden = true;
  env6c.notify(thread('sw6c', 1), 'done'); await tick();
  assert.equal(env6c.stack.children.length, 1, '无 SW ready 回退卡片');

  // 7. 本机 Web Push 生效时跳过卡片；done 事件关闭时仍兜底。
  const pushConfig = { web_push_enabled: true, events: { done: true, needs_confirm: true, error: true, pc_done: true }, subscriptions: [{ id: 's1', endpoint: 'https://push.test/1' }] };
  const env7 = createEnv();
  env7.state.uiPrefs.browser_notify = true;
  Object.assign(env7.state, { pushConfig, localPushEndpoint: 'https://push.test/1', activeThreadId: 'w1' });
  env7.notify(thread('w1', 1), 'done');
  assert.equal(env7.notes.length, 0); assert.equal(env7.stack.children.length, 0, 'Web Push 已覆盖不弹卡片');
  env7.state.pushConfig = { ...pushConfig, events: { ...pushConfig.events, done: false } };
  env7.state.activeThreadId = 'w2';
  env7.notify(thread('w2', 1), 'done');
  assert.equal(env7.stack.children.length, 1, 'done 事件关闭时兜底卡片');

  // 8. SW push 广播与前端协同：同源回传、卡片立即关闭、15 秒窗口。
  const swShown = [], sameOrigin = [], otherOrigin = [], swHandlers = {};
  const self = { location: { origin: 'https://hub', href: 'https://hub/sw.js' }, navigator: {},
    registration: { showNotification: async (title, options) => { swShown.push({ title, options }); } },
    clients: { matchAll: async () => [{ url: 'https://hub/', postMessage: msg => sameOrigin.push(msg) }, { url: 'https://elsewhere.test/', postMessage: msg => otherOrigin.push(msg) }] },
    addEventListener: (type, fn) => { swHandlers[type] = fn; } };
  swScript.runInNewContext({ self, URL, console });
  let waited;
  swHandlers.push({ data: { json: async () => ({ title: '完成', body: '已完成', tag: 'tailai:cloud:sw1:msg:9:done', data: { scope: 'cloud', id: 'sw1' } }) }, waitUntil: promise => { waited = promise; } });
  await waited;
  assert.equal(swShown.length, 1, 'SW 展示 1 条系统通知'); assert.equal(swShown[0].options.tag, 'tailai:cloud:sw1:msg:9:done');
  assert.equal(sameOrigin.length, 1, '同源窗口收到互斥消息');
  assert.deepEqual({ ...sameOrigin[0] }, { type: 'tailai_system_notified', scope: 'cloud', id: 'sw1', tag: 'tailai:cloud:sw1:msg:9:done' });
  assert.equal(otherOrigin.length, 0, '非同源窗口不接收');
  const env8 = createEnv();
  env8.state.uiPrefs.browser_notify = false;
  env8.notify(thread('sw1', 9), 'done');
  assert.equal(env8.stack.children.length, 1, '前端先弹卡片');
  env8.dispatch({ type: 'tailai_system_notified', scope: 'cloud', id: 'sw1', tag: 'tailai:cloud:sw1:msg:9:done' });
  assert.equal(env8.stack.children.length, 0, '收到系统通知消息后卡片立即关闭');
  env8.state.uiPrefs.browser_notify = true;
  env8.notify(thread('sw1', 10), 'done');
  assert.equal(env8.notes.length, 0, '15 秒内晚到事件不发系统通知'); assert.equal(env8.stack.children.length, 0, '15 秒内晚到事件不弹卡片');
  env8.advance(15001);
  env8.notify(thread('sw1', 11), 'done');
  assert.equal(env8.notes.length, 1, '超过 15 秒同一目标恢复正常系统通知'); assert.equal(env8.stack.children.length, 0);
  // 构建产物真实注册了 init() 内的 SW 互斥消息监听。
  assert.match(APP, /msg\?\.type\s*===\s*'tailai_system_notified'[\s\S]*noteSystemNotified\(msg\.scope,\s*msg\.id\)/, '构建产物缺少 tailai_system_notified 监听');

  // 9. 设置页文案与开关契约。
  const html = createEnv().settings('channels');
  for (const text of ['页面内完成提醒', 'data-setting="task_popup_notify"', '在页面右上角弹出轻提示', '系统桌面通知', 'data-setting="browser_notify"', '窗口在后台时优先发系统通知，不重复弹页面卡片']) assert.ok(html.includes(text), '设置页缺少：' + text);

  console.log('通知去重与优先级 9 项契约全部通过');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
