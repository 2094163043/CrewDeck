'use strict';

// 91 跨会话零耗接力与提醒设置的前端契约测试：Node 沙盒（DOM 桩 + mock fetch），不依赖浏览器。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../static/src/91_wait_relay.js'), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));

class FakeClassList {
  constructor(owner) {
    this.owner = owner;
    this.names = new Set();
  }
  add(...names) {
    names.filter(Boolean).forEach((name) => this.names.add(name));
    this.sync();
  }
  remove(...names) {
    names.forEach((name) => this.names.delete(name));
    this.sync();
  }
  contains(name) { return this.names.has(name); }
  toggle(name, force) {
    const on = force === undefined ? !this.names.has(name) : Boolean(force);
    if (on) this.names.add(name);
    else this.names.delete(name);
    this.sync();
    return on;
  }
  sync() { this.owner._className = Array.from(this.names).join(' '); }
}

class FakeEvent {
  constructor(type, options = {}) {
    this.type = type;
    this.bubbles = Boolean(options.bubbles);
    this.cancelable = Boolean(options.cancelable);
    this.defaultPrevented = false;
    this.cancelBubble = false;
    this.key = options.key || '';
    this.keyCode = options.keyCode || 0;
    this.isComposing = Boolean(options.isComposing);
    this.shiftKey = Boolean(options.shiftKey);
    this.ctrlKey = Boolean(options.ctrlKey);
    this.metaKey = Boolean(options.metaKey);
    this.altKey = Boolean(options.altKey);
    this.repeat = Boolean(options.repeat);
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation() { this.cancelBubble = true; }
  stopImmediatePropagation() { this.cancelBubble = true; }
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.nodeType = 1;
    this.ownerDocument = ownerDocument || null;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.dataset = {};
    this.listeners = new Map();
    this.style = {};
    this._className = '';
    this._text = '';
    this.id = '';
    this.value = '';
    this.type = '';
    this.placeholder = '';
    this.hidden = false;
    this.disabled = false;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.classList = new FakeClassList(this);
  }
  get className() { return this._className; }
  set className(value) {
    this._className = String(value || '');
    this.classList.names = new Set(this._className.split(/\s+/).filter(Boolean));
  }
  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    this.children.forEach((child) => { child.parentNode = null; });
    this.children = [];
    this._text = String(value == null ? '' : value);
  }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  appendChild(node) {
    if (!node) return node;
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.children.push(node);
    return node;
  }
  insertBefore(node, reference) {
    if (!node) return node;
    if (node.parentNode) node.parentNode.removeChild(node);
    if (!reference) return this.appendChild(node);
    const index = this.children.indexOf(reference);
    if (index < 0) return this.appendChild(node);
    node.parentNode = this;
    this.children.splice(index, 0, node);
    return node;
  }
  replaceChildren(...nodes) {
    this.children.forEach((child) => { child.parentNode = null; });
    this.children = [];
    nodes.forEach((node) => this.appendChild(node));
  }
  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) {
      this.children.splice(index, 1);
      node.parentNode = null;
    }
    return node;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = value;
  }
  getAttribute(name) {
    if (Object.prototype.hasOwnProperty.call(this.attributes, name)) return this.attributes[name];
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    return null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
    if (name === 'id') this.id = '';
    if (name === 'class') this.className = '';
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    event.currentTarget = this;
    const listeners = this.listeners.get(event.type) || [];
    listeners.slice().forEach((listener) => listener.call(this, event));
    if (event.bubbles && !event.cancelBubble && this.parentNode) return this.parentNode.dispatchEvent(event);
    return !event.defaultPrevented;
  }
  click() {
    if (this.disabled) return false;
    return this.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
  }
  matches(selector) {
    return String(selector).split(',').some((part) => this.matchesSimple(part.trim()));
  }
  matchesSimple(selector) {
    if (!selector) return false;
    let rest = selector;
    const attributes = Array.from(rest.matchAll(/\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\]/g));
    for (const match of attributes) {
      const name = match[1].trim();
      const actual = this.getAttribute(name);
      if (actual == null) return false;
      if (match[2] != null && actual !== match[2]) return false;
      if (match[3] != null && actual !== match[3]) return false;
      if (match[4] != null && actual !== match[4].trim()) return false;
    }
    rest = rest.replace(/\[[^\]]+\]/g, '');
    const tag = rest.match(/^[a-zA-Z][\w-]*/);
    if (tag && this.tagName !== tag[0].toUpperCase()) return false;
    rest = rest.replace(/^[a-zA-Z][\w-]*/, '');
    const id = rest.match(/#([\w-]+)/);
    if (id && this.id !== id[1]) return false;
    rest = rest.replace(/#[\w-]+/g, '');
    const classes = Array.from(rest.matchAll(/\.([\w-]+)/g)).map((match) => match[1]);
    if (classes.some((name) => !this.classList.contains(name))) return false;
    rest = rest.replace(/\.[\w-]+/g, '').trim();
    return !rest;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      node.children.forEach((child) => {
        if (child.nodeType !== 1) return;
        if (child.matches(selector)) found.push(child);
        walk(child);
      });
    };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

class FakeWindow {
  constructor(document) {
    this.document = document;
    this.listeners = new Map();
    this.console = console;
    this.setTimeout = setTimeout;
    this.clearTimeout = clearTimeout;
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    event.currentTarget = this;
    const listeners = this.listeners.get(event.type) || [];
    listeners.slice().forEach((listener) => listener.call(this, event));
    return !event.defaultPrevented;
  }
}

class FakeDocument {
  constructor() {
    this.documentElement = new FakeElement('html', this);
    this.head = new FakeElement('head', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.listeners = new Map();
    this.activeElement = this.body;
  }
  createElement(tag) { return new FakeElement(tag, this); }
  getElementById(id) { return this.documentElement.querySelector('#' + id); }
  querySelector(selector) { return this.documentElement.querySelector(selector); }
  querySelectorAll(selector) { return this.documentElement.querySelectorAll(selector); }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    event.currentTarget = this;
    const listeners = this.listeners.get(event.type) || [];
    listeners.slice().forEach((listener) => listener.call(this, event));
    return !event.defaultPrevented;
  }
}

// ===== mock fetch / apiFetch 桩：记录 (path, opts) 并按 responder 返回 Response 形态 =====
function jsonReply(data, status = 200) {
  return { ok: status < 400, status, json: async () => data };
}

function boot() {
  const document = new FakeDocument();
  const window = new FakeWindow(document);
  const calls = [];      // 全部网络请求：{path, method, body}
  const toasts = [];     // hooks.onToast 收到的提示
  let responder = null;  // (path, opts) => Response 形态 / Error / Promise

  const apiFetch = async (url, opts = {}) => {
    const method = String(opts.method || 'GET').toUpperCase();
    let body = null;
    if (opts.body) {
      try { body = JSON.parse(opts.body); } catch (_) { body = opts.body; }
    }
    calls.push({ path: url, method, body });
    if (!responder) return jsonReply({ ok: true });
    const result = responder(url, { ...opts, method });
    if (result instanceof Error) throw result;
    return result;
  };

  const sandbox = { window, document, console, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  sandbox.apiFetch = apiFetch; // 模块 resolveFetch 优先命中 bundle 作用域的 apiFetch
  // sessionStorage 桩：验证折叠态持久化读写，Map 实现，隐私模式降级路径不在此覆盖。
  const sessionStore = new Map();
  sandbox.sessionStorage = {
    getItem: (key) => (sessionStore.has(key) ? sessionStore.get(key) : null),
    setItem: (key, value) => sessionStore.set(String(key), String(value)),
    removeItem: (key) => sessionStore.delete(key),
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: '91_wait_relay.js' });
  const api = window.TailAIWaitRelay;
  assert.ok(api && api.__waitRelayReady, '模块必须自动挂载 window.TailAIWaitRelay');

  const hooks = {
    onToast(text, kind) { toasts.push({ text, kind }); },
    onRefresh() { calls.push({ path: '__hook:onRefresh', method: 'HOOK', body: null }); },
  };
  return {
    api, sandbox, document, window, calls, toasts, hooks, sessionStore,
    setResponder(fn) { responder = fn; },
  };
}

function typeInto(node, value) {
  node.value = value;
  node.dispatchEvent(new FakeEvent('input', { bubbles: true }));
}

// ===== 样式注入与契约 =====
async function testApiMountAndStyleContract() {
  const app = boot();
  const { api, document } = app;
  api.ensureStyles();
  api.ensureStyles();
  const styles = document.querySelectorAll('#wr-relay-style');
  assert.equal(styles.length, 1, 'ensureStyles 必须幂等，只注入一份样式');
  const css = styles[0].textContent;

  // 无大面积毛玻璃：全模块禁用 backdrop-filter（样式正文不得出现任何有效声明）。
  assert.doesNotMatch(css, /backdrop-filter/i, '不得使用 backdrop-filter');
  // 无硬编码深色阴影：阴影必须全部来自 app.css 双主题四级阴影变量。
  assert.doesNotMatch(css, /rgba\(15,\s*23,\s*42/, '不得硬编码 rgba(15,23,42,…) 深色阴影');
  assert.doesNotMatch(css, /box-shadow:\s*0[^;]*rgba\(/i, '阴影不得内联 rgba 色值');
  // 暗色弹窗遮罩必须切换为深色主题底变量，不能沿用浅色 --ink。
  assert.match(css, /:root\[data-theme="dark"\]\s+\.wr-mask\{[^}]*background:\s*color-mix\(in srgb,var\(--bg\)\s+78%,transparent\)/,
    '暗色主题遮罩必须使用 --bg 深色变量');
  // 侧栏徽标内部文字独立收缩，长标题在圆角内边距内单行省略。
  assert.match(css, /\.wr-badge-text\{[^}]*min-width:\s*0[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis[^}]*white-space:\s*nowrap/,
    '侧栏徽标内部文字必须支持单行省略且可收缩');
  // 候选卡片次行摘要固定单行，避免 320px 窄屏折出第三行孤字。
  assert.match(css, /\.wr-pick-summary\{[^}]*display:\s*block[^}]*min-width:\s*0[^}]*white-space:\s*nowrap[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis/,
    '候选卡片次行摘要必须严格单行省略');
  // 主题变量：明暗双主题共用应用变量并带兜底色。
  ['--surface', '--surface-soft', '--line', '--ink', '--ink-2', '--ink-3', '--accent', '--ok', '--err', '--warn']
    .forEach((name) => assert.ok(css.includes(name), '缺少主题变量 ' + name));
  // 弹窗为 fixed 弹层，手机窄屏切底部贴边抽屉。
  assert.match(css, /position:\s*fixed/);
  assert.match(css, /@media\s*\(max-width:\s*768px\)/);
  const mobileBlock = css.match(/@media\s*\(max-width:\s*768px\)\{[\s\S]*?\n\}/);
  assert.ok(mobileBlock, '必须存在 768px 手机断点样式块');
  assert.match(mobileBlock[0], /font-size:\s*16px/, '手机端输入字号必须 16px 防 iOS 放大');
  // 按钮触控高度与横向防溢出。
  assert.match(css, /min-height:\s*40px/);
  assert.match(css, /overflow-x:\s*hidden/);
  assert.match(css, /overflow-wrap:anywhere/);
  // 减少动态效果降级：prefers-reduced-motion 下关闭全部过渡与动画。
  assert.match(css, /prefers-reduced-motion/);
  // 纯 GPU 动效：关键帧只允许 opacity/transform 两个可合成属性。
  const keyframes = css.match(/@keyframes\s+[\w-]+\{[\s\S]*?\}\}/g) || [];
  for (const frame of keyframes) {
    assert.doesNotMatch(frame, /\b(width|height|top|left|right|bottom|margin|padding|box-shadow|border)\s*:/, '关键帧只能使用 opacity/transform 纯 GPU 属性');
  }
  // 候选双行卡片：状态/耗时胶囊与进度计数必须等宽数字，避免跳动。
  assert.match(css, /\.wr-cand-status\{[^}]*font-variant-numeric:tabular-nums/, '候选状态胶囊必须 tabular-nums');
  assert.match(css, /\.wr-wait-count\{[^}]*font-variant-numeric:tabular-nums/, '横条进度计数必须 tabular-nums');
  // 零原生 select：源码与运行时 DOM 都不允许出现。
  assert.ok(!SOURCE.includes('<select'), '源码不得使用原生 select');
  assert.equal(document.querySelectorAll('select').length, 0);
}

// ===== 侧栏徽标：单路 / 多路 =====
async function testSidebarBadgeSingleAndMulti() {
  const app = boot();
  const { api } = app;
  assert.equal(api.renderSidebarBadge(null), '');
  assert.equal(api.renderSidebarBadge({ id: 't0' }), '', '无等待接力无推送时不应渲染任何徽标');

  const single = api.renderSidebarBadge({
    id: 't1',
    waiting_relay: {
      relay_id: 'r1', status: 'waiting', watch_thread_ids: ['u1'],
      completed_ids: [], failed_ids: [], titles: { u1: '修复登录' },
    },
  });
  assert.match(single, /^<span class="wr-badge" /);
  assert.match(single, /<span class="wr-badge-text">等 修复登录<\/span>/,
    '等待徽标内部必须有可省略的文案节点，且整体文案口径不变');
  assert.match(single, /等 修复登录/);
  assert.doesNotMatch(single, /is-blocked/);
  assert.ok(!single.includes('u1<'), '原始 id 不得泄漏到展示层');

  const multi = api.renderSidebarBadge({
    id: 't2',
    waiting_relay: {
      relay_id: 'r2', status: 'waiting',
      watch_thread_ids: ['u1', 'u2', 'u3'],
      completed_ids: ['u1'], failed_ids: [],
      titles: { u1: '探索方案', u2: '实现登录', u3: '压测接口' },
    },
  });
  assert.match(multi, /等 3 路完成（1\/3）/, '多路必须显示总路与完成进度');
}

// ===== 侧栏徽标：阻塞态与跑完推我铃铛 =====
async function testSidebarBadgeBlockedAndBell() {
  const app = boot();
  const { api } = app;
  const blocked = api.renderSidebarBadge({
    id: 't3',
    waiting_relay: {
      relay_id: 'r3', status: 'blocked', watch_thread_ids: ['u1', 'u2'],
      completed_ids: ['u1'], failed_ids: ['u2'],
    },
  });
  assert.match(blocked, /is-blocked/);
  assert.match(blocked, /<span class="wr-badge-text">接力受阻<\/span>/,
    '受阻徽标内部同样必须使用可省略文案节点');
  assert.match(blocked, /接力受阻/);

  const bell = api.renderSidebarBadge({ id: 't4', push_when_done: true });
  assert.ok(bell.includes('<svg'), '跑完推我必须渲染单色线性铃铛 SVG');
  assert.ok(bell.includes('wr-bell'));
  assert.ok(bell.includes('stroke="currentColor"'), '铃铛必须跟随主题色而非彩色 Emoji');
  assert.doesNotMatch(bell, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, '禁用彩色 Emoji');

  const both = api.renderSidebarBadge({
    id: 't5',
    push_when_done: true,
    waiting_relay: { relay_id: 'r5', status: 'waiting', watch_thread_ids: ['u1'], completed_ids: [], titles: { u1: '编译全仓' } },
  });
  assert.match(both, /等 编译全仓/);
  assert.ok(both.includes('wr-bell-wrap'), '等待与推送徽标可以并存');

  // reminder 子对象形态也能识别推送开关。
  const nested = api.renderSidebarBadge({ id: 't6', reminder: { push_when_done: true } });
  assert.ok(nested.includes('wr-bell'));
}

// ===== 侧栏徽标：XSS 转义 =====
async function testSidebarBadgeXssEscape() {
  const app = boot();
  const { api } = app;
  const evilId = 'u<img src=x onerror=alert(1)>';
  // 场景一：标题为脚本注入 → 必须整体转义输出。
  const scriptHtml = api.renderSidebarBadge({
    id: 'victim',
    waiting_relay: {
      relay_id: 'rx', status: 'waiting', watch_thread_ids: [evilId],
      completed_ids: [], titles: { [evilId]: '<script>alert(1)</script>' },
    },
  });
  assert.ok(!scriptHtml.includes('<script'), '脚本标签必须转义');
  assert.ok(!scriptHtml.includes('<img'), 'img 注入必须转义');
  assert.ok(!scriptHtml.includes('onerror='), '事件属性不得原样输出');
  assert.match(scriptHtml, /&lt;script&gt;/, '必须输出转义后的实体');
  assert.match(scriptHtml, /^<span class="wr-badge"/, '输出必须是受控标签开头');

  // 场景二：标题为 img 注入 → 同样只能出现实体形式。
  const imgHtml = api.renderSidebarBadge({
    id: 'victim',
    waiting_relay: {
      relay_id: 'rx', status: 'waiting', watch_thread_ids: [evilId],
      completed_ids: [], titles: { [evilId]: '<img src=x onerror=alert(1)>' },
    },
  });
  assert.ok(!imgHtml.includes('<img'), 'img 注入必须转义');
  assert.ok(!imgHtml.includes('<script'), '不得出现原始脚本标签');
  assert.match(imgHtml, /&lt;img src=x onerror=alert\(1\)&gt;/, '标题实体转义');
}

// ===== 等待横条：渲染与幂等 =====
async function testWaitingBannerRenderAndIdempotent() {
  const app = boot();
  const { api, document, calls, toasts } = app;
  const container = document.createElement('div');
  container.appendChild(document.createElement('p'));
  document.body.appendChild(container);
  const anchor = container.children[0];

  const thread = {
    id: 'd1',
    waiting_relay: {
      relay_id: 'r1', status: 'waiting', trigger_on: 'done',
      watch_thread_ids: ['u1', 'u2'], completed_ids: ['u1'], failed_ids: [],
      prompt_preview: '汇总两路结果并输出报告',
      titles: { u1: '探索方案', u2: '实现登录' },
    },
  };
  const hooks = {
    ...app.hooks,
    getThreads: () => [{ id: 'u2', running: true }],
  };
  const first = api.renderWaitingBanner(container, thread, hooks);
  assert.equal(first, true, '有等待接力时必须返回 true');
  const banner = container.querySelector('.wr-wait-banner');
  assert.ok(banner, '必须渲染横条');
  assert.equal(banner.parentNode, container);
  assert.equal(container.children[0], banner, '横条必须插到容器最前面且不破坏既有 DOM');
  assert.equal(container.children[1], anchor);

  assert.match(banner.textContent, /正在零耗等待以下会话结束（等待期间不消耗额度）/);
  assert.match(banner.textContent, /探索方案/);
  assert.match(banner.textContent, /实现登录/);
  assert.match(banner.textContent, /待发指令：/);
  assert.match(banner.textContent, /汇总两路结果并输出报告/);
  assert.equal(banner.querySelectorAll('.wr-pill.is-done').length, 1, '已完成上游必须有绿色胶囊');
  assert.equal(banner.querySelectorAll('.wr-pill.is-run').length, 1, '运行中上游必须有蓝色胶囊');
  assert.match(banner.querySelector('.wr-wait-count').textContent, /1 \/ 2/);
  ['edit', 'trigger', 'cancel'].forEach((action) => {
    const btn = banner.querySelectorAll('[data-wr-action="' + action + '"]')[0];
    assert.ok(btn, '缺少按钮 ' + action);
    assert.equal(btn.disabled, false);
  });
  assert.match(banner.querySelectorAll('[data-wr-action="trigger"]')[0].textContent, /立即开始/);
  assert.equal(banner.querySelectorAll('[data-wr-action="cancel"]')[0].textContent, '取消');
  assert.equal(calls.filter((call) => call.method === 'HOOK').length, 0, '纯渲染不得触发刷新');

  // 幂等：同数据重复渲染只保留一个横条，节点身份不变。
  const second = api.renderWaitingBanner(container, { ...thread }, hooks);
  assert.equal(second, true);
  const banners = container.querySelectorAll('.wr-wait-banner');
  assert.equal(banners.length, 1, '重复渲染不得叠加横条');
  assert.equal(banners[0], banner, '幂等渲染必须复用同一节点');

  // 数据变化时内容重建但节点仍复用。
  const advanced = JSON.parse(JSON.stringify(thread));
  advanced.waiting_relay.completed_ids = ['u1', 'u2'];
  api.renderWaitingBanner(container, advanced, { ...hooks, getThreads: () => [{ id: 'u1', last_status: 'done' }, { id: 'u2', last_status: 'done' }] });
  assert.equal(container.querySelectorAll('.wr-wait-banner').length, 1);
  assert.match(container.querySelector('.wr-wait-count').textContent, /2 \/ 2/, '上游全部完成后进度必须更新');
  assert.equal(container.querySelector('.wr-wait-banner'), banner);
  assert.equal(toasts.length, 0, '渲染路径不应弹提示');
}

// ===== 等待横条：上游续聊后实时运行态压过陈旧完成/失败登记 =====
async function testWaitingBannerUpstreamRerunPriority() {
  const app = boot();
  const { api, document } = app;
  const container = document.createElement('div');
  document.body.appendChild(container);
  let upstreams = [
    { id: 'u1', last_status: 'done' },
    { id: 'u2', last_status: 'done' },
  ];
  const hooks = { ...app.hooks, getThreads: () => upstreams };
  const thread = {
    id: 'd1', waiting_relay: {
      relay_id: 'r1', status: 'waiting', watch_thread_ids: ['u1', 'u2'],
      completed_ids: ['u1', 'u2'], failed_ids: ['u2'], prompt_preview: '继续汇总',
    },
  };
  assert.equal(api.renderWaitingBanner(container, thread, hooks), true);
  assert.match(container.querySelector('.wr-wait-count').textContent, /已完成 1 \/ 2/);
  assert.equal(container.querySelectorAll('.wr-pill.is-fail').length, 1, '非运行态失败登记优先于完成登记');
  assert.equal(container.querySelectorAll('.wr-pill.is-done').length, 1, '失败上游不计入完成数');

  // u1 重新开始跑且服务端进度尚未回退：运行中优先于 completed/failed，并立即重绘。
  upstreams = [{ id: 'u1', running: true, last_status: 'running' }, { id: 'u2', last_status: 'done' }];
  assert.equal(api.renderWaitingBanner(container, thread, hooks), true);
  const banner = container.querySelector('.wr-wait-banner');
  assert.equal(banner.querySelectorAll('.wr-pill.is-run').length, 1);
  assert.equal(banner.querySelectorAll('.wr-pill.is-fail').length, 1);
  assert.equal(banner.querySelectorAll('.wr-pill.is-done').length, 0);
  assert.match(banner.querySelector('.wr-wait-count').textContent, /已完成 0 \/ 2/);
  assert.match(banner.querySelector('.wr-wait-title').getAttribute('data-wr-title-mini'), /等待 0\/2 路完成/);

  // 失败登记清除且两路都完成时，才计入 2/2。
  thread.waiting_relay.failed_ids = [];
  upstreams = [{ id: 'u1', last_status: 'done' }, { id: 'u2', last_status: 'done' }];
  assert.equal(api.renderWaitingBanner(container, thread, hooks), true);
  assert.match(container.querySelector('.wr-wait-count').textContent, /已完成 2 \/ 2/);

  // 仅 last_status=running 也应优先于完成登记，且 lookupThread 查询链路有效。
  upstreams = [{ id: 'u1', last_status: 'running' }];
  assert.equal(api.renderWaitingBanner(container, thread, { ...hooks, lookupThread: (id) => upstreams.find((item) => item.id === id) }), true);
  assert.equal(container.querySelectorAll('.wr-pill.is-run').length, 1);
  assert.match(container.querySelector('.wr-wait-count').textContent, /已完成 1 \/ 2/);
}

// ===== 等待横条：立即触发 trigger-now =====
async function testWaitingBannerTriggerNow() {
  const app = boot();
  const { api, document, calls, toasts, hooks } = app;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const thread = {
    id: 'd1',
    waiting_relay: {
      relay_id: 'r1', status: 'waiting', watch_thread_ids: ['u1'],
      completed_ids: [], failed_ids: [], titles: { u1: '长任务' },
    },
  };
  api.renderWaitingBanner(container, thread, { ...hooks });
  const banner = container.querySelector('.wr-wait-banner');

  // 触发中禁止重复点击。
  let release;
  app.setResponder(() => new Promise((resolve) => { release = resolve; }));
  const triggerBtn = banner.querySelector('[data-wr-action="trigger"]');
  triggerBtn.click();
  assert.equal(triggerBtn.disabled, true, '触发中必须禁用按钮');
  assert.equal(calls.filter((call) => call.path === '/api/threads/d1/relays/r1/trigger-now').length, 1, '第一次点击应立即发出请求');
  triggerBtn.click();
  banner.querySelector('[data-wr-action="cancel"]').click();
  banner.querySelector('[data-wr-action="edit"]').click();
  assert.equal(calls.filter((call) => call.path === '/api/threads/d1/relays/r1/trigger-now').length, 1, '防重：进行中只能发出一次');
  assert.equal(calls.filter((call) => call.method === 'HOOK').length, 0, '进行中不得回调刷新');
  release(jsonReply({ ok: true, relay: { id: 'r1', status: 'triggered' } }));
  await flush();
  assert.deepEqual(
    calls.find((call) => call.path === '/api/threads/d1/relays/r1/trigger-now'),
    { path: '/api/threads/d1/relays/r1/trigger-now', method: 'POST', body: null },
  );
  assert.equal(container.querySelector('.wr-wait-banner'), null, '触发成功后横条应移除');
  assert.match(toasts.at(-1).text, /立即触发/);
  assert.ok(calls.some((call) => call.path === '__hook:onRefresh'), '成功后必须回调刷新');
}

// ===== 等待横条：触发失败回显与取消等待 DELETE =====
async function testWaitingBannerTriggerFailureAndCancel() {
  const app = boot();
  const { api, document, calls, toasts, hooks } = app;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const thread = {
    id: 'd1',
    waiting_relay: {
      relay_id: 'r1', status: 'waiting', watch_thread_ids: ['u1'],
      completed_ids: [], failed_ids: [], titles: { u1: '长任务' },
    },
  };
  api.renderWaitingBanner(container, thread, { ...hooks });
  const banner = container.querySelector('.wr-wait-banner');

  app.setResponder(() => jsonReply({ detail: '接力引擎服务尚未配置' }, 503));
  banner.querySelector('[data-wr-action="trigger"]').click();
  await flush();
  const feedback = banner.querySelector('.wr-wait-feedback');
  assert.equal(feedback.hidden, false, '失败必须回显错误');
  assert.match(feedback.textContent, /触发失败/);
  assert.match(feedback.textContent, /接力引擎服务尚未配置/);
  assert.equal(banner.querySelector('[data-wr-action="trigger"]').disabled, false, '失败后按钮必须恢复可用');

  // 取消等待走 DELETE。
  app.setResponder(() => jsonReply({ ok: true, relay: { id: 'r1', status: 'cancelled' } }));
  banner.querySelector('[data-wr-action="cancel"]').click();
  await flush();
  assert.deepEqual(
    calls.find((call) => call.path === '/api/threads/d1/relays/r1'),
    { path: '/api/threads/d1/relays/r1', method: 'DELETE', body: null },
  );
  assert.equal(container.querySelector('.wr-wait-banner'), null, '取消成功后横条应移除');
  assert.match(toasts.at(-1).text, /已取消等待/);
}

// ===== 等待横条：编辑回调、清理与阻塞态文案 =====
async function testWaitingBannerEditHookAndCleanup() {
  const app = boot();
  const { api, document, hooks } = app;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const thread = {
    id: 'd1',
    waiting_relay: {
      relay_id: 'r1', status: 'waiting', watch_thread_ids: ['u1', 'u2'],
      completed_ids: [], failed_ids: [], prompt_preview: '旧指令',
    },
  };
  let edited = null;
  api.renderWaitingBanner(container, thread, { ...hooks, onEditRelay(relay, t) { edited = { relay, t }; } });
  container.querySelector('[data-wr-action="edit"]').click();
  assert.ok(edited, '编辑按钮必须回调 onEditRelay');
  assert.equal(edited.relay.id, 'r1');
  assert.equal(edited.relay.target_thread_id, 'd1', '横条会话即目标会话');
  assert.equal(edited.t.id, 'd1');

  // 无等待接力时清理横条并返回 false。
  assert.equal(api.renderWaitingBanner(container, { id: 'd1' }, hooks), false);
  assert.equal(container.querySelector('.wr-wait-banner'), null, '无等待接力必须清空横条');
  assert.equal(api.renderWaitingBanner(null, thread, hooks), false, '容器缺失必须安全返回 false');

  // 阻塞态文案。
  const blockedThread = {
    id: 'd2',
    waiting_relay: {
      relay_id: 'r2', status: 'blocked', watch_thread_ids: ['u1'],
      completed_ids: [], failed_ids: ['u1'], titles: { u1: '坏任务' },
    },
  };
  assert.equal(api.renderWaitingBanner(container, blockedThread, hooks), true);
  assert.match(container.querySelector('.wr-wait-banner').textContent, /接力已受阻/);
  assert.equal(container.querySelectorAll('.wr-pill.is-fail').length, 1);
}

// ===== 接力弹窗：from_upstream 快捷接力（create_target=true） =====
async function testRelayModalFromUpstreamCreateTarget() {
  const app = boot();
  const { api, document, calls, toasts } = app;
  const threads = [
    { id: 'up1', title: '主任务：重构认证', running: true },
    { id: 'up2', title: '样式重构', running: true },
    { id: 'up3', title: '文档翻译', running: false, last_status: 'done' },
  ];
  let savedRelay = null;
  let savedThread = null;
  const mask = api.openRelayModal({
    mode: 'from_upstream',
    upstreamThread: threads[0],
    threads,
    hooks: { onToast(text, kind) { toasts.push({ text, kind }); } },
    onSaved(relay, targetThread) { savedRelay = relay; savedThread = targetThread; },
  });
  assert.equal(mask.parentNode, document.body, '弹层必须挂载到 body');
  assert.ok(document.getElementById('wr-relay-modal'), '弹层必须可用 id 查询');
  assert.match(mask.querySelector('.wr-modal-title').textContent, /接力到新会话/);

  // 候选排序：运行中的排前面；当前上游预选并锁定。
  const cands = mask.querySelectorAll('.wr-cand');
  assert.deepEqual(
    cands.map((cand) => cand.getAttribute('data-wr-cand')),
    ['up1', 'up2', 'up3'],
    '运行中的前置会话必须排在前面',
  );
  const lockedCand = cands[0];
  assert.equal(lockedCand.disabled, true, '当前上游必须锁定必选');
  assert.equal(lockedCand.classList.contains('is-selected'), true);
  assert.match(lockedCand.textContent, /本会话/);
  assert.equal(cands[2].classList.contains('is-selected'), false);

  // 关键词过滤只命中"样式"。
  typeInto(mask.querySelector('.wr-filter'), '样式');
  assert.deepEqual(
    mask.querySelectorAll('.wr-cand').map((cand) => cand.getAttribute('data-wr-cand')),
    ['up2'],
    '关键词必须过滤候选清单',
  );
  typeInto(mask.querySelector('.wr-filter'), '');

  // 选中 up2，填写指令后提交。
  mask.querySelectorAll('.wr-cand')[1].click();
  typeInto(mask.querySelector('.wr-prompt'), '汇总两路结论并继续收尾');
  app.setResponder(() => jsonReply({
    relay: { id: 'r9', status: 'waiting' },
    target_thread: { id: 'new1', title: '接力 · 主任务：重构认证' },
  }));
  mask.querySelector('[data-wr-action="submit"]').click();
  await flush();
  const create = calls.find((call) => call.path === '/api/threads/up1/relays');
  assert.ok(create, '必须创建接力规则');
  assert.equal(create.method, 'POST');
  assert.equal(create.body.create_target, true, '快捷接力必须带 create_target=true');
  assert.deepEqual(create.body.watch_thread_ids, ['up1', 'up2']);
  assert.equal(create.body.prompt, '汇总两路结论并继续收尾');
  assert.equal(create.body.trigger_on, 'done', '默认触发策略必须是全部成功触发');
  assert.equal(create.body.handoff_mode, 'summary', '默认交接模式必须是完整摘要');
  assert.equal(create.body.auto_accept_recommended, false);
  assert.equal(savedRelay.id, 'r9', 'onSaved 必须收到新建规则');
  assert.equal(savedThread.id, 'new1', 'onSaved 必须收到新建的下游会话以便切换');
  assert.match(toasts.at(-1).text, /接力已创建/);
  assert.equal(document.getElementById('wr-relay-modal'), null, '成功后必须关闭弹层');
}

// ===== 接力弹窗：多路 Fan-in 汇合 + 触发策略 / 自动采纳 / 交接模式 =====
async function testRelayModalFanInForTarget() {
  const app = boot();
  const { api, document, calls } = app;
  const threads = [
    { id: 'w1', title: '会话甲' },
    { id: 'w2', title: '会话乙', running: true },
    { id: 'w3', title: '会话丙' },
  ];
  const mask = api.openRelayModal({
    mode: 'for_target',
    targetThread: { id: 'down1', title: '汇总会话' },
    threads,
  });
  assert.match(mask.querySelector('.wr-modal-title').textContent, /多路汇合/);
  assert.ok(!SOURCE.includes('<select'), '多选必须用自定义胶囊而非原生 select');

  // 默认触发策略选中『全部成功触发』。
  assert.equal(mask.querySelector('[data-wr-trigger="done"]').classList.contains('is-selected'), true);
  assert.equal(mask.querySelector('[data-wr-trigger="any_end"]').classList.contains('is-selected'), false);

  // 切换为结束即触发、仅变更文件、打开自动采纳。
  mask.querySelector('[data-wr-trigger="any_end"]').click();
  assert.equal(mask.querySelector('[data-wr-trigger="any_end"]').classList.contains('is-selected'), true);
  assert.match(mask.querySelector('.wr-field-hint').textContent, /接管/);
  mask.querySelector('[data-wr-handoff="diff_only"]').click();
  const switchRow = mask.querySelector('.wr-switch-row');
  assert.equal(switchRow.getAttribute('aria-checked'), 'false');
  switchRow.click();
  assert.equal(switchRow.getAttribute('aria-checked'), 'true', '开关点击必须切换 aria-checked');

  // 三路全选（Fan-in）。
  mask.querySelectorAll('.wr-cand').forEach((cand) => cand.click());
  assert.deepEqual(
    mask.querySelectorAll('.wr-cand.is-selected').map((cand) => cand.getAttribute('data-wr-cand')),
    ['w2', 'w1', 'w3'],
    '运行中的会话应先渲染，全选后按渲染顺序提交',
  );
  typeInto(mask.querySelector('.wr-prompt'), '等待三路完成后合并结论');
  mask.querySelector('[data-wr-action="submit"]').click();
  await flush();
  const create = calls.find((call) => call.path === '/api/threads/down1/relays');
  assert.ok(create, '必须为下游会话创建 Fan-in 接力');
  assert.equal(create.method, 'POST');
  assert.equal(create.body.create_target, undefined, '常规模式不得带 create_target');
  assert.deepEqual(create.body.watch_thread_ids, ['w2', 'w1', 'w3']);
  assert.equal(create.body.trigger_on, 'any_end');
  assert.equal(create.body.handoff_mode, 'diff_only');
  assert.equal(create.body.auto_accept_recommended, true);
  assert.equal(document.getElementById('wr-relay-modal'), null);
}

// ===== 接力弹窗：edit PATCH 提交 =====
async function testRelayModalEditPatch() {
  const app = boot();
  const { api, document, calls, toasts } = app;
  const relay = {
    id: 'r1', target_thread_id: 'down1',
    watch_thread_ids: ['u1', 'u3'], prompt: '旧指令',
    trigger_on: 'done', handoff_mode: 'summary', auto_accept_recommended: false,
  };
  const threads = [
    { id: 'u1', title: '上游甲' },
    { id: 'u2', title: '上游乙' },
    { id: 'u3', title: '上游丙' },
  ];
  let saved = null;
  const mask = api.openRelayModal({
    mode: 'edit', relay, threads,
    hooks: { onToast(text, kind) { toasts.push({ text, kind }); } },
    onSaved(next) { saved = next; },
  });
  assert.match(mask.querySelector('.wr-modal-title').textContent, /编辑等待接力/);
  assert.deepEqual(
    mask.querySelectorAll('.wr-cand.is-selected').map((cand) => cand.getAttribute('data-wr-cand')),
    ['u1', 'u3'],
    '编辑必须预选规则里的上游清单',
  );
  assert.equal(mask.querySelector('[data-wr-trigger="done"]').classList.contains('is-selected'), true);
  assert.equal(mask.querySelector('.wr-prompt').value, '旧指令');

  // 改指令、切触发策略、换交接模式。
  typeInto(mask.querySelector('.wr-prompt'), '新指令：仅合并变更文件');
  mask.querySelector('[data-wr-trigger="any_end"]').click();
  mask.querySelector('[data-wr-handoff="minimal"]').click();
  app.setResponder(() => jsonReply({
    relay: { id: 'r1', target_thread_id: 'down1', status: 'waiting' },
  }));
  mask.querySelector('[data-wr-action="submit"]').click();
  await flush();
  const patch = calls.find((call) => call.path === '/api/threads/down1/relays/r1');
  assert.ok(patch, '编辑必须提交 PATCH');
  assert.equal(patch.method, 'PATCH');
  assert.equal(patch.body.prompt, '新指令：仅合并变更文件');
  assert.deepEqual(patch.body.watch_thread_ids, ['u1', 'u3']);
  assert.equal(patch.body.trigger_on, 'any_end');
  assert.equal(patch.body.handoff_mode, 'minimal');
  assert.equal(patch.body.auto_accept_recommended, false);
  assert.equal(saved.id, 'r1', 'onSaved 必须收到保存后的规则');
  assert.match(toasts.at(-1).text, /已保存/);
  assert.equal(document.getElementById('wr-relay-modal'), null);
}

// ===== 接力弹窗：校验 / 失败回显 / 提交防重 / 关闭方式 =====
async function testRelayModalValidationAndDuplicateGuard() {
  const app = boot();
  const { api, document, calls, hooks } = app;
  const threads = [{ id: 'w1', title: '会话甲' }, { id: 'w2', title: '会话乙' }];
  const mask = api.openRelayModal({
    mode: 'for_target',
    targetThread: { id: 'down1' },
    threads,
    hooks,
  });

  // 空指令校验。
  mask.querySelector('[data-wr-action="submit"]').click();
  assert.equal(calls.filter((call) => call.path === '/api/threads/down1/relays').length, 0, '空指令不得发请求');
  const errorBox = mask.querySelector('.wr-modal-error');
  assert.equal(errorBox.hidden, false);
  assert.match(errorBox.textContent, /请填写接力指令/);

  // 有指令但未选前置会话。
  typeInto(mask.querySelector('.wr-prompt'), '指令就绪');
  mask.querySelector('[data-wr-action="submit"]').click();
  assert.equal(calls.filter((call) => call.path === '/api/threads/down1/relays').length, 0, '未选上游不得发请求');
  assert.match(mask.querySelector('.wr-modal-error').textContent, /请至少选择一个前置会话/);

  // 正常提交但服务端失败：防重 + 中文错误回显 + 按钮恢复。
  mask.querySelectorAll('.wr-cand')[0].click();
  let rejectSave;
  app.setResponder(() => new Promise((resolve, reject) => { rejectSave = reject; }));
  const submitBtn = mask.querySelector('[data-wr-action="submit"]');
  submitBtn.click();
  assert.equal(submitBtn.disabled, true);
  assert.equal(submitBtn.textContent, '提交中…');
  submitBtn.click();
  assert.equal(calls.filter((call) => call.path === '/api/threads/down1/relays').length, 1, '提交中必须防重');
  rejectSave(new Error('watch_thread_ids 不能为空'));
  await flush();
  assert.equal(submitBtn.disabled, false, '失败后必须恢复提交按钮');
  assert.equal(submitBtn.textContent, '创建接力');
  assert.match(mask.querySelector('.wr-modal-error').textContent, /保存失败.*watch_thread_ids 不能为空/s);

  // 失败后再次提交成功。
  app.setResponder(() => jsonReply({ relay: { id: 'r2' } }));
  submitBtn.click();
  await flush();
  assert.equal(calls.filter((call) => call.path === '/api/threads/down1/relays').length, 2);
  assert.equal(document.getElementById('wr-relay-modal'), null, '成功后弹层必须关闭');

  // 重新打开：关闭按钮、遮罩点击与 Escape 都能关闭。
  const reopen = api.openRelayModal({ mode: 'for_target', targetThread: { id: 'down2' }, threads });
  reopen.querySelector('[data-wr-action="close"]').click();
  assert.equal(document.getElementById('wr-relay-modal'), null, '关闭按钮必须关闭弹层');

  const byMask = api.openRelayModal({ mode: 'for_target', targetThread: { id: 'down3' }, threads });
  byMask.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(document.getElementById('wr-relay-modal'), null, '点击遮罩空白必须关闭弹层');

  const byEscape = api.openRelayModal({ mode: 'for_target', targetThread: { id: 'down4' }, threads });
  const esc = new FakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  document.dispatchEvent(esc);
  assert.equal(document.getElementById('wr-relay-modal'), null, 'Escape 必须关闭弹层');

  // IME 组合态的 Escape 不得关闭弹层。
  const ime = api.openRelayModal({ mode: 'for_target', targetThread: { id: 'down5' }, threads });
  document.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true }));
  assert.ok(document.getElementById('wr-relay-modal'), '输入法组合态 Escape 必须放行不关窗');
  const legacy = new FakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, keyCode: 229 });
  document.dispatchEvent(legacy);
  assert.ok(document.getElementById('wr-relay-modal'), 'keyCode 229 组合态必须放行不关窗');
  document.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(document.getElementById('wr-relay-modal'), null, '非组合态 Escape 必须关窗');
  assert.equal(calls.filter((call) => String(call.path).startsWith('/api/')).length >= 2, true, '交互过程至少产生两次真实请求');
}

