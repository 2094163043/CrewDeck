'use strict';
// 专项单测：原生客户端版本语义比较/通知去重、网页 SW 自动无损刷新、构建 data-shell-key 注入。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');
const readSrc = rel => fs.readFileSync(path.join(root, rel), 'utf8');

// USE_SRC_BUNDLE=1 时直接加载源码分片；否则优先使用已包含新逻辑的打包产物，缺失时回退源码分片。
function loadModuleSource(rel, marker) {
  if (process.env.USE_SRC_BUNDLE === '1') return readSrc(rel);
  const bundlePath = path.join(root, 'static/app.js');
  if (fs.existsSync(bundlePath)) {
    const bundle = fs.readFileSync(bundlePath, 'utf8');
    if (bundle.includes(marker)) {
      // 优先按模块头截取目标模块；无模块头的模块（如 90_events_init）返回整包由调用方再按函数边界截取。
      const extracted = extractBundledModule(bundle, rel);
      return extracted && extracted.includes(marker) ? extracted : bundle;
    }
  }
  return readSrc(rel);
}

function between(text, start, end) {
  const a = text.indexOf(start);
  assert.ok(a >= 0, '缺少起始标记：' + start);
  const b = text.indexOf(end, a + start.length);
  assert.ok(b > a, '缺少结束标记：' + end);
  return text.slice(a, b);
}

// 从打包产物中按模块头安全截取单个源码模块，避免整包顶层初始化依赖真实页面 DOM。
function extractBundledModule(bundle, rel) {
  const base = path.basename(rel);
  const header = `/**\n * ${base}\n`;
  const a = bundle.indexOf(header);
  if (a < 0) return null;
  const next = bundle.indexOf('\n/**\n * ', a + header.length);
  return bundle.slice(a, next >= 0 ? next + 1 : bundle.length);
}

function betweenAny(text, start, ends) {
  const a = text.indexOf(start);
  assert.ok(a >= 0, '缺少起始标记：' + start);
  let b = -1;
  for (const end of ends) {
    const idx = text.indexOf(end, a + start.length);
    if (idx > a && (b < 0 || idx < b)) b = idx;
  }
  assert.ok(b > a, '缺少结束标记：' + ends.join(' / '));
  return text.slice(a, b);
}

// —— 原生客户端桥接测试夹具 ——
class FakeClassList {
  constructor() { this.values = new Set(); }
  add(...items) { items.forEach(item => this.values.add(item)); }
  remove(...items) { items.forEach(item => this.values.delete(item)); }
  contains(item) { return this.values.has(item); }
  toggle(item, force) {
    const next = force === undefined ? !this.values.has(item) : Boolean(force);
    if (next) this.values.add(item); else this.values.delete(item);
    return next;
  }
}