// ===== 单会话跑完推我：POST /api/threads/{tid}/reminder =====
async function testTogglePushWhenDone() {
  const app = boot();
  const { api, calls, toasts, hooks } = app;
  const changed = [];
  const result = await api.togglePushWhenDone('t9', false, {
    ...hooks,
    onChanged(value, tid) { changed.push({ value, tid }); },
  });
  assert.equal(result, true, '开启后必须返回 true');
  assert.deepEqual(
    calls.find((call) => call.path === '/api/threads/t9/reminder'),
    { path: '/api/threads/t9/reminder', method: 'POST', body: { push_when_done: true } },
  );
  assert.match(toasts.at(-1).text, /已开启「跑完推我」/);
  assert.deepEqual(changed, [{ value: true, tid: 't9' }]);

  // 关闭：以后端回包为准。
  app.setResponder(() => jsonReply({ ok: true, reminder: { push_when_done: false } }));
  const off = await api.togglePushWhenDone('t9', true, { ...hooks, onToast() {} });
  assert.equal(off, false);
  assert.deepEqual(
    calls.filter((call) => call.path === '/api/threads/t9/reminder').at(-1).body,
    { push_when_done: false },
  );

  // 失败保持原值并提示错误。
  app.setResponder(() => jsonReply({ detail: '会话不存在' }, 404));
  const failed = await api.togglePushWhenDone('ghost', true, { ...hooks, onToast() {} });
  assert.equal(failed, true, '失败必须保持原值');
  assert.deepEqual(
    calls.filter((call) => call.path === '/api/threads/ghost/reminder').at(-1).body,
    { push_when_done: false },
  );
}