function makeBridgeHarness(options = {}) {
  const storage = new Map(Object.entries(options.storage || {}));
  const calls = [];
  const toasts = [];
  const notifyPayloads = [];
  const trayPayloads = [];
  const nowRef = { value: options.now || 1000000 };
  const FakeDate = function (...args) { return new Date(...args); };
  FakeDate.now = () => nowRef.value;
  FakeDate.parse = Date.parse;
  FakeDate.UTC = Date.UTC;
  FakeDate.prototype = Date.prototype;
  const banner = { hidden: false, dataset: {}, classList: new FakeClassList(), querySelector: () => null };
  const sideBtn = { classList: new FakeClassList(), dataset: {}, title: '', removeAttribute() {} };
  const document = {
    activeElement: null,
    documentElement: { dataset: {} },
    body: { appendChild() {} },
    createElement(tag) {
      return {
        tagName: String(tag || 'div').toUpperCase(),
        children: [], dataset: {}, style: {}, classList: new FakeClassList(),
        setAttribute() {}, append() {}, appendChild() {}, insertBefore() {}, remove() {},
        addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; }
      };
    },
    querySelector(selector) {
      if (selector === '#clientUpdateBanner') return banner;
      if (selector === '#sideSettingsBtn') return sideBtn;
      return null;
    },
    querySelectorAll() { return []; }
  };
  const window = {
    location: { origin: 'https://example.com', href: 'https://example.com/' },
    TailAINative: {
      protocolVersion: 1,
      platform: 'windows',
      arch: 'x86_64',
      version: options.version || '1.0.0',
      capabilities: { updater: true, notify: true, tray: true },
      notify(payload) { notifyPayloads.push(payload); calls.push(['notify', payload]); return Promise.resolve({ ok: true }); },
      setTrayStatus(payload) { trayPayloads.push(payload); return Promise.resolve({ ok: true }); }
    },
    open() {}
  };
  const state = { uiPrefs: { client_update_channel: 'stable' }, ...(options.state || {}) };
  const context = {
    window, document, navigator: { userAgent: 'Mozilla/5.0', platform: 'Win32' },
    state, URL, URLSearchParams, Promise, console, Date: FakeDate,
    sessionStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key)
    },
    localStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key)
    },
    apiFetch: async url => {
      calls.push(String(url));
      if (options.response) return options.response;
      return {
        channel: 'stable', auto_notify: true,
        update: {
          has_update: true, latest_version: options.latestVersion || '1.1.0', channel: 'stable',
          notes: '修复问题', pub_date: '2026-12-12T10:00:00Z'
        }
      };
    },
    showToast: message => toasts.push(message),
    saveUiPrefs(patch) { Object.assign(state.uiPrefs, patch); }
  };
  const source = loadModuleSource('static/src/82_native_client_bridge.js', 'compareClientVersions');
  vm.runInNewContext(source + `; globalThis.__api = {
    compareClientVersions, isTargetVersionNewer, sendNativeShellNotify, notifyNativeWorkEvent,
    applyNativeUpdate, currentClientUpdate, requestShellUpdate, handleNativeEvent,
    refreshClientUpdateIndicators, prepareLegacyShellUpdate, clientStore
  };`, context, { filename: 'static/src/82_native_client_bridge.js' });
  return { api: context.__api, context, state, storage, calls, toasts, notifyPayloads, trayPayloads, banner, sideBtn, nowRef };
}