// ===== 全局提醒设置：读取默认 30 分钟、快捷胶囊与保存 =====
async function testReminderSettingsModal() {
  const app = boot();
  const { api, document, calls, toasts } = app;
  const posts = [];
  const savedBodies = [];
  app.setResponder((url, opts) => {
    if (url === '/api/reminders/settings' && opts.method === 'GET') {
      return jsonReply({ ok: true, long_task_threshold_min: 30, question_timeout_min: 10 });
    }
    if (url === '/api/reminders/settings' && opts.method === 'POST') {
      // responder 收到的是原始 JSON 字符串，先解析再记录与回包。
      const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body;
      posts.push(body);
      savedBodies.push(body);
      return jsonReply({ ok: true, ...body });
    }
    return jsonReply({ ok: true });
  });

  let savedPayload = null;
  const mask = await api.openReminderSettingsModal({
    onToast(text, kind) { toasts.push({ text, kind }); },
    onSaved(data) { savedPayload = data; },
  });
  assert.ok(document.getElementById('wr-reminder-modal'), '设置弹层必须挂载');
  assert.match(mask.querySelector('.wr-modal-title').textContent, /提醒设置/);

  const thresholdInput = mask.querySelector('.wr-num-threshold');
  const timeoutInput = mask.querySelector('.wr-num-timeout');
  assert.equal(thresholdInput.value, '30', '长任务阈值默认必须回显 30 分钟');
  assert.equal(timeoutInput.value, '10', '催办超时默认必须回显 10 分钟');
  const getCalls = calls.filter((call) => call.path === '/api/reminders/settings' && call.method === 'GET');
  assert.equal(getCalls.length, 1, '打开设置必须先读取全局阈值');

  // 快捷胶囊 15 分钟。
  const pill15 = mask.querySelector('[data-wr-pill="15"]');
  assert.equal(pill15.textContent, '15 分钟');
  pill15.click();
  assert.equal(thresholdInput.value, '15');
  assert.equal(pill15.classList.contains('is-selected'), true);
  assert.equal(mask.querySelector('[data-wr-pill="30"]').classList.contains('is-selected'), false);

  mask.querySelector('[data-wr-action="submit"]').click();
  await flush();
  assert.deepEqual(posts[0], { long_task_threshold_min: 15, question_timeout_min: 10 }, '保存必须提交阈值与催办分钟数');
  assert.deepEqual(savedPayload, { ok: true, long_task_threshold_min: 15, question_timeout_min: 10 });
  assert.match(toasts.at(-1).text, /提醒设置已保存/);
  assert.equal(document.getElementById('wr-reminder-modal'), null, '保存成功后必须关闭弹层');

  // 读取失败时按默认值打开（30 / 10）。
  app.setResponder(() => { throw new Error('后端离线'); });
  const fallback = await api.openReminderSettingsModal({});
  assert.equal(fallback.querySelector('.wr-num-threshold').value, '30', '读取失败必须回退默认 30 分钟');
  assert.equal(fallback.querySelector('.wr-num-timeout').value, '10');
  assert.match(fallback.querySelector('.wr-modal-error').textContent, /读取当前设置失败/);

  // 非法输入必须在本地拦截，不发出请求。
  fallback.querySelector('.wr-num-threshold').value = 'abc';
  const before = savedBodies.length;
  fallback.querySelector('[data-wr-action="submit"]').click();
  assert.equal(fallback.querySelector('.wr-modal-error').hidden, false);
  assert.match(fallback.querySelector('.wr-modal-error').textContent, /长任务阈值/);
  assert.equal(savedBodies.length, before, '非法输入不得发请求');
  fallback.querySelector('.wr-modal-close').click();
  assert.equal(document.getElementById('wr-reminder-modal'), null);
}