async function testVersionAndToastDedupe() {
  const harness = makeBridgeHarness({ version: '1.2.0' });
  const { api } = harness;
  // 语义化版本比较：v 前缀、+build、多位数主版本与预发布版优先级。
  assert.equal(api.compareClientVersions('v1.2.0+build.9', '1.2.0'), 0);
  assert.equal(api.compareClientVersions('1.10.0', '1.9.9'), 1);
  assert.equal(api.compareClientVersions('2.0.0', '1.99.99'), 1);
  assert.equal(api.compareClientVersions('1.0.0', '1.0.0-beta.1'), 1, '正式版高于预发布版');
  assert.equal(api.compareClientVersions('1.0.0-rc.1', '1.0.0-beta.2'), 1);
  assert.equal(api.compareClientVersions('1.0.0-alpha', '1.0.0'), -1);
  assert.equal(api.isTargetVersionNewer({ version: '1.2.0' }, '1.2.0'), false);
  assert.equal(api.isTargetVersionNewer({ version: '1.3.0' }, '1.2.0'), false);
  assert.equal(api.isTargetVersionNewer({ version: '1.2.0' }, '1.2.1'), true);

  // 本机版本等于目标版本：强制 has_update=false、清除阶段、隐藏横幅与红点、不弹新版本 Toast。
  harness.state.clientShellUpdatePhase = { phase: 'ready', text: '可更新' };
  harness.banner.hidden = false;
  harness.sideBtn.classList.add('is-update-available');
  api.applyNativeUpdate({ latest_version: '1.2.0', has_update: true }, false);
  assert.equal(harness.state.clientShellUpdate.has_update, false, '同版本必须判定无更新');
  assert.equal(harness.state.clientShellUpdatePhase, undefined, '必须清除更新阶段状态');
  assert.equal(harness.banner.hidden, true, '必须隐藏更新横幅');
  assert.equal(harness.sideBtn.classList.contains('is-update-available'), false, '必须清除设置红点');
  assert.equal(harness.toasts.some(text => String(text).includes('发现客户端新版本')), false, '不得弹新版本 Toast');

  // 本机版本高于目标版本：同样强制判定无更新，即使原生事件声称 ready。
  harness.state.clientShellUpdatePhase = { phase: 'ready', text: '可更新' };
  api.handleNativeEvent('updater', { status: 'ready', latest_version: '1.1.9' });
  assert.equal(harness.state.clientShellUpdate.has_update, false, '更高本机版本必须忽略旧目标');
  assert.equal(harness.state.clientShellUpdatePhase, undefined);
  assert.equal(harness.banner.hidden, true);
  assert.equal(harness.toasts.some(text => String(text).includes('发现客户端新版本')), false);

  // 手动检查遇到同版本也不得弹「发现客户端新版本」。
  await api.requestShellUpdate(false);
  assert.equal(harness.state.clientShellUpdate.has_update, false);
  assert.equal(harness.toasts.some(text => String(text).includes('发现客户端新版本')), false);

  // 真正有新版本时自动提醒同版本仅弹一次；手动检查仍正常提示。
  const fresh = makeBridgeHarness({ version: '1.0.0', latestVersion: '1.1.0' });
  const newToastCount = () => fresh.toasts.filter(text => String(text).includes('发现客户端新版本') && String(text).includes('1.1.0')).length;
  await fresh.api.requestShellUpdate(true);
  await fresh.api.requestShellUpdate(true);
  assert.equal(newToastCount(), 1, '同一会话同一新版本自动提醒只弹一次');
  assert.ok([...fresh.storage.keys()].some(key => key.includes('client_update_toast_seen')), '去重记录须写入 sessionStorage');
  await fresh.api.requestShellUpdate(false);
  assert.equal(newToastCount(), 2, '手动检查不受自动提醒去重影响');
  // 自动更新事件路径同样只弹一次。
  fresh.api.applyNativeUpdate({ latest_version: '1.1.0', has_update: true }, false);
  fresh.api.applyNativeUpdate({ latest_version: '1.1.0', has_update: true }, false);
  assert.equal(newToastCount(), 2, '自动更新事件不得重复弹同版本 Toast');

  // latest_version/current_version 分支：服务端 latest 高于 current 但本机已不低于 latest 时判定无更新。
  const latestStale = makeBridgeHarness({
    version: '1.3.0',
    response: { channel: 'stable', auto_notify: true, latest_version: '1.2.0', current_version: '1.0.0' }
  });
  latestStale.state.clientShellUpdatePhase = { phase: 'ready', text: '可更新' };
  latestStale.banner.hidden = false;
  latestStale.sideBtn.classList.add('is-update-available');
  await latestStale.api.requestShellUpdate(true);
  assert.equal(latestStale.state.clientShellUpdate.has_update, false, '本机高于 latest 时不得提示更新');
  assert.equal(latestStale.state.clientShellUpdatePhase, undefined, '须清除阶段状态');
  assert.equal(latestStale.banner.hidden, true, '须隐藏更新横幅');
  assert.equal(latestStale.sideBtn.classList.contains('is-update-available'), false, '须清除设置红点');
  assert.equal(latestStale.toasts.some(text => String(text).includes('发现客户端新版本')), false, '不得弹新版本 Toast');

  // 本机版本等于 latest 时同样判定无更新。
  const latestEqual = makeBridgeHarness({
    version: '1.2.0',
    response: { channel: 'stable', auto_notify: true, latest_version: '1.2.0', current_version: '1.0.0' }
  });
  await latestEqual.api.requestShellUpdate(true);
  assert.equal(latestEqual.state.clientShellUpdate.has_update, false, '本机等于 latest 时不得提示更新');
  assert.equal(latestEqual.toasts.some(text => String(text).includes('发现客户端新版本')), false);

  // 服务端 latest 高于 current 且确实高于本机时才判定有新版本并提示。
  const latestNewer = makeBridgeHarness({
    version: '1.0.0',
    response: { channel: 'stable', auto_notify: true, latest_version: '1.2.0', current_version: '1.0.0' }
  });
  await latestNewer.api.requestShellUpdate(true);
  assert.equal(latestNewer.state.clientShellUpdate.has_update, true, 'latest 真正高于本机时应判定有新版本');
  assert.equal(latestNewer.state.clientShellUpdate.version, '1.2.0');
  assert.equal(latestNewer.toasts.filter(text => String(text).includes('发现客户端新版本')).length, 1);

  // prepareLegacyShellUpdate：待安装目标不高于本机时直接收口，不调用原生准备接口。
  const legacyStale = makeBridgeHarness({ version: '1.2.0' });
  let legacyCheckCalls = 0;
  legacyStale.context.window.TailAINative.checkShellUpdate = async () => {
    legacyCheckCalls++;
    return { status: 'ready', latest_version: '1.2.0' };
  };
  legacyStale.state.clientShellUpdate = { has_update: true, version: '1.2.0' };
  legacyStale.state.clientShellUpdatePhase = { phase: 'ready', text: '可更新' };
  legacyStale.banner.hidden = false;
  legacyStale.sideBtn.classList.add('is-update-available');
  await legacyStale.api.prepareLegacyShellUpdate();
  assert.equal(legacyCheckCalls, 0, '本机已更新时不得调用原生准备更新接口');
  assert.equal(legacyStale.state.clientShellUpdate.has_update, false, '本机已更新时须判定无更新');
  assert.equal(legacyStale.state.clientShellUpdatePhase, undefined, '须清除阶段状态');
  assert.equal(legacyStale.banner.hidden, true, '须隐藏更新横幅');
  assert.equal(legacyStale.sideBtn.classList.contains('is-update-available'), false, '须清除设置红点');
  assert.equal(legacyStale.state.clientShellLegacyPreparing, undefined);
  assert.equal(legacyStale.state.clientShellAwaitingLegacyReady, false);

  // prepareLegacyShellUpdate：原生准备结果指向的版本不高于本机时同样收口，不进入兼容安装。
  const legacyReadyStale = makeBridgeHarness({ version: '1.2.0' });
  let readyCheckCalls = 0;
  legacyReadyStale.context.window.TailAINative.checkShellUpdate = async () => {
    readyCheckCalls++;
    return { status: 'ready', latest_version: '1.2.0' };
  };
  legacyReadyStale.state.clientShellUpdate = { has_update: true, version: '1.3.0' };
  legacyReadyStale.state.clientShellUpdatePhase = { phase: 'not-ready', text: '准备中' };
  legacyReadyStale.banner.hidden = false;
  await legacyReadyStale.api.prepareLegacyShellUpdate();
  assert.equal(readyCheckCalls, 1, '待安装目标高于本机时应进入原生准备流程');
  assert.equal(legacyReadyStale.state.clientShellUpdate.has_update, false, '准备结果不高于本机时须判定无更新');
  assert.equal(legacyReadyStale.state.clientShellUpdatePhase, undefined, '须清除阶段状态');
  assert.equal(legacyReadyStale.banner.hidden, true, '须隐藏更新横幅');
  assert.equal(legacyReadyStale.state.clientShellLegacyPreparing, false);
  assert.equal(legacyReadyStale.state.clientShellAwaitingLegacyReady, false);
  assert.equal(legacyReadyStale.state.clientShellLegacyReady, false);
}