// ===== 全局事件响应 =====
async function testGlobalEventHandler() {
  const app = boot();
  const { api } = app;
  const seen = { refresh: [], relay: 0, thread: null };
  const hooks = {
    onRefresh(kind) { seen.refresh.push(kind); },
    onRelayUpdated() { seen.relay += 1; },
    onThreadState(thread) { seen.thread = thread; },
  };

  assert.equal(api.handleGlobalEvent({ type: 'relay_updated', relay: { id: 'r1' } }, hooks), true);
  assert.deepEqual(seen.refresh, ['relay_updated']);
  assert.equal(seen.relay, 1);

  const payloads = [];
  const relayHooks = { ...hooks, onRelayUpdated: (relay) => payloads.push(relay), onRefresh: (kind, relay) => payloads.push(relay) };
  assert.equal(api.handleGlobalEvent({ type: 'relay_updated', relays: [{ id: 'r2' }, { id: 'r3' }] }, relayHooks), true);
  assert.deepEqual(payloads, [[{ id: 'r2' }, { id: 'r3' }], [{ id: 'r2' }, { id: 'r3' }]], 'relays 数组须原样传给两个刷新回调');
  assert.equal(api.handleGlobalEvent({ type: 'relay_updated', relays: { id: 'r4' } }, relayHooks), true);
  assert.deepEqual(JSON.parse(JSON.stringify(payloads.at(-1))), [{ id: 'r4' }], '单个 relays 对象载荷统一包装为单元素数组（跨 VM realm 比较结构）');
  assert.equal(api.handleGlobalEvent({ type: 'app-event', detail: { type: 'relay_updated', relays: [{ id: 'r5' }] } }, relayHooks), true);
  assert.deepEqual(payloads.at(-1), [{ id: 'r5' }], 'detail 中 relays 数组须兼容');

  assert.equal(api.handleGlobalEvent({ type: 'thread_state', thread: { id: 't1' } }, hooks), true);
  assert.equal(seen.thread.id, 't1');

  // CustomEvent 形态：类型与载荷藏在 detail。
  assert.equal(api.handleGlobalEvent({ type: 'app-event', detail: { type: 'relay_updated' } }, hooks), true);
  assert.deepEqual(seen.refresh, ['relay_updated', 'relay_updated']);
  assert.equal(seen.relay, 2, 'detail 形态的接力事件同样必须回调 onRelayUpdated');

  // 未知事件与空载荷不得触发任何回调。
  assert.equal(api.handleGlobalEvent({ type: 'unknown_event' }, hooks), false);
  assert.equal(api.handleGlobalEvent(null, hooks), false);
  assert.deepEqual(seen.refresh, ['relay_updated', 'relay_updated']);
  assert.equal(seen.relay, 2);
}

// ===== 内存态同步辅助：buildWaitingRelaySummary / applySavedRelayToState / applyReminderToState =====
async function testMemorySyncHelpers() {
  const app = boot();
  const { api } = app;

  // —— buildWaitingRelaySummary：无效输入与终态一律返回 null ——
  assert.equal(api.buildWaitingRelaySummary(null, []), null);
  assert.equal(api.buildWaitingRelaySummary('x', []), null);
  assert.equal(api.buildWaitingRelaySummary({ status: 'triggered', watch_thread_ids: ['u1'] }, []), null,
    '已触发等终态必须返回 null，不得再挂等待徽标');

  // 标题补齐链路：watch_titles 对齐位次 → threads 按 id 补齐 → 截断 ID 兜底。
  const summary = api.buildWaitingRelaySummary({
    relay_id: 'r1', status: 'waiting', trigger_on: 'any_end',
    watch_thread_ids: ['u1', 'u2', 'u3-long-identifier-9999'],
    watch_titles: ['甲会话'],
    completed_ids: ['u1'], failed_ids: [], prompt_preview: '继续收尾',
    auto_accept_recommended: true,
  }, [{ id: 'u2', title: '乙会话' }]);
  assert.equal(summary.relay_id, 'r1');
  assert.equal(summary.status, 'waiting');
  assert.deepEqual(Array.from(summary.watch_thread_ids), ['u1', 'u2', 'u3-long-identifier-9999']);
  assert.deepEqual(Array.from(summary.watch_titles), ['甲会话', '乙会话', 'u3-long-ident…'],
    '缺位标题必须依次按 watch_titles / threads / 截断 ID 补齐');
  assert.equal(summary.trigger_on, 'any_end');
  assert.equal(summary.auto_accept_recommended, true);
  assert.equal(summary.prompt_preview, '继续收尾');

  // —— applySavedRelayToState：from_upstream 切入下游，绝不误标上游行 ——
  const stateA = {
    threads: [{ id: 'up1', title: '上游任务' }],
    activeThreadId: 'up1',
    activeThread: null,
  };
  stateA.activeThread = stateA.threads[0];
  const savedA = {
    relay_id: 'r1', status: 'waiting', watch_thread_ids: ['up1'],
    target_thread_id: 'down1', prompt: '汇总后继续',
  };
  const retA = api.applySavedRelayToState(stateA, savedA, { id: 'down1', title: '接力 · 下游' }, '');
  assert.equal(retA.targetId, 'down1');
  assert.equal(retA.summary.relay_id, 'r1');
  // 新下游行必须插到 threads 头部并挂等待摘要。
  assert.equal(stateA.threads[0].id, 'down1');
  assert.equal(stateA.threads[0].waiting_relay.relay_id, 'r1');
  // 上游行绝不能被误标 waiting_relay（否则徽标挂错且终态清理无法命中）。
  assert.equal(stateA.threads.find((row) => row.id === 'up1').waiting_relay, undefined);
  // 活跃会话必须立即切入新建下游。
  assert.equal(stateA.activeThreadId, 'down1');
  assert.equal(stateA.activeThread.id, 'down1');
  assert.equal(stateA.activeThread.waiting_relay.relay_id, 'r1');

  // —— applySavedRelayToState：for_target 挂到已存在的活跃下游会话 ——
  const stateB = {
    threads: [{ id: 'down1', title: '汇总会话' }, { id: 'up1', title: '上游' }],
    activeThreadId: 'down1',
    activeThread: null,
  };
  stateB.activeThread = stateB.threads[0];
  const savedB = { relay_id: 'r2', status: 'blocked', watch_thread_ids: ['up1'], target_thread_id: 'down1' };
  const retB = api.applySavedRelayToState(stateB, savedB, null, '');
  assert.equal(retB.targetId, 'down1');
  assert.equal(retB.summary.status, 'blocked', 'blocked 态必须原样保留供侧栏受阻徽标使用');
  assert.equal(stateB.threads[0].waiting_relay.relay_id, 'r2');
  assert.equal(stateB.activeThread.waiting_relay.relay_id, 'r2', '活跃会话对象必须同步写入');

  // —— applySavedRelayToState：取消（savedRelay=null）清除等待态 ——
  const cleared = api.applySavedRelayToState(stateB, null, null, 'down1');
  assert.equal(cleared.summary, null);
  assert.equal(stateB.threads[0].waiting_relay, null, 'threads 条目的等待态必须清除');
  assert.equal(stateB.activeThread.waiting_relay, null, '活跃会话对象的等待态必须清除');

  // —— applySavedRelayToState：终态 relay（summary 为 null）不得写入任何等待数据 ——
  const untouched = api.applySavedRelayToState(stateB, { relay_id: 'r9', status: 'failed', target_thread_id: 'down1' }, null, '');
  assert.equal(untouched.summary, null);
  assert.equal(stateB.threads[0].waiting_relay, null, '终态 relay 不得重新挂等待徽标');

  // —— applyReminderToState：push_when_done 双写 threads 条目与活跃会话对象 ——
  const stateC = {
    threads: [{ id: 't1', title: '长任务' }],
    activeThreadId: 't1',
    activeThread: null,
  };
  stateC.activeThread = stateC.threads[0];
  assert.equal(api.applyReminderToState(stateC, 't1', true), true);
  assert.equal(stateC.threads[0].push_when_done, true);
  assert.equal(stateC.activeThread.push_when_done, true);
  assert.equal(api.applyReminderToState(stateC, 't1', false), true);
  assert.equal(stateC.threads[0].push_when_done, false);
  assert.equal(stateC.activeThread.push_when_done, false, '取消推送必须同步写入 false');
  // 异常路径：空 ID 与未知会话安全返回 false。
  assert.equal(api.applyReminderToState(stateC, '', true), false);
  assert.equal(api.applyReminderToState(stateC, null, true), false);
  assert.equal(api.applyReminderToState(stateC, 'ghost', true), false, '未知会话不得误报成功');
}