async function testNativeShellNotifyDedupe() {
  const harness = makeBridgeHarness({ version: '1.0.0' });
  const { api } = harness;
  // 云端：sendNativeShellNotify 发出后 5 秒内同 threadId 的 turn_done 工作事件必须跳过。
  assert.equal(api.sendNativeShellNotify({ title: '任务已完成 · 云端', body: '摘要', scope: 'cloud', id: 'thread-1' }), true);
  assert.equal(harness.notifyPayloads.length, 1);
  assert.equal(api.notifyNativeWorkEvent({
    kind: 'turn_done', threadId: 'thread-1', title: '任务已完成 · 云端', body: '摘要', id: 'turn-done:thread-1:42'
  }), false, '云端同一 threadId 5 秒内不得双弹');
  assert.equal(harness.notifyPayloads.length, 1);

  // PC：识别 turn-done:pc: 前缀为 pc 作用域，与 pc 原生通知共享去重。
  assert.equal(api.sendNativeShellNotify({ title: '任务已完成 · 本机', body: '摘要', scope: 'pc', id: 'sid-1' }), true);
  assert.equal(harness.notifyPayloads.length, 2);
  assert.equal(api.notifyNativeWorkEvent({
    kind: 'turn_done', threadId: 'sid-1', title: '任务已完成 · 本机', body: '摘要', id: 'turn-done:pc:sid-1:9'
  }), false, 'PC 同一会话 5 秒内不得双弹');
  assert.equal(harness.notifyPayloads.length, 2);

  // 超过 5 秒后允许再次通知，避免长期吞掉真实后续事件。
  harness.nowRef.value += 6000;
  assert.equal(api.notifyNativeWorkEvent({
    kind: 'turn_done', threadId: 'thread-1', title: '任务已完成 · 云端', body: '摘要', id: 'turn-done:thread-1:43'
  }), true, '超过 5 秒后应允许重新通知');
  assert.equal(harness.notifyPayloads.length, 3);
}

// —— 网页 SW 更新协调器测试夹具 ——
class FakeElement {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.style = {};
    this.isConnected = false;
    this.listeners = {};
    this.dataset = {};
  }
  setAttribute(name, value) { this[name] = value; }
  append(...nodes) { nodes.forEach(node => this.appendChild(node)); }
  appendChild(node) { this.children.push(node); node.isConnected = true; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  remove() { this.isConnected = false; }
}