// ===== 空白新对话：POST /api/relays + create_target=true + draftConfig 透传 =====
async function testRelayModalBlankTargetGlobalCreate() {
  const app = boot();
  const { api, document, calls, toasts } = app;
  const threads = [
    { id: 'u1', title: '重构认证模块', running: true },
    { id: 'u2', title: '文档翻译', last_status: 'done' },
  ];
  let savedRelay = null;
  let savedThread = null;
  const mask = api.openRelayModal({
    mode: 'for_target',
    targetThread: null, // 空白新对话：targetId 为空
    threads,
    draftConfig: {
      workspace_dir: '/data/ws/demo',
      engine: 'claude',
      model: 'kimi-k2',
      reasoning_effort: 'high',
      permission_mode: 'yolo',
      exit_mode: 'on_idle',
    },
    hooks: { onToast(text, kind) { toasts.push({ text, kind }); } },
    onSaved(relay, targetThread) { savedRelay = relay; savedThread = targetThread; },
  });
  assert.equal(mask.classList.contains('wr-mask'), true, '弹窗必须携带暗色遮罩主题选择器类名');
  assert.match(mask.querySelector('.wr-modal-title').textContent, /接力到新会话/,
    '空白新对话必须按「接力到新会话」标题打开');
  assert.equal(mask.querySelector('.wr-modal-sub').textContent,
    '保存后将自动新建会话并切入，待所选前置结束后自动接力。',
    '空白新对话副标题必须精炼为单句，避免桌面弹窗折出孤字');

  // 选中前置并提交：走全局 POST /api/relays。
  mask.querySelectorAll('.wr-cand')[0].click();
  typeInto(mask.querySelector('.wr-prompt'), '等待重构完成后输出迁移报告');
  app.setResponder(() => jsonReply({
    relay: { id: 'r7', status: 'waiting', target_thread_id: 'nt1' },
    target_thread: { id: 'nt1', title: '接力 · 新会话' },
  }));
  mask.querySelector('[data-wr-action="submit"]').click();
  await flush();
  const create = calls.find((call) => call.path === '/api/relays');
  assert.ok(create, '空白新对话必须走全局创建入口 POST /api/relays');
  assert.equal(create.method, 'POST');
  assert.equal(create.body.create_target, true, 'payload 必须带 create_target=true 由后端新建下游');
  assert.equal(create.body.prompt, '等待重构完成后输出迁移报告');
  assert.deepEqual(create.body.watch_thread_ids, ['u1']);
  // draftConfig 非空字段必须透传给后端建会话。
  assert.equal(create.body.workspace_dir, '/data/ws/demo');
  assert.equal(create.body.engine, 'claude');
  assert.equal(create.body.model, 'kimi-k2');
  assert.equal(create.body.reasoning_effort, 'high');
  assert.equal(create.body.permission_mode, 'yolo');
  assert.equal(create.body.exit_mode, 'on_idle');
  // onSaved 必须拿到新规则与新下游会话，供 60/90 立即同步内存态并切入。
  assert.equal(savedRelay.id, 'r7');
  assert.equal(savedThread.id, 'nt1');
  assert.match(toasts.at(-1).text, /已新建下游会话/);
  assert.equal(document.getElementById('wr-relay-modal'), null, '成功后必须关闭弹层');
}