function makeUpdaterHarness(options = {}) {
  const storage = new Map(Object.entries(options.storage || {}));
  const elements = [];
  const intervals = [];
  const timeouts = [];
  const swHandlers = {};
  const docListeners = {};
  const events = { flushed: 0, reloaded: 0, hookShells: [], skipWaiting: 0, fetchCalls: [], metaRequests: 0 };
  const timers = {
    setTimeout(fn, delay) {
      const item = { fn, delay, done: false };
      timeouts.push(item);
      return item;
    },
    clearTimeout(item) { if (item) item.done = true; },
    fireDelay(delay) {
      for (const item of timeouts) {
        if (!item.done && item.delay === delay) { item.done = true; item.fn(); }
      }
    }
  };
  class FakeMessageChannel {
    constructor() {
      const port1 = { onmessage: null, close() {} };
      const port2 = { postMessage: data => { port1.onmessage?.({ data }); } };
      this.port1 = port1;
      this.port2 = port2;
    }
  }
  const docEl = { dataset: { shellKey: options.datasetShellKey || '' } };
  const body = new FakeElement('body');
  const settingsPanel = options.settingsOpen ? new FakeElement('div') : null;
  const document = {
    hidden: false,
    documentElement: docEl,
    body,
    createElement(tag) { const el = new FakeElement(tag); elements.push(el); return el; },
    querySelector(selector) {
      if (selector === '.sheet-panel.is-settings') return settingsPanel;
      if (options.scriptNode && selector.includes('app.js')) return options.scriptNode;
      if (options.cssNode && selector.includes('app.css')) return options.cssNode;
      return null;
    },
    addEventListener(type, fn) { docListeners[type] = fn; }
  };
  const elementsById = {
    promptInput: { value: options.promptValue || '' },
    sheetOverlay: { hidden: options.settingsOpen ? false : true }
  };
  const swListeners = {};
  const navigator = {
    serviceWorker: {
      controller: options.controller === undefined ? {} : options.controller,
      addEventListener(type, fn, opts) { (swListeners[type] ||= []).push({ fn, once: Boolean(opts && opts.once) }); },
      removeEventListener(type, fn) { swListeners[type] = (swListeners[type] || []).filter(item => item.fn !== fn); },
      getRegistration: async () => options.registration || null
    }
  };
  const dispatchControllerChange = () => {
    const list = (swListeners.controllerchange || []).slice();
    swListeners.controllerchange = (swListeners.controllerchange || []).filter(item => !item.once);
    list.forEach(item => item.fn());
  };
  const window = {
    location: { reload() { events.reloaded++; } },
    addEventListener() {}
  };
  const context = {
    window, document, navigator, state: options.state || { activeThread: { running: false } },
    sessionStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key)
    },
    $: id => elementsById[id] || null,
    flushReloadDraft() { events.flushed++; },
    hasUnsentAttachments() { return Boolean(options.unsentAttachments); },
    setInterval(fn, delay) { intervals.push({ fn, delay }); return intervals.length; },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    MessageChannel: FakeMessageChannel,
    URL, URLSearchParams, Promise, console, Math, JSON, Number, String, Boolean, Array, Object, Set, Map, WeakMap, WeakSet, Date,
    fetch: async (url, init) => {
      events.fetchCalls.push([url, init]);
      return { text: async () => options.swSource || "const SHELL = 'tailai-shell-cccccccccc';" };
    }
  };
  // 显式不注入 crypto，模拟 Tailscale HTTP 无 crypto.subtle 环境。
  if (options.withSubtle) {
    context.crypto = { subtle: { digest: async () => new ArrayBuffer(32) } };
    context.TextEncoder = class { encode(text) { return Buffer.from(String(text)); } };
  }
  const updaterText = loadModuleSource('static/src/90_events_init.js', 'tailai_sw_auto_reloaded_v1');
  const source = updaterText.includes('  function installSafeWebUpdater(initialRegistration)')
    ? betweenAny(updaterText, '  function installSafeWebUpdater(initialRegistration)', ['  // —— 跨会话零耗接力', '  function openHistoryMenuWithRelay(id)'])
    : updaterText;
  vm.createContext(context);
  vm.runInContext(source + '\nthis.install = installSafeWebUpdater;', context, { filename: 'static/src/90_events_init.js' });
  return {
    context, window, document, docEl, navigator, storage, elements, timeouts, timers, intervals,
    events, elementsById, dispatchControllerChange,
    install: context.install,
    visibleBar: () => elements.filter(el => el.isConnected && el.id === 'tailaiSwUpdateBar').at(-1)
  };
}

function makeSwWorker(options = {}) {
  const worker = {
    state: options.state || 'installed',
    shellKey: options.shellKey,
    posted: [],
    listeners: {},
    postMessage(msg, ports) {
      worker.posted.push(msg);
      if (msg.type === 'GET_SW_META') {
        if (options.respond) {
          options.respond(ports && ports[0]);
        }
      }
      if (msg.type === 'SKIP_WAITING' && options.onSkipWaiting) options.onSkipWaiting(worker);
    },
    addEventListener(type, fn) { worker.listeners[type] = fn; }
  };
  return worker;
}

async function flushMicrotasks() {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
}

async function testWebSameVersionNoCrypto() {
  const shellKey = 'tailai-shell-aabbccdde0';
  const harness = makeUpdaterHarness({
    datasetShellKey: shellKey,
    scriptNode: { getAttribute: () => '/static/app.js?v=11111111' },
    cssNode: { getAttribute: () => '/static/app.css?v=22222222' }
  });
  const worker = makeSwWorker({ shellKey });
  const reg = { waiting: worker, installing: null, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, update: async () => {} };
  harness.install(reg);
  await flushMicrotasks();
  assert.equal(harness.visibleBar(), undefined, '同版页面无 crypto 时不得弹更新条');
  assert.equal(worker.posted.filter(msg => msg.type === 'SKIP_WAITING').length, 1, '同版应静默发送 SKIP_WAITING');
  assert.equal(harness.storage.get('tailai_sw_applied_shell_v1'), shellKey, '须记录已接管 shell 版本');
}

async function testWebMetaTimeoutRecovery() {
  const harness = makeUpdaterHarness({
    datasetShellKey: 'tailai-shell-bbbbbbbbbb',
    swSource: "const SHELL = 'tailai-shell-cccccccccc';"
  });
  harness.window.__tailaiDisableAutoSwReload = true;
  harness.window.__tailaiSwMetaTimeoutMs = 60;
  let metaCount = 0;
  const worker = makeSwWorker({
    shellKey: undefined,
    respond: null,
    onSkipWaiting: harness.dispatchControllerChange
  });
  const originalPost = worker.postMessage;
  worker.postMessage = function (msg, ports) {
    if (msg.type === 'GET_SW_META') metaCount++;
    return originalPost.call(this, msg, ports);
  };
  const reg = { waiting: worker, installing: null, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, update: async () => {} };
  harness.install(reg);
  // 等待首轮 GET_SW_META 超时（1200ms 默认，覆盖为 60ms）后从 /sw.js 兜底恢复。
  await flushMicrotasks();
  assert.equal(metaCount, 1);
  harness.timers.fireDelay(60);
  await flushMicrotasks();
  assert.equal(harness.events.fetchCalls.length, 1, '超时后须请求 /sw.js 兜底');
  assert.equal(harness.events.fetchCalls[0][0], '/sw.js');
  assert.equal(harness.events.fetchCalls[0][1]?.cache, 'no-store');
  assert.ok(harness.visibleBar(), '异版且禁用自动刷新时应展示更新条');

  // 空结果不得缓存：元数据超时且 /sw.js 也无版本键时须删除缓存，下次重新请求并恢复。
  const emptyOpts = { datasetShellKey: 'tailai-shell-dddddddddd', swSource: 'const SHELL = "";' };
  const empty = makeUpdaterHarness(emptyOpts);
  empty.window.__tailaiDisableAutoSwReload = true;
  empty.window.__tailaiSwMetaTimeoutMs = 40;
  let emptyMetaCount = 0;
  const emptyWorker = makeSwWorker({ shellKey: undefined, respond: null });
  const emptyPost = emptyWorker.postMessage;
  emptyWorker.postMessage = function (msg, ports) {
    if (msg.type === 'GET_SW_META') emptyMetaCount++;
    return emptyPost.call(this, msg, ports);
  };
  const emptyReg = { waiting: emptyWorker, installing: null, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, update: async () => {} };
  emptyOpts.registration = emptyReg;
  empty.install(emptyReg);
  await flushMicrotasks();
  assert.equal(emptyMetaCount, 1);
  empty.timers.fireDelay(40);
  await flushMicrotasks();
  assert.equal(empty.events.fetchCalls.length, 1, '元数据超时后须兜底请求 /sw.js');
  emptyOpts.swSource = "const SHELL = 'tailai-shell-eeeeeeeeee';";
  // 通过轮询触发对同一 waiting worker 的再次检查，验证空结果未缓存。
  empty.intervals[0].fn();
  await flushMicrotasks();
  assert.equal(emptyMetaCount, 2, '空串结果不得缓存，须重新请求元数据');
  empty.timers.fireDelay(40);
  await flushMicrotasks();
  assert.equal(empty.events.fetchCalls.length, 2, '空串结果不得缓存，须重新从 /sw.js 恢复');
}