// ===== 候选双行卡片：first_user_head 摘要 + 状态/耗时胶囊 + 标题/摘要/ID 搜索与清空 =====
async function testCandidateDualRowCardsAndSearch() {
  const app = boot();
  const { api, document } = app;
  const now = Date.now() / 1000;
  const threads = [
    {
      id: 'c1', title: '重写登录模块',
      first_user_head: '把登录页改成手机号一键登录并修复验证码倒计时',
      last_status: 'done', last_duration_ms: 185000,
    },
    {
      id: 'c2', title: '网关压测',
      first_user_head: '对网关做 500 并发压测并输出延迟分布报告',
      running: true, last_started_at: now - 42,
    },
    { id: 'c3-long-id-7777', title: '纯标题会话' },
  ];
  const mask = api.openRelayModal({
    mode: 'for_target',
    targetThread: { id: 'down1' },
    threads,
  });

  // 双行卡片：第一行标题 + 状态/耗时胶囊，第二行 first_user_head 首句需求。
  const cards = mask.querySelectorAll('.wr-cand');
  assert.equal(cards.length, 3);
  const card1 = cards.find ? null : null;
  const byId = (id) => mask.querySelector('[data-wr-cand="' + id + '"]');
  const c1 = byId('c1');
  assert.match(c1.querySelector('.wr-cand-name').textContent, /重写登录模块/);
  assert.match(c1.querySelector('.wr-cand-status').textContent, /已完成 · 3分5秒/,
    '已完成状态胶囊必须携带 last_duration_ms 换算的中文耗时');
  assert.match(c1.querySelector('.wr-cand-row2').textContent, /手机号一键登录/,
    '第二行必须展示 first_user_head 首句需求摘要');
  assert.equal(c1.querySelector('.wr-cand-row2').classList.contains('wr-pick-summary'), true,
    '候选次行摘要必须携带单行省略样式类名');
  const c2 = byId('c2');
  assert.match(c2.querySelector('.wr-cand-status').textContent, /运行中 · \d+秒/,
    '运行中状态胶囊必须按 last_started_at 实时换算耗时');
  assert.match(c2.querySelector('.wr-cand-row2').textContent, /500 并发压测/);
  const c3 = byId('c3-long-id-7777');
  assert.match(c3.querySelector('.wr-cand-row2').textContent, /暂无首句需求/,
    '无摘要时第二行必须显示淡色占位文案');
  assert.ok(c3.querySelector('.wr-cand-row2').classList.contains('is-empty'));

  // 搜索：按标题。
  typeInto(mask.querySelector('.wr-filter'), '登录');
  assert.deepEqual(
    mask.querySelectorAll('.wr-cand').map((cand) => cand.getAttribute('data-wr-cand')),
    ['c1'], '按标题搜索必须过滤候选清单');
  // 搜索：按摘要（first_user_head）。
  typeInto(mask.querySelector('.wr-filter'), '延迟分布');
  assert.deepEqual(
    mask.querySelectorAll('.wr-cand').map((cand) => cand.getAttribute('data-wr-cand')),
    ['c2'], '按首句需求摘要搜索必须命中');
  // 搜索：按会话 ID。
  typeInto(mask.querySelector('.wr-filter'), 'c3-long');
  assert.deepEqual(
    mask.querySelectorAll('.wr-cand').map((cand) => cand.getAttribute('data-wr-cand')),
    ['c3-long-id-7777'], '按会话 ID 搜索必须命中');
  // 无命中提示 + 一键清空。
  typeInto(mask.querySelector('.wr-filter'), '不存在关键词xyz');
  assert.match(mask.querySelector('.wr-cands-empty').textContent, /没有匹配的前置会话/);
  const clear = mask.querySelector('.wr-search-clear');
  assert.equal(clear.hidden, false, '有关键词时清空按钮必须可见');
  clear.click();
  assert.equal(mask.querySelector('.wr-filter').value, '', '一键清空必须清掉关键词');
  assert.equal(mask.querySelectorAll('.wr-cand').length, 3, '清空后候选必须全部恢复');
  assert.equal(mask.querySelector('.wr-search-clear').hidden, true, '清空后清空按钮必须隐藏');
}