async function testWebAutoReloadAndLoopGuard() {
  const storage = new Map();
  const harness = makeUpdaterHarness({
    storage,
    datasetShellKey: 'tailai-shell-1111111111',
    state: { activeThread: { running: false } }
  });
  harness.window.__tailaiEnableAutoSwReload = true;
  harness.window.__tailaiAutoReloadHook = shell => harness.events.hookShells.push(shell);
  const worker = makeSwWorker({
    shellKey: 'tailai-shell-2222222222',
    onSkipWaiting: () => harness.dispatchControllerChange()
  });
  const reg = { waiting: worker, installing: null, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, update: async () => {} };
  harness.install(reg);
  await flushMicrotasks();
  assert.equal(harness.events.hookShells.length, 1, '异版空闲态应自动无损刷新一次');
  assert.equal(harness.events.hookShells[0], 'tailai-shell-2222222222');
  assert.equal(harness.events.flushed, 1, '自动刷新前须落盘草稿');
  assert.equal(worker.posted.filter(msg => msg.type === 'SKIP_WAITING').length, 1);
  assert.equal(harness.storage.get('tailai_sw_auto_reloaded_v1'), 'tailai-shell-2222222222');
  assert.ok(Number(harness.storage.get('tailai_sw_cooldown_until_v1')) > Date.now(), '自动刷新须写入冷却窗口');
  assert.equal(harness.visibleBar(), undefined, '自动刷新路径不得弹更新条');

  // 防循环：同版本再次出现时不得再次触发自动刷新或 SKIP_WAITING。
  const second = makeSwWorker({ shellKey: 'tailai-shell-2222222222', onSkipWaiting: () => harness.dispatchControllerChange() });
  reg.waiting = second;
  harness.window.__tailaiWatchSafeWebUpdater(reg);
  await flushMicrotasks();
  assert.equal(harness.events.hookShells.length, 1, '同版本不得二次自动刷新');
  assert.equal(second.posted.filter(msg => msg.type === 'SKIP_WAITING').length, 0, '同版本不得再次静默跳过');
}

async function testWebDraftBlocksAutoReload() {
  const harness = makeUpdaterHarness({
    datasetShellKey: 'tailai-shell-1111111111',
    promptValue: '尚未发送的草稿',
    state: { activeThread: { running: false } }
  });
  harness.window.__tailaiEnableAutoSwReload = true;
  harness.window.__tailaiAutoReloadHook = shell => harness.events.hookShells.push(shell);
  const worker = makeSwWorker({
    shellKey: 'tailai-shell-3333333333',
    onSkipWaiting: () => harness.dispatchControllerChange()
  });
  const reg = { waiting: worker, installing: null, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, update: async () => {} };
  harness.install(reg);
  await flushMicrotasks();
  assert.equal(harness.events.hookShells.length, 0, '有草稿时不得强制自动刷新');
  assert.equal(worker.posted.filter(msg => msg.type === 'SKIP_WAITING').length, 0);
  assert.ok(harness.visibleBar(), '有草稿时应展示更新提示条');
  assert.equal(harness.storage.get('tailai_sw_auto_reloaded_v1'), undefined);

  // 有未发附件时同样只展示提示条，不自动刷新。
  const attach = makeUpdaterHarness({
    datasetShellKey: 'tailai-shell-1111111111',
    unsentAttachments: true,
    state: { activeThread: { running: false } }
  });
  attach.window.__tailaiEnableAutoSwReload = true;
  attach.window.__tailaiAutoReloadHook = shell => attach.events.hookShells.push(shell);
  const worker2 = makeSwWorker({ shellKey: 'tailai-shell-4444444444' });
  const reg2 = { waiting: worker2, installing: null, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, update: async () => {} };
  attach.install(reg2);
  await flushMicrotasks();
  assert.equal(attach.events.hookShells.length, 0, '有未发附件时不得强制自动刷新');
  assert.ok(attach.visibleBar(), '有未发附件时应展示更新提示条');
}

async function testWebRunningFlowsBlockAutoReload() {
  const cases = [
    { name: '本机会话运行中', state: { activeThread: null, activePcSession: { running: true } } },
    { name: '流式消息输出中', state: { activeThread: { running: false }, messages: [{ id: 'm1', status: 'streaming' }] } },
    { name: '会话压缩中', state: { activeThread: { running: false, compacting: true } } },
    { name: '压缩线程集合命中', state: { activeThread: { running: false }, activeThreadId: 't1', compactingThreads: new Set(['t1']) } }
  ];
  for (const item of cases) {
    const harness = makeUpdaterHarness({
      datasetShellKey: 'tailai-shell-1111111111',
      state: item.state
    });
    harness.window.__tailaiEnableAutoSwReload = true;
    harness.window.__tailaiAutoReloadHook = shell => harness.events.hookShells.push(shell);
    const worker = makeSwWorker({ shellKey: 'tailai-shell-5555555555' });
    const reg = { waiting: worker, installing: null, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, update: async () => {} };
    harness.install(reg);
    await flushMicrotasks();
    assert.equal(harness.events.hookShells.length, 0, item.name + '时不得自动刷新');
    assert.equal(harness.events.flushed, 0, item.name + '时不得触发草稿落盘');
    assert.equal(worker.posted.filter(msg => msg.type === 'SKIP_WAITING').length, 0, item.name + '时不得发送 SKIP_WAITING');
    assert.equal(harness.storage.get('tailai_sw_auto_reloaded_v1'), undefined, item.name + '时不得写入自动刷新记录');
    assert.ok(harness.visibleBar(), item.name + '时应回退展示更新条');
  }
}

async function testBuildShellKeyInjection() {
  const moduleUrl = pathToFileURL(path.join(root, 'scripts/build_app_js.mjs')).href;
  const { applyHtmlShellKey } = await import(moduleUrl);
  const inserted = applyHtmlShellKey('<html lang="zh-CN" data-theme="light"><body></body></html>', '1234567890');
  assert.match(inserted, /<html lang="zh-CN" data-theme="light" data-shell-key="tailai-shell-1234567890">/);
  const replaced = applyHtmlShellKey('<html data-shell-key="tailai-shell-oldoldold" lang="zh-CN">', 'abcdef1234');
  assert.equal((replaced.match(/data-shell-key=/g) || []).length, 1, '已有属性必须替换而非重复插入');
  assert.match(replaced, /data-shell-key="tailai-shell-abcdef1234"/);
  assert.doesNotMatch(replaced, /oldoldold/);
  const source = readSrc('scripts/build_app_js.mjs');
  assert.match(source, /export function applyHtmlShellKey\(html, swHash\)/);
  assert.match(source, /applyHtmlShellKey\(htmlOrig, swHash\)/, '生成 htmlNext 时必须注入 data-shell-key');
  assert.match(source, /data-shell-key/, '--check 模式通过 htmlNext 与 htmlOrig 比较同步校验该属性');
}

(async () => {
  await testVersionAndToastDedupe();
  await testNativeShellNotifyDedupe();
  await testWebSameVersionNoCrypto();
  await testWebMetaTimeoutRecovery();
  await testWebAutoReloadAndLoopGuard();
  await testWebDraftBlocksAutoReload();
  await testWebRunningFlowsBlockAutoReload();
  await testBuildShellKeyInjection();
  console.log('通过｜原生版本语义比较、已更新版本清零横幅红点与自动 Toast 同版本去重');
  console.log('通过｜原生桌面壳 sendNativeShellNotify 与工作事件 5 秒共享去重');
  console.log('通过｜无 crypto 同版静默接管、SW 元数据超时兜底 /sw.js 且不缓存空串');
  console.log('通过｜异版空闲自动无损刷新防循环、草稿/未发附件/运行流时展示更新条');
  console.log('通过｜requestShellUpdate latest/current 与 prepareLegacyShellUpdate 本机已更新分支拦截');
  console.log('通过｜build_app_js.mjs data-shell-key 注入与替换规则');
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