// ===== 停靠等待横条：#waitRelayTray hidden 自动切换、折叠持久化、三类操作回调契约 =====
async function testDockedWaitingBannerLifecycle() {
  const app = boot();
  const { api, document, calls, sessionStore } = app;
  const host = document.createElement('div');
  host.id = 'waitRelayTray';
  host.className = 'wr-tray-host';
  document.body.appendChild(host);

  const thread = {
    id: 'd1',
    waiting_relay: {
      relay_id: 'r1', status: 'waiting', watch_thread_ids: ['u1'],
      completed_ids: [], failed_ids: [], prompt_preview: '继续收尾',
      titles: { u1: '长任务' },
    },
  };
  const mutations = [];  // onRelayMutated 收到的 (nextRelay, tid)
  const refreshes = [];  // onRefresh 收到的 kind
  const hooks = {
    getThreads: () => [{ id: 'u1', title: '长任务' }],
    onRelayMutated(nextRelay, tid) { mutations.push({ relay: nextRelay, tid }); },
    onRefresh(kind, tid) { refreshes.push({ kind, tid }); },
  };

  // 有等待接力：宿主自动显示并渲染横条。
  assert.equal(api.renderWaitingBanner(host, thread, hooks), true);
  assert.equal(host.hidden, false, '有等待接力时停靠宿主必须自动取消 hidden');
  let banner = host.querySelector('.wr-wait-banner');
  assert.ok(banner, '停靠宿主内必须渲染等待横条');

  // 无等待接力：宿主自动隐藏并清空。
  assert.equal(api.renderWaitingBanner(host, { id: 'd1' }, hooks), false);
  assert.equal(host.hidden, true, '无等待接力时停靠宿主必须自动切换 hidden');
  assert.equal(host.querySelector('.wr-wait-banner'), null, '横条必须被清理');
  assert.equal(host.children.length, 0, '停靠宿主必须被清空不残留占位节点');

  // 折叠/展开：类名与文案切换，sessionStorage 按 relayId 持久化。
  assert.equal(api.renderWaitingBanner(host, thread, hooks), true);
  banner = host.querySelector('.wr-wait-banner');
  const toggle = banner.querySelector('.wr-wait-toggle');
  assert.equal(toggle.textContent, '折叠', '默认展开态按钮文案为「折叠」');
  assert.equal(banner.classList.contains('is-collapsed'), false);
  assert.equal(banner.querySelector('.wr-wait-title').textContent, '正在零耗等待以下会话结束（等待期间不消耗额度）');
  toggle.click();
  assert.equal(banner.classList.contains('is-collapsed'), true, '点击后必须切到折叠态');
  assert.equal(toggle.textContent, '展开');
  assert.match(banner.querySelector('.wr-wait-title').textContent, /等待「长任务」结束后自动接力/,
    '折叠态必须切换为单行紧凑文案');
  assert.equal(sessionStore.get('tailai_wr_banner_collapsed_r1'), '1', '折叠态必须写入 sessionStorage');
  // 重建渲染必须沿用持久化折叠态（心跳刷新不打断用户折叠选择）。
  api.renderWaitingBanner(host, thread, hooks);
  assert.equal(host.querySelector('.wr-wait-banner').classList.contains('is-collapsed'), true,
    '重渲染必须恢复 sessionStorage 中的折叠态');
  host.querySelector('.wr-wait-toggle').click();
  assert.equal(sessionStore.has('tailai_wr_banner_collapsed_r1'), false, '展开必须移除持久化键');

  // 编辑：横条兜底打开编辑弹窗，提交成功后触发 onRelayMutated + onRefresh。
  app.setResponder(() => jsonReply({ relay: { id: 'r1', status: 'waiting', target_thread_id: 'd1' } }));
  host.querySelector('[data-wr-action="edit"]').click();
  const modal = document.getElementById('wr-relay-modal');
  assert.ok(modal, '无 onEditRelay 钩子时必须兜底打开编辑弹窗');
  typeInto(modal.querySelector('.wr-prompt'), '新指令：改为仅合并变更文件');
  modal.querySelector('[data-wr-action="submit"]').click();
  await flush();
  const patch = calls.find((call) => call.path === '/api/threads/d1/relays/r1' && call.method === 'PATCH');
  assert.ok(patch, '编辑必须提交 PATCH');
  assert.deepEqual(JSON.parse(JSON.stringify(mutations)),
    [{ relay: { id: 'r1', status: 'waiting', target_thread_id: 'd1' }, tid: 'd1' }],
    '编辑保存必须触发 onRelayMutated(nextRelay, tid)');
  assert.deepEqual(JSON.parse(JSON.stringify(refreshes)), [{ kind: 'relay_edited', tid: 'd1' }],
    '编辑保存必须触发 onRefresh(relay_edited)');
  mutations.length = 0; refreshes.length = 0;

  // 立即开始：成功后横条移除并回调 null 摘要。
  app.setResponder(() => jsonReply({ ok: true, relay: { id: 'r1', status: 'triggered' } }));
  banner = host.querySelector('.wr-wait-banner');
  banner.querySelector('[data-wr-action="trigger"]').click();
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(mutations)), [{ relay: null, tid: 'd1' }],
    '立即开始必须触发 onRelayMutated(null, tid) 让宿主清内存态');
  assert.deepEqual(JSON.parse(JSON.stringify(refreshes)), [{ kind: 'trigger_now', tid: 'd1' }]);
  assert.equal(host.querySelector('.wr-wait-banner'), null, '触发成功后横条必须移除');
  mutations.length = 0; refreshes.length = 0;

  // 取消：成功后横条移除并回调 null 摘要。
  api.renderWaitingBanner(host, thread, hooks);
  app.setResponder(() => jsonReply({ ok: true, relay: { id: 'r1', status: 'cancelled' } }));
  host.querySelector('[data-wr-action="cancel"]').click();
  await flush();
  assert.deepEqual(
    calls.find((call) => call.path === '/api/threads/d1/relays/r1' && call.method === 'DELETE'),
    { path: '/api/threads/d1/relays/r1', method: 'DELETE', body: null },
  );
  assert.deepEqual(JSON.parse(JSON.stringify(mutations)), [{ relay: null, tid: 'd1' }],
    '取消必须触发 onRelayMutated(null, tid)');
  assert.deepEqual(JSON.parse(JSON.stringify(refreshes)), [{ kind: 'relay_cancelled', tid: 'd1' }]);
  assert.equal(host.querySelector('.wr-wait-banner'), null, '取消成功后横条必须移除');
}

async function run() {
  const tests = [
    testApiMountAndStyleContract,
    testSidebarBadgeSingleAndMulti,
    testSidebarBadgeBlockedAndBell,
    testSidebarBadgeXssEscape,
    testWaitingBannerRenderAndIdempotent,
    testWaitingBannerUpstreamRerunPriority,
    testWaitingBannerTriggerNow,
    testWaitingBannerTriggerFailureAndCancel,
    testWaitingBannerEditHookAndCleanup,
    testRelayModalFromUpstreamCreateTarget,
    testRelayModalFanInForTarget,
    testRelayModalEditPatch,
    testRelayModalValidationAndDuplicateGuard,
    testTogglePushWhenDone,
    testReminderSettingsModal,
    testGlobalEventHandler,
    testMemorySyncHelpers,
    testRelayModalBlankTargetGlobalCreate,
    testCandidateDualRowCardsAndSearch,
    testDockedWaitingBannerLifecycle,
  ];
  for (const test of tests) {
    await test();
    console.log('通过：' + test.name);
  }
  console.log('Wait-Relay 前端模块全部测试通过');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
