'use strict';

// 91 跨会话零耗接力与提醒设置的前端契约测试：Node 沙盒（DOM 桩 + mock fetch），不依赖浏览器。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../static/src/91_wait_relay.js'), 'utf8');
// 直接读取宿主源码，后续提取真实 buildWaitRelayHooks 做集成验证。
const SHELL_SOURCE = fs.readFileSync(path.join(__dirname, '../static/src/10_shell_threads.js'), 'utf8');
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
  // 补齐真实 DOM 的祖先查询与包含判断，供模型/模式选择器在沙箱中复用。
  closest(selector) {
    let node = this;
    while (node) {
      if (node.matches && node.matches(selector)) return node;
      node = node.parentNode;
    }
    return null;
  }
  contains(node) {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some((child) => child.contains && child.contains(node));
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

class TestFormData {
  constructor(){this.entries=[];}
  append(name,value,filename){this.entries.push({name,value,filename});}
  get(name){return this.entries.find(item=>item.name===name)?.value ?? null;}
  getAll(name){return this.entries.filter(item=>item.name===name).map(item=>item.value);}
}

function boot() {
  const document = new FakeDocument();
  const window = new FakeWindow(document);
  const calls = [];      // 全部网络请求：{path, method, body}
  const toasts = [];     // hooks.onToast 收到的提示
  let responder = null;  // (path, opts) => Response 形态 / Error / Promise

  const apiFetch = async (url, opts = {}) => {
    const method = String(opts.method || 'GET').toUpperCase();
    let body = null, form = null;
    if (opts.body instanceof TestFormData) {
      form = opts.body;
      body = {...JSON.parse(form.get('payload') || '{}'),files:form.getAll('files')};
    } else if (opts.body) {
      try { body = JSON.parse(opts.body); } catch (_) { body = opts.body; }
    }
    calls.push(form ? { path: url, method, body, form } : { path: url, method, body });
    if (!responder) return jsonReply({ ok: true });
    const result = responder(url, { ...opts, method });
    if (result instanceof Error) throw result;
    return result;
  };

  const sandbox = { window, document, console, setTimeout, clearTimeout, FormData: TestFormData };
  const revoked = []; // 附件 ObjectURL 释放记录，验证移除与关窗均不泄漏。
  let objectUrlSeq = 0;
  sandbox.URL = {
    createObjectURL() { return 'blob:wr-test-' + (++objectUrlSeq); },
    revokeObjectURL(url) { revoked.push(url); },
  };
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
    api, sandbox, document, window, calls, toasts, hooks, sessionStore, revoked,
    setResponder(fn) { responder = fn; },
  };
}

function typeInto(node, value) {
  node.value = value;
  node.dispatchEvent(new FakeEvent('input', { bubbles: true }));
}

// 发送内容必须只有两项，顺序、文案与默认选中态均保持稳定。
function assertHandoffOptions(mask, initial = 'none') {
  const buttons = mask.querySelectorAll('[data-wr-handoff]');
  assert.equal(buttons.length, 2, '发送内容只能渲染两个分段按钮');
  assert.deepEqual(buttons.map((btn) => btn.getAttribute('data-wr-handoff')), ['none', 'links']);
  assert.deepEqual(buttons.map((btn) => btn.textContent), ['仅发指令', '附前置会话链接']);
  buttons.forEach((btn) => {
    assert.equal(btn.classList.contains('is-selected'), btn.getAttribute('data-wr-handoff') === initial,
      '发送内容选中态必须与当前模式一致');
  });
  assert.ok(mask.textContent.includes('发送内容'), '字段标签必须显示为发送内容');
  assert.ok(!mask.textContent.includes('交接内容'), '不得再显示旧交接内容标签');
}

// 执行模式三段控件：顺序、文案、选中态与说明必须和受控值一致。
function assertPermissionOptions(mask, initial = 'auto') {
  const buttons = mask.querySelectorAll('[data-wr-permission-mode]');
  assert.equal(buttons.length, 3, '执行模式必须渲染三个分段按钮');
  assert.deepEqual(buttons.map((btn) => btn.getAttribute('data-wr-permission-mode')), ['auto', 'plan', 'delegate']);
  assert.deepEqual(buttons.map((btn) => btn.textContent), ['读写执行', '只读规划', '主审子做']);
  buttons.forEach((btn) => {
    const selected = btn.getAttribute('data-wr-permission-mode') === initial;
    assert.equal(btn.classList.contains('is-selected'), selected);
    assert.equal(btn.getAttribute('aria-pressed'), selected ? 'true' : 'false');
  });
  const labels = Array.from(mask.querySelectorAll('.wr-field-label')).map((node) => node.textContent);
  assert.ok(labels.indexOf('执行模型') < labels.indexOf('执行模式'));
  assert.ok(labels.indexOf('执行模式') < labels.indexOf('触发时机'));
  const hints = {
    auto: '当前主模型直接读写工作区并执行命令',
    plan: '仅分析与输出方案，所有写入操作与子代理均锁定只读',
    delegate: '主对话负责方案与只读审查，编码与验证委派给默认执行子代理',
  };
  assert.ok(mask.textContent.includes(hints[initial]), '执行模式说明必须跟随选中态');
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

  assert.match(css, /\.wr-permission-seg\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(css, /\.wr-permission-seg \.wr-seg-btn\{[^}]*flex:\s*1 1 0[^}]*min-width:\s*0/);
  // 前置会话标题与快捷按钮两端对齐，窄屏标签收缩、按钮单行省略。
  assert.match(css, /\.wr-field-head\{[^}]*display:\s*flex[^}]*justify-content:\s*space-between[^}]*min-width:\s*0/);
  assert.match(css, /\.wr-field-head>\.wr-field-label\{[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/);
  assert.match(css, /\.wr-quick-btn\{[^}]*border-radius:\s*999px[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/);
  assert.match(css, /\.wr-quick-btn\.is-selected\{[^}]*background:\s*var\(--accent-soft\)/);
  assert.match(css, /\.wr-quick-btn:disabled\{[^}]*cursor:\s*not-allowed/);
  assert.match(css, /\.wr-wait-mode\{[^}]*border-radius:\s*999px/);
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
  // 执行模型折叠行与所有胶囊/行按钮均满足 40px 触控下限。
  assert.match(css, /\.wr-model-trigger\{[^}]*min-height:\s*40px/);
  ['.wr-model-pill', '.wr-model-option', '.wr-model-account-action'].forEach((selector) => {
    const rule = css.match(new RegExp('\\' + selector + '\\{[^}]*\\}'));
    assert.ok(rule && /min-height:\s*40px/.test(rule[0]), selector + ' 必须满足 40px 触控高度');
  });
  // AGY 档位与独立深度均为横向并排胶囊，保留 40px 触控高度。
  assert.match(css, /\.wr-model-levels\{[^}]*display:\s*flex[^}]*flex-wrap:\s*wrap[^}]*align-items:\s*center[^}]*gap:\s*6px/);
  assert.match(css, /\.wr-model-pill\{[^}]*border-radius:\s*999px/);
  // 折叠面板必须完全退出布局；展开仅用 opacity/transform 入场，不做高度过渡。
  const panelRule = css.match(/\.wr-model-panel\{[^}]*\}/)[0];
  assert.match(panelRule, /display:\s*none/);
  const panelOpenRule = css.match(/\.wr-model-panel\.is-open\{[^}]*\}/)[0];
  assert.match(panelOpenRule, /display:\s*block/);
  assert.match(panelOpenRule, /animation:\s*wrModelIn\s+\.18s\s+ease/);
  assert.doesNotMatch(panelOpenRule, /transition:[^;]*(?:height|width|visibility|margin|padding)/);
  const modelIn = (css.match(/@keyframes\s+wrModelIn\{[\s\S]*?\}\}/) || [])[0];
  assert.ok(modelIn, '展开面板必须有 wrModelIn 关键帧');
  assert.doesNotMatch(modelIn, /\b(?:height|width|top|left|right|bottom|margin|padding)\s*:/);
  // 作者样式覆盖 [hidden] 时，自定义模型容器仍须强制隐藏。
  ['.wr-model-accounts', '.wr-model-efforts', '.wr-model-levels', '.wr-model-account-row', '.wr-model-account-badge']
    .forEach((selector) => {
      const escaped = selector.replace('.', '\\.');
      const rule = css.match(new RegExp(escaped + '\\[hidden\\][^{}]*\\{[^}]*\\}'));
      assert.ok(rule && /display:\s*none\s*!important/.test(rule[0]), selector + '[hidden] 必须强制隐藏');
    });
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
  assert.equal(mask.querySelector('.wr-modal-sub').textContent,
    '上游结束后自动新建下游会话并发送指令；等待期间不消耗额度。');
  assert.equal(mask.querySelector('.wr-prompt').placeholder,
    '输入前置结束后要发送的指令…');
  assertHandoffOptions(mask);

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
  assert.equal(create.body.handoff_mode, 'none', '默认发送内容必须是仅发指令');
  assert.equal(create.body.auto_accept_recommended, false);
  assert.equal(create.body.permission_mode, 'auto', '快捷接力默认继承读写执行');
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
  assert.equal(mask.querySelector('.wr-modal-sub').textContent,
    '该会话将零耗等待所选前置会话结束后自动发送你的指令。');
  assertHandoffOptions(mask);
  assert.ok(!SOURCE.includes('<select'), '多选必须用自定义胶囊而非原生 select');

  // 默认触发策略选中『全部成功触发』。
  assert.equal(mask.querySelector('[data-wr-trigger="done"]').classList.contains('is-selected'), true);
  assert.equal(mask.querySelector('[data-wr-trigger="any_end"]').classList.contains('is-selected'), false);

  // 切换为结束即触发、附前置会话链接、打开自动采纳。
  mask.querySelector('[data-wr-trigger="any_end"]').click();
  assert.equal(mask.querySelector('[data-wr-trigger="any_end"]').classList.contains('is-selected'), true);
  const triggerHint = mask.querySelector('[data-wr-trigger="any_end"]').closest('.wr-field').querySelector('.wr-field-hint');
  assert.match(triggerHint.textContent, /全部前置会话结束即触发/);
  assert.match(triggerHint.textContent, /失败项会标注（失败）/);
  mask.querySelector('[data-wr-handoff="links"]').click();
  assertHandoffOptions(mask, 'links');
  assert.match(mask.textContent, /仅在指令前附一行前置会话链接/);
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
  assert.equal(create.body.handoff_mode, 'links');
  assert.equal(create.body.auto_accept_recommended, true);
  assert.equal(create.body.permission_mode, 'auto', '多路接力也必须携带执行模式');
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
  assertHandoffOptions(mask, 'links');
  assert.equal(mask.querySelector('.wr-prompt').value, '旧指令');

  // 历史 summary 映射为 links 后，可切回 none 提交 PATCH。
  typeInto(mask.querySelector('.wr-prompt'), '新指令：只发送下一步安排');
  mask.querySelector('[data-wr-trigger="any_end"]').click();
  mask.querySelector('[data-wr-handoff="none"]').click();
  assertHandoffOptions(mask, 'none');
  app.setResponder(() => jsonReply({
    relay: { id: 'r1', target_thread_id: 'down1', status: 'waiting' },
  }));
  mask.querySelector('[data-wr-action="submit"]').click();
  await flush();
  const patch = calls.find((call) => call.path === '/api/threads/down1/relays/r1');
  assert.ok(patch, '编辑必须提交 PATCH');
  assert.equal(patch.method, 'PATCH');
  assert.equal(patch.body.prompt, '新指令：只发送下一步安排');
  assert.deepEqual(patch.body.watch_thread_ids, ['u1', 'u3']);
  assert.equal(patch.body.trigger_on, 'any_end');
  assert.equal(patch.body.handoff_mode, 'none');
  assert.equal(patch.body.auto_accept_recommended, false);
  assert.equal(patch.body.permission_mode, 'auto', '编辑接力也必须携带执行模式');
  assert.equal(saved.id, 'r1', 'onSaved 必须收到保存后的规则');
  assert.match(toasts.at(-1).text, /已保存/);
  assert.equal(document.getElementById('wr-relay-modal'), null);
}

// ===== 接力弹窗：历史发送内容映射与 none 切换到 links 的 PATCH =====
async function testRelayModalEditHandoffModes() {
  const app = boot();
  const { api, document, calls } = app;
  const threads = [{ id: 'u1', title: '上游甲' }];
  const openEdit = (handoffMode, includeMode = true) => api.openRelayModal({
    mode: 'edit',
    relay: {
      id: 'r1', target_thread_id: 'down1', watch_thread_ids: ['u1'], prompt: '继续下一步',
      ...(includeMode ? { handoff_mode: handoffMode } : {}),
    },
    threads,
  });

  // 旧摘要档必须映射为 links，不能留下无选中态的旧值。
  ['summary', 'diff_only', 'minimal'].forEach((mode) => {
    const mask = openEdit(mode);
    assertHandoffOptions(mask, 'links');
    mask.querySelector('[data-wr-action="close"]').click();
  });
  ['none', 'links'].forEach((mode) => {
    const mask = openEdit(mode);
    assertHandoffOptions(mask, mode);
    mask.querySelector('[data-wr-action="close"]').click();
  });
  [undefined, '', 'full', 'auto', 'unknown'].forEach((mode) => {
    const mask = openEdit(mode);
    assertHandoffOptions(mask, 'none');
    mask.querySelector('[data-wr-action="close"]').click();
  });
  const missingMode = openEdit(undefined, false);
  assertHandoffOptions(missingMode, 'none');
  missingMode.querySelector('[data-wr-action="close"]').click();

  // 编辑 none 规则时切换到 links，提交 PATCH 必须原样携带 links。
  const mask = openEdit('none');
  mask.querySelector('[data-wr-handoff="links"]').click();
  assertHandoffOptions(mask, 'links');
  assert.match(mask.textContent, /需要看结果时可自行查阅，不拼摘要和文件清单/);
  app.setResponder(() => jsonReply({ relay: { id: 'r1', status: 'waiting' } }));
  mask.querySelector('[data-wr-action="submit"]').click();
  await flush();
  const patch = calls.find((call) => call.path === '/api/threads/down1/relays/r1');
  assert.ok(patch, '编辑必须提交 PATCH');
  assert.equal(patch.method, 'PATCH');
  assert.equal(patch.body.handoff_mode, 'links');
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

// ===== 全局提醒设置：读取默认 30 分钟、快捷胶囊、单会话覆盖与保存 =====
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
  assert.equal(thresholdInput.value, '30', '长任务阈值默认必须回显 30 分钟');
  assert.equal(mask.querySelector('.wr-num-timeout'), null, '待回答已改为出现即催办，不再有超时输入');
  assert.match(mask.textContent, /待回答提问出现后立即催办/, '弹窗需说明待回答立即催办');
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
  assert.deepEqual(posts[0], { long_task_threshold_min: 15 }, '保存必须提交长任务阈值');
  assert.deepEqual(savedPayload, { ok: true, long_task_threshold_min: 15 });
  assert.match(toasts.at(-1).text, /提醒设置已保存/);
  assert.equal(document.getElementById('wr-reminder-modal'), null, '保存成功后必须关闭弹层');

  // 读取失败时按默认值打开（30 分钟）。
  app.setResponder(() => { throw new Error('后端离线'); });
  const fallback = await api.openReminderSettingsModal({});
  assert.equal(fallback.querySelector('.wr-num-threshold').value, '30', '读取失败必须回退默认 30 分钟');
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

  // 单会话覆盖：读取本会话配置并随全局一起保存。
  const threadPosts = [];
  app.setResponder((url, opts) => {
    if (url === '/api/reminders/settings' && opts.method === 'GET') {
      return jsonReply({ ok: true, long_task_threshold_min: 30, question_timeout_min: 10 });
    }
    if (url === '/api/reminders/settings' && opts.method === 'POST') {
      const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body;
      return jsonReply({ ok: true, ...body });
    }
    if (url === '/api/threads/t9/reminder' && opts.method === 'GET') {
      return jsonReply({ ok: true, reminder: { push_when_done: false, long_task_threshold_min: 45, question_timeout_min: 0 }, global: { long_task_threshold_min: 30 } });
    }
    if (url === '/api/threads/t9/reminder' && opts.method === 'POST') {
      threadPosts.push(typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body);
      return jsonReply({ ok: true, reminder: { long_task_threshold_min: 45 } });
    }
    return jsonReply({ ok: true });
  });
  const scoped = await api.openReminderSettingsModal({ onToast() {} }, 't9');
  assert.match(scoped.querySelector('.wr-modal-title').textContent, /本会话提醒设置/);
  const threadInput = scoped.querySelector('.wr-num-thread-threshold');
  assert.equal(threadInput.value, '45', '本会话阈值必须回显已覆盖的 45 分钟');
  assert.equal(threadInput.getAttribute('placeholder'), '跟随全局（30 分钟）');
  threadInput.value = '';
  scoped.querySelector('[data-wr-action="submit"]').click();
  await flush();
  assert.deepEqual(threadPosts[0], { long_task_threshold_min: 0 }, '留空提交 0 表示跟随全局');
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
      permission_mode: 'auto',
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
  assertPermissionOptions(mask, 'auto');
  mask.querySelector('[data-wr-permission-mode="delegate"]').click();
  assertPermissionOptions(mask, 'delegate');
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
  assert.equal(create.body.handoff_mode, 'none', '空白新对话默认仅发指令');
  assert.deepEqual(create.body.watch_thread_ids, ['u1']);
  // draftConfig 非空字段必须透传给后端建会话。
  assert.equal(create.body.workspace_dir, '/data/ws/demo');
  assert.equal(create.body.engine, 'claude');
  assert.equal(create.body.model, 'kimi-k2');
  assert.equal(create.body.reasoning_effort, 'high');
  assert.equal(create.body.permission_mode, 'delegate', '弹窗新选模式必须覆盖 draftConfig 旧值');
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

// ===== 执行模型：真实目录桩（AGY 分组档位 / 独立深度 / 多账号 / 六个模型搜索） =====
function modelFixture() {
  const catalog = {
    engines: [
      {
        id: 'claude', label: 'Claude', logged_in: false, default_model: 'claude-default', supports_effort: false,
        efforts: [], accounts: [{ id: 'c1', label: '普通账号', active: true, gateway_bound: false }],
      },
      {
        id: 'agy', label: 'AGY', logged_in: true, default_model: 'neon-high', supports_effort: false,
        efforts: [], accounts: [
          { id: 'a1', label: '账号甲', active: true, gateway_bound: false },
          { id: 'a2', label: '网关账号乙', active: false, gateway_bound: true },
        ], active_account: 'a1',
      },
      {
        id: 'codex', label: 'Codex', logged_in: true, default_model: 'codex-pro', supports_effort: true,
        efforts: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }],
        accounts: [{ id: 'x1', label: 'Codex 账号', active: true, gateway_bound: false }],
      },
    ],
    currentChoice: { engine: 'agy', model: 'neon-high', reasoning_effort: 'high', preferred_account_mode: 'auto', preferred_account: '' },
  };
  const queries = [];
  const hooks = {
    getModelCatalog: () => catalog,
    getEngineModels({ engine, account_mode, account }) {
      queries.push({ engine, account_mode, account });
      if (engine === 'agy') return {
        groups: [{ id: 'neon', label: 'Gemini 4 Neon', rateSuffix: '×1', levels: account === 'a2' ? [
          { id: 'neon-low', label: 'Neon Low', effort: 'low', rateSuffix: '×1' },
        ] : [
          { id: 'neon-low', label: 'Neon Low', effort: 'low', rateSuffix: '×1' },
          { id: 'neon-high', label: 'Neon High', effort: 'high', rateSuffix: '×2' },
        ] }],
        efforts: [], default_model: account === 'a2' ? 'neon-low' : 'neon-high', default_effort: account === 'a2' ? 'low' : 'high',
        accounts: catalog.engines[1].accounts, active_account: account || 'a1',
        account_hint: account || '',
      };
      if (engine === 'codex') return {
        groups: ['pro', 'fast', 'mini', 'air', 'max', 'lite'].map((id) => ({
          id, label: 'Codex ' + id, singleModelId: 'codex-' + id, rateSuffix: '×1',
        })),
        efforts: catalog.engines[2].efforts, default_model: 'codex-pro', default_effort: 'low',
        accounts: catalog.engines[2].accounts, active_account: 'x1',
      };
      return {
        groups: [{ id: 'claude-default', label: 'Claude Default', singleModelId: 'claude-default' }],
        efforts: [], default_model: 'claude-default', default_effort: '',
        accounts: catalog.engines[0].accounts, active_account: 'c1',
      };
    },
    formatModelChoice(choice) {
      return { summary: choice.engine + ' · ' + choice.model + ' · ' + choice.reasoning_effort, compact: choice.model };
    },
  };
  return { catalog, hooks, queries };
}

async function openModelModal(app, extra = {}) {
  const mask = app.api.openRelayModal({
    mode: 'for_target', targetThread: { id: 'down1' }, threads: [{ id: 'up1', title: '上游' }],
    hooks: extra.hooks || modelFixture().hooks, ...extra,
  });
  await flush();
  return mask;
}

function fillAndSubmit(app, mask) {
  const first = mask.querySelector('.wr-cand');
  if (first && !first.classList.contains('is-selected')) first.click();
  mask.querySelector('.wr-prompt').value = '继续执行';
  mask.querySelector('[data-wr-action="submit"]').click();
}

// 展开/折叠与字段位置：执行模型必须位于接力指令之后、触发时机之前。
async function testExecutionModelExpandCollapseAndFallback() {
  const app = boot();
  const fixture = modelFixture();
  const mask = await openModelModal(app, { hooks: fixture.hooks });
  const trigger = mask.querySelector('.wr-model-trigger');
  const panel = mask.querySelector('.wr-model-panel');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(panel.classList.contains('is-open'), false);
  assert.equal(trigger.querySelector('.wr-model-trigger-main').textContent, 'agy · neon-high · high');
  assert.equal(trigger.querySelector('.wr-model-trigger-main').title, 'agy · neon-high · high');
  assert.doesNotMatch(trigger.querySelector('.wr-model-trigger-main').textContent, /执行模型 · /, '字段标签已有执行模型，主文案不得重复前缀');
  assert.match(trigger.textContent, /默认继承/);
  const labels = mask.querySelectorAll('.wr-field-label').map((node) => node.textContent);
  assert.ok(labels.indexOf('接力指令') < labels.indexOf('执行模型'));
  assert.ok(labels.indexOf('执行模型') < labels.indexOf('触发时机'));
  assert.equal(mask.querySelectorAll('select').length, 0);
  trigger.click();
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(panel.classList.contains('is-open'), true);
  assert.deepEqual(mask.querySelectorAll('[data-wr-engine]').map((node) => node.getAttribute('data-wr-engine')),
    ['agy', 'codex', 'claude'], '已登录引擎优先，当前未登录引擎仍保底显示');
  assert.equal(mask.querySelector('[data-wr-engine="agy"]').classList.contains('is-selected'), true);
  assert.equal(mask.querySelector('.wr-model-efforts'), null, 'AGY 内嵌档位不得渲染独立思考深度栏');
  assert.ok(mask.querySelector('.wr-model-levels'), 'AGY 内嵌档位通过分组 levels 展示');
  const groupBtn = mask.querySelector('[data-wr-model-group="neon"]');
  if (groupBtn.getAttribute('aria-expanded') !== 'true') groupBtn.click();
  const levelBar = mask.querySelector('.wr-model-levels');
  const levelPills = Array.from(levelBar.querySelectorAll('.wr-model-pill'));
  assert.deepEqual(levelPills.map((node) => node.getAttribute('data-wr-model')), ['neon-low', 'neon-high']);
  assert.deepEqual(levelPills.map((node) => node.getAttribute('data-wr-level')), ['low', 'high']);
  levelPills.forEach((node) => {
    assert.equal(node.getAttribute('aria-pressed'), node.getAttribute('data-wr-model') === 'neon-high' ? 'true' : 'false');
    assert.equal(node.classList.contains('is-selected'), node.getAttribute('data-wr-model') === 'neon-high');
  });
  assert.equal(levelBar.querySelectorAll('.wr-model-option').length, 0, 'AGY 档位不得使用整行卡片');
  assert.match(mask.querySelector('.wr-model-account-row').textContent, /账号：自动（当前 账号甲）/);
  trigger.click();
  assert.equal(panel.classList.contains('is-open'), false);

  // 无任何模型 hooks：摘要来自已加载的目标线程草稿，展开只给优雅提示，仍提交归一化五字段。
  const legacy = await openModelModal(app, {
    hooks: {}, targetThread: { id: 'down2', preferred_engine: 'codex', preferred_model: 'legacy-model' },
  });
  assert.match(legacy.querySelector('.wr-model-trigger').textContent, /codex · legacy-model/);
  legacy.querySelector('.wr-model-trigger').click();
  assert.match(legacy.querySelector('.wr-model-panel').textContent, /未提供模型目录/);
  app.setResponder(() => jsonReply({ relay: { id: 'r', status: 'waiting' } }));
  fillAndSubmit(app, legacy);
  await flush();
  const body = app.calls.find((call) => call.path === '/api/threads/down2/relays').body;
  assert.deepEqual({
    engine: body.engine, model: body.model, reasoning_effort: body.reasoning_effort,
    preferred_account_mode: body.preferred_account_mode, preferred_account: body.preferred_account,
  }, { engine: 'codex', model: 'legacy-model', reasoning_effort: '', preferred_account_mode: 'auto', preferred_account: '' });

  // 完全无模型 hooks、无模型草稿的旧调用仍保持原载荷，不凭空增加五个空字段。
  const legacyEmpty = await openModelModal(app, { hooks: {}, targetThread: { id: 'down3' } });
  legacyEmpty.querySelector('.wr-model-trigger').click();
  fillAndSubmit(app, legacyEmpty);
  await flush();
  const emptyBody = app.calls.find((call) => call.path === '/api/threads/down3/relays').body;
  ['engine', 'model', 'reasoning_effort', 'preferred_account_mode', 'preferred_account'].forEach((key) => {
    assert.equal(emptyBody[key], undefined, '旧调用不得凭空增加字段 ' + key);
  });
}

// 切引擎清理旧账号/深度，并自动重置为新引擎默认模型；六模型显示搜索。
async function testExecutionModelEngineSwitchClearsAndSearches() {
  const app = boot();
  const fixture = modelFixture();
  const mask = await openModelModal(app, {
    hooks: fixture.hooks,
    targetThread: { id: 'down1', preferred_account_mode: 'fixed', preferred_account: 'a2' },
  });
  mask.querySelector('.wr-model-trigger').click();
  assert.match(mask.querySelector('.wr-model-account-text').textContent, /已锁定/);
  mask.querySelector('[data-wr-engine="codex"]').click();
  await flush();
  assert.deepEqual(fixture.queries.at(-1), { engine: 'codex', account_mode: 'auto', account: '' });
  assert.equal(mask.querySelector('[data-wr-engine="codex"]').classList.contains('is-selected'), true);
  assert.equal(mask.querySelector('[data-wr-model="codex-pro"]').classList.contains('is-selected'), true);
  assert.equal(mask.querySelector('[data-wr-effort="low"]').classList.contains('is-selected'), true);
  assert.equal(mask.querySelector('.wr-model-account-row'), null, '单普通账号必须隐藏账号策略行');
  assert.ok(mask.querySelector('.wr-model-search'), '六个模型必须显示搜索框');
  typeInto(mask.querySelector('.wr-model-search'), 'codex-fast');
  assert.equal(mask.querySelectorAll('.wr-model-option').length, 1);
  assert.equal(mask.querySelector('.wr-model-search').value, 'codex-fast');
  mask.querySelector('[data-wr-engine="claude"]').click();
  await flush();
  assert.equal(mask.querySelector('[data-wr-model="claude-default"]').classList.contains('is-selected'), true);
  assert.equal(mask.querySelectorAll('[data-wr-effort]').length, 0, '不支持深度的引擎自动隐藏档位');
  assert.match(mask.querySelector('.wr-model-trigger').textContent, /已自定义/);
}

// 单个 AGY 分组包含六个 levels 时按六个模型计数，自动显示搜索框并可过滤档位。
async function testExecutionModelSingleAgYGroupSixLevelsSearch() {
  const app = boot();
  const base = modelFixture();
  const levels = Array.from({ length: 6 }, (_, index) => ({
    id: 'neon-' + (index + 1), label: 'Neon ' + (index + 1), effort: index % 2 ? 'high' : 'low',
  }));
  const hooks = {
    ...base.hooks,
    getEngineModels(args) {
      const data = base.hooks.getEngineModels(args);
      return args.engine === 'agy'
        ? { ...data, groups: [{ id: 'neon', label: 'Gemini 4 Neon', levels }] } : data;
    },
  };
  const mask = await openModelModal(app, { hooks });
  mask.querySelector('.wr-model-trigger').click();
  assert.equal(mask.querySelectorAll('[data-wr-model]').length, 6, '单组六档必须渲染六个模型条目');
  const search = mask.querySelector('.wr-model-search');
  assert.ok(search, '单 AGY 组六个 levels 也必须显示模型搜索框');
  typeInto(search, 'Neon 5');
  assert.equal(mask.querySelectorAll('[data-wr-model]').length, 1);
  assert.equal(mask.querySelectorAll('[data-wr-model="neon-5"]').length, 1);
  assert.equal(mask.querySelector('.wr-model-levels').querySelector('[data-wr-model="neon-5"]').textContent, 'Neon 5');
  assert.equal(mask.querySelector('.wr-model-levels').querySelectorAll('.wr-model-pill').length, 1);
}

// AGY 仅通过分组 levels 切模型 ID 且清空冗余 effort；Codex 仍保留独立思考深度。
async function testExecutionModelAgYLevelsAndIndependentEffort() {
  const app = boot();
  const mask = await openModelModal(app);
  mask.querySelector('.wr-model-trigger').click();
  assert.equal(mask.querySelector('[data-wr-model-group="neon"]').getAttribute('aria-expanded'), 'true');
  assert.equal(mask.querySelector('.wr-model-efforts'), null, 'AGY 不得渲染第二条独立思考深度栏');
  assert.ok(mask.querySelector('.wr-model-levels'), 'AGY 内嵌档位通过分组 levels 展示');
  const levelBar = mask.querySelector('.wr-model-levels');
  assert.equal(levelBar.querySelectorAll('.wr-model-pill[data-wr-model]').length, 2, 'AGY 档位全部渲染为胶囊');
  assert.deepEqual(Array.from(levelBar.querySelectorAll('.wr-model-pill')).map((node) => node.getAttribute('data-wr-level')),
    ['low', 'high'], 'AGY 胶囊必须保留 data-wr-level 契约');
  assert.equal(levelBar.querySelectorAll('.wr-model-option').length, 0, 'AGY 档位不得渲染整行卡片');
  assert.equal(mask.querySelectorAll('[data-wr-model]').length, 2);
  mask.querySelector('[data-wr-model="neon-low"]').click();
  assert.equal(mask.querySelector('[data-wr-model="neon-low"]').classList.contains('is-selected'), true);
  assert.equal(mask.querySelector('.wr-model-efforts'), null);
  mask.querySelector('[data-wr-model="neon-high"]').click();
  assert.equal(mask.querySelector('[data-wr-model="neon-high"]').classList.contains('is-selected'), true);
  assert.equal(mask.querySelector('.wr-model-efforts'), null);
  assert.equal(mask.querySelector('[data-wr-model-group="neon"]').getAttribute('aria-expanded'), 'true');
  app.setResponder(() => jsonReply({ relay: { id: 'agy-levels', status: 'waiting' } }));
  fillAndSubmit(app, mask);
  await flush();
  const agyBody = app.calls.find((call) => call.path === '/api/threads/down1/relays').body;
  assert.equal(agyBody.model, 'neon-high');
  assert.equal(agyBody.reasoning_effort, '', 'AGY 档位已编码在模型 ID 中，不得提交冗余 reasoning_effort');

  const codexMask = await openModelModal(app, {
    targetThread: { id: 'down1', preferred_engine: 'codex', preferred_model: 'codex-fast', preferred_effort: 'low' },
  });
  codexMask.querySelector('.wr-model-trigger').click();
  codexMask.querySelector('[data-wr-model="codex-fast"]').click();
  assert.equal(codexMask.querySelector('[data-wr-effort="low"]').classList.contains('is-selected'), true);
  codexMask.querySelector('[data-wr-effort="high"]').click();
  assert.equal(codexMask.querySelector('[data-wr-effort="high"]').classList.contains('is-selected'), true);
  assert.match(codexMask.querySelector('.wr-model-trigger').textContent, /codex-fast · high/);
}

// 账号策略：自动 → 锁定 → 指定网关账号 → 恢复自动，并同引擎重查目录。
async function testExecutionModelAccountLockCycle() {
  const app = boot();
  const fixture = modelFixture();
  const mask = await openModelModal(app, { hooks: fixture.hooks });
  mask.querySelector('.wr-model-trigger').click();
  const row = mask.querySelector('.wr-model-account-row');
  assert.equal(row.querySelector('[data-wr-account-action="lock"]').textContent, '锁定');
  row.querySelector('[data-wr-account-action="lock"]').click();
  await flush();
  assert.deepEqual(fixture.queries.at(-1), { engine: 'agy', account_mode: 'fixed', account: 'a1' });
  assert.match(mask.querySelector('.wr-model-account-text').textContent, /已锁定（账号甲）/);
  mask.querySelector('[data-wr-account="a2"]').click();
  await flush();
  assert.deepEqual(fixture.queries.at(-1), { engine: 'agy', account_mode: 'fixed', account: 'a2' });
  assert.equal(mask.querySelector('[data-wr-model="neon-low"]').classList.contains('is-selected'), true,
    '固定账号目录不含旧模型时必须切到该账号默认模型');
  mask.querySelector('[data-wr-account-action="auto"]').click();
  await flush();
  assert.deepEqual(fixture.queries.at(-1), { engine: 'agy', account_mode: 'auto', account: '' });
  assert.match(mask.querySelector('.wr-model-account-text').textContent, /账号：自动/);
  assert.equal(mask.querySelector('.wr-model-account-badge').hidden, true);
}

// 四种模式均携带完整五字段；draftConfig 优先于 catalog。
async function testExecutionModelFourModePayloads() {
  const app = boot();
  const fixture = modelFixture();
  const blank = await openModelModal(app, {
    hooks: fixture.hooks, mode: 'for_target', targetThread: null,
    draftConfig: { engine: 'codex', model: 'codex-fast', reasoning_effort: 'low' },
  });
  assert.match(blank.querySelector('.wr-model-trigger').textContent, /codex · codex-fast · low/);
  app.setResponder(() => jsonReply({ relay: { id: 'blank', status: 'waiting' } }));
  fillAndSubmit(app, blank);
  await flush();
  const blankBody = app.calls.find((call) => call.path === '/api/relays').body;
  assert.deepEqual({
    engine: blankBody.engine, model: blankBody.model, reasoning_effort: blankBody.reasoning_effort,
    preferred_account_mode: blankBody.preferred_account_mode, preferred_account: blankBody.preferred_account,
  }, { engine: 'codex', model: 'codex-fast', reasoning_effort: 'low', preferred_account_mode: 'auto', preferred_account: '' });

  const quick = await openModelModal(app, {
    hooks: fixture.hooks, mode: 'from_upstream', targetThread: null,
    upstreamThread: { id: 'up1', preferred_engine: 'codex', preferred_model: 'codex-pro', preferred_effort: 'high', preferred_account_mode: 'fixed', preferred_account: 'x1' },
  });
  assert.match(quick.querySelector('.wr-model-trigger').textContent, /codex · codex-pro · high/);
  app.setResponder(() => jsonReply({ relay: { id: 'quick', status: 'waiting' } }));
  fillAndSubmit(app, quick);
  await flush();
  const quickBody = app.calls.find((call) => call.path === '/api/threads/up1/relays').body;
  assert.equal(quickBody.create_target, true);
  assert.deepEqual({
    engine: quickBody.engine, model: quickBody.model, reasoning_effort: quickBody.reasoning_effort,
    preferred_account_mode: quickBody.preferred_account_mode, preferred_account: quickBody.preferred_account,
  }, { engine: 'codex', model: 'codex-pro', reasoning_effort: 'high', preferred_account_mode: 'fixed', preferred_account: 'x1' });

  const target = await openModelModal(app, {
    hooks: fixture.hooks, targetThread: { id: 'down1', preferred_engine: 'codex', preferred_model: 'codex-mini', preferred_effort: 'low' },
  });
  // 不展开、不改模型，仅修改指令后直接提交，也必须携带已初始化的五字段。
  app.setResponder(() => jsonReply({ relay: { id: 'target', status: 'waiting' } }));
  fillAndSubmit(app, target);
  await flush();
  const targetBody = app.calls.find((call) => call.path === '/api/threads/down1/relays').body;
  assert.deepEqual({
    engine: targetBody.engine, model: targetBody.model, reasoning_effort: targetBody.reasoning_effort,
    preferred_account_mode: targetBody.preferred_account_mode, preferred_account: targetBody.preferred_account,
  }, { engine: 'codex', model: 'codex-mini', reasoning_effort: 'low', preferred_account_mode: 'auto', preferred_account: '' });

  const updated = [];
  const returnedTarget = { id: 'down1', preferred_engine: 'codex', preferred_model: 'codex-max', preferred_effort: 'high' };
  const edit = await openModelModal(app, {
    hooks: { ...fixture.hooks, onTargetThreadUpdated(thread) { updated.push(thread); } },
    mode: 'edit', upstreamThread: { id: 'upstream', preferred_engine: 'agy', preferred_model: 'neon-low' },
    targetThread: { id: 'down1', preferred_engine: 'codex', preferred_model: 'codex-pro', preferred_effort: 'high' },
    relay: { id: 'r1', watch_thread_ids: ['up1'], prompt: '旧指令', handoff_mode: 'summary' },
  });
  assert.match(edit.querySelector('.wr-model-trigger').textContent, /codex · codex-pro · high/);
  assertHandoffOptions(edit, 'links');
  // 编辑模式同样在不改模型时提交目标线程的完整五字段。
  app.setResponder(() => jsonReply({ relay: { id: 'r1', status: 'waiting' }, target_thread: returnedTarget }));
  edit.querySelector('[data-wr-action="submit"]').click();
  await flush();
  const patch = app.calls.find((call) => call.path === '/api/threads/down1/relays/r1').body;
  assert.deepEqual({
    engine: patch.engine, model: patch.model, reasoning_effort: patch.reasoning_effort,
    preferred_account_mode: patch.preferred_account_mode, preferred_account: patch.preferred_account,
  }, { engine: 'codex', model: 'codex-pro', reasoning_effort: 'high', preferred_account_mode: 'auto', preferred_account: '' });
  assert.equal(patch.handoff_mode, 'links');
  assert.deepEqual(updated, [returnedTarget]);
}

// 包装形式 { hooks, ...顶层回调 }：编辑/触发/取消均保留宿主同步与刷新，且内层 hooks 优先。
async function testWaitingBannerWrappedOptionsCallbacks() {
  const app = boot();
  const host = app.document.createElement('div');
  app.document.body.appendChild(host);
  const thread = {
    id: 'down1',
    waiting_relay: { relay_id: 'r1', status: 'waiting', watch_thread_ids: ['up1'], prompt_preview: '继续' },
  };
  const edits = [];
  const mutations = [];
  const refreshes = [];
  const options = {
    hooks: { getThreads: () => [{ id: 'up1', title: '上游' }] },
    onEditRelay(relay, target) { edits.push({ relay, target }); },
    onRelayMutated(relay, tid) { mutations.push({ relay, tid }); },
    onRefresh(kind, tid) { refreshes.push({ kind, tid }); },
  };
  app.api.renderWaitingBanner(host, thread, options);
  host.querySelector('[data-wr-action="edit"]').click();
  assert.equal(edits.length, 1, '包装形式不得丢失顶层 onEditRelay');
  assert.equal(edits[0].relay.id, 'r1');
  assert.equal(edits[0].target.id, 'down1');
  assert.equal(app.document.getElementById('wr-relay-modal'), null, '宿主接管编辑时不得再打开兜底弹窗');

  app.setResponder(() => jsonReply({ ok: true, relay: { id: 'r1', status: 'triggered' } }));
  host.querySelector('[data-wr-action="trigger"]').click();
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(mutations.at(-1))),
    { relay: null, tid: 'down1' }, '触发成功后必须回调顶层 onRelayMutated 清理等待态');
  assert.deepEqual(refreshes.at(-1), { kind: 'trigger_now', tid: 'down1' }, '触发成功必须回调顶层 onRefresh');

  app.api.renderWaitingBanner(host, thread, options);
  app.setResponder(() => jsonReply({ ok: true, relay: { id: 'r1', status: 'cancelled' } }));
  host.querySelector('[data-wr-action="cancel"]').click();
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(mutations.at(-1))),
    { relay: null, tid: 'down1' }, '取消成功后必须回调顶层 onRelayMutated 清理等待态');
  assert.deepEqual(refreshes.at(-1), { kind: 'relay_cancelled', tid: 'down1' }, '取消成功必须回调顶层 onRefresh');

  // 同名回调冲突时明确以内存 hooks 为优先，旧式顶层 hooks 调用仍保持原行为。
  const priorityHost = app.document.createElement('div');
  app.document.body.appendChild(priorityHost);
  const winners = [];
  app.api.renderWaitingBanner(priorityHost, {
    id: 'down2', waiting_relay: { relay_id: 'r2', status: 'waiting', watch_thread_ids: ['up1'] },
  }, {
    onEditRelay() { winners.push('outer'); },
    hooks: { onEditRelay() { winners.push('inner'); } },
  });
  priorityHost.querySelector('[data-wr-action="edit"]').click();
  assert.deepEqual(winners, ['inner'], '包装调用同名回调必须内层 hooks 优先');
}

// 仅使用 engine/model/reasoning_effort 别名时，模型变化也必须刷新等待横条。
async function testWaitingBannerAliasModelRefresh() {
  const app = boot();
  const host = app.document.createElement('div');
  app.document.body.appendChild(host);
  let thread = {
    id: 'down1', engine: 'agy', model: 'neon-high', reasoning_effort: 'high',
    waiting_relay: { relay_id: 'r1', status: 'waiting', watch_thread_ids: ['up1'] },
  };
  app.api.renderWaitingBanner(host, thread, {});
  assert.match(host.querySelector('.wr-wait-model-full').textContent, /agy · neon-high · high/);
  const changes = [
    ['engine', 'codex'], ['model', 'neon-low'], ['reasoning_effort', 'low'],
  ];
  changes.forEach(([key, value]) => {
    thread = { ...thread, [key]: value };
    app.api.renderWaitingBanner(host, thread, {});
    assert.ok(host.querySelector('.wr-wait-model-full').textContent.includes(value),
      '别名字段 ' + key + ' 变更后横条必须立即刷新');
  });
  assert.match(host.querySelector('.wr-wait-model-full').textContent, /codex · neon-low · low/);
}

// 等待横条展示目标模型摘要，五项偏好变化均触发刷新；编辑回退保留 handoff_mode。
async function testWaitingBannerModelSummaryRefreshAndHandoff() {
  const app = boot();
  const host = app.document.createElement('div');
  app.document.body.appendChild(host);
  const fixture = modelFixture();
  const formatted = [];
  const thread = {
    id: 'down1', preferred_engine: 'agy', preferred_model: 'neon-high', preferred_effort: 'high',
    preferred_account_mode: 'fixed', preferred_account: 'a2',
    waiting_relay: { relay_id: 'r1', status: 'waiting', watch_thread_ids: ['up1'], handoff_mode: 'summary', prompt_preview: '继续' },
  };
  const hooks = { ...fixture.hooks, formatModelChoice(choice) {
    formatted.push(choice);
    return {
      summary: choice.engine + ' · ' + choice.model + ' · High',
      compact: '目标：' + choice.model,
      accountBadge: '锁定 · 账号乙',
    };
  } };
  app.api.renderWaitingBanner(host, thread, { hooks });
  let banner = host.querySelector('.wr-wait-banner');
  assert.equal(banner.querySelector('.wr-wait-model-full').textContent,
    'agy · neon-high · High · 锁定 · 账号乙', '展开态必须保留完整摘要、思考深度与锁定账号徽标');
  assert.equal(banner.querySelector('.wr-wait-model-compact').textContent, '目标：neon-high',
    '折叠态必须优先使用宿主提供的精简 compact 摘要');
  assert.equal(formatted[0].preferred_account, 'a2');
  banner.querySelector('.wr-wait-toggle').click();
  assert.equal(banner.querySelector('.wr-wait-model-compact').textContent, '目标：neon-high',
    '折叠后仅展示精简摘要，不混入深度与账号徽标');
  banner.querySelector('.wr-wait-toggle').click();
  assert.equal(banner.querySelector('.wr-wait-model-full').textContent,
    'agy · neon-high · High · 锁定 · 账号乙', '再次展开仍展示完整摘要与锁定账号');
  banner.querySelector('.wr-wait-toggle').click();
  app.sessionStore.delete('tailai_wr_banner_collapsed_r1');
  banner.querySelector('.wr-wait-toggle').click();
  app.sessionStore.delete('tailai_wr_banner_collapsed_r1');
  banner.querySelector('.wr-wait-toggle').click();
  ['preferred_engine', 'preferred_model', 'preferred_effort', 'preferred_account_mode', 'preferred_account'].forEach((key) => {
    const before = formatted.length;
    const next = { ...thread, [key]: 'changed-' + key };
    app.api.renderWaitingBanner(host, next, { hooks });
    assert.ok(formatted.length > before, key + ' 必须进入 renderSig');
  });
  app.api.renderWaitingBanner(host, thread, { hooks });
  banner = host.querySelector('.wr-wait-banner');
  banner.querySelector('[data-wr-action="edit"]').click();
  const modal = app.document.getElementById('wr-relay-modal');
  assertHandoffOptions(modal, 'links');

  // 无 format hook 时内置摘要包含账号，折叠态仍保留引擎·模型。
  const fallbackHost = app.document.createElement('div');
  app.document.body.appendChild(fallbackHost);
  app.api.renderWaitingBanner(fallbackHost, thread, {});
  banner = fallbackHost.querySelector('.wr-wait-banner');
  assert.match(banner.querySelector('.wr-wait-model-full').textContent, /agy · neon-high · high · 账号 a2/);
  banner.querySelector('.wr-wait-toggle').click();
  assert.match(banner.querySelector('.wr-wait-model-compact').textContent, /agy · neon-high/);

  // 横条内编辑保存：宿主未返回 target_thread 时补上最新目标偏好，供横条与底栏即时同步。
  const editHost = app.document.createElement('div');
  app.document.body.appendChild(editHost);
  const mutations = [];
  const newThread = { id: 'down1', preferred_engine: 'codex', preferred_model: 'gpt-5-codex', preferred_effort: 'high' };
  app.api.renderWaitingBanner(editHost, thread, { onRelayMutated(relay) { mutations.push(relay); } });
  editHost.querySelector('[data-wr-action="edit"]').click();
  app.setResponder(() => jsonReply({ relay: { id: 'r1', status: 'waiting' }, target_thread: newThread }));
  app.document.getElementById('wr-relay-modal').querySelector('[data-wr-action="submit"]').click();
  await flush();
  assert.equal(mutations.length, 1, '横条编辑保存后必须同步变更');
  assert.deepEqual(mutations[0].target_thread, newThread, 'onRelayMutated 必须收到最新目标线程偏好');
  assert.equal(mutations[0].id, 'r1', '补传目标线程时保留原 relay 字段');
}

// 保存后的 target_thread 偏好合并到既有目标与活跃对象。
async function testApplySavedRelayMergesTargetModelPrefs() {
  const app = boot();
  const active = { id: 'down1', title: '目标' };
  const state = { threads: [active], activeThreadId: 'down1', activeThread: active };
  app.api.applySavedRelayToState(state, { relay_id: 'r1', status: 'waiting', target_thread_id: 'down1', watch_thread_ids: ['up1'] }, null, '');
  app.api.applySavedRelayToState(state, {
    relay_id: 'r1', status: 'waiting', target_thread_id: 'down1', watch_thread_ids: ['up1'],
    target_thread: {
      id: 'down1', preferred_engine: 'codex', preferred_model: 'codex-fast', preferred_effort: 'high',
      preferred_account_mode: 'fixed', preferred_account: 'x1',
      permission_mode: 'delegate', subagent_override: 'reviewer',
    },
  }, null, '');
  assert.equal(active.preferred_engine, 'codex');
  assert.equal(active.preferred_model, 'codex-fast');
  assert.equal(active.preferred_effort, 'high');
  assert.equal(active.preferred_account_mode, 'fixed');
  assert.equal(active.preferred_account, 'x1');
  assert.equal(active.permission_mode, 'delegate');
  assert.equal(active.subagent_override, 'reviewer');
  assert.equal(state.threads[0], active);
  const created = {
    id: 'down2', title: '新建下游',
    preferred_engine: 'codex', preferred_model: 'codex-fast', preferred_effort: 'high',
    preferred_account_mode: 'fixed', preferred_account: 'x1',
    permission_mode: 'plan', subagent_override: 'reviewer',
  };
  const beforeActive = state.activeThread;
  app.api.applySavedRelayToState(state, {
    relay_id: 'r2', status: 'waiting', target_thread_id: 'down2', watch_thread_ids: ['up2'],
  }, created, '');
  const createdEntry = state.threads.find(item => item.id === 'down2');
  assert.equal(state.activeThreadId, 'down2', '传入 newThread 时必须同步切换活跃会话 ID');
  assert.equal(state.activeThread, createdEntry, '传入 newThread 时必须同步切换活跃对象');
  assert.notEqual(state.activeThread, beforeActive, '新建下游不得继续指向原活跃会话');
  assert.equal(createdEntry.waiting_relay.relay_id, 'r2');
  for (const key of ['preferred_engine', 'preferred_model', 'preferred_effort', 'preferred_account_mode', 'preferred_account',
    'permission_mode', 'subagent_override']) {
    assert.equal(state.activeThread[key], created[key], '切入 newThread 时必须保留偏好字段：' + key);
  }
}

// 独立提取五个纯函数，验证 applySavedRelayToState 不依赖外部助手且终态清除安全。
async function testApplySavedRelaySelfContainedClear() {
  function extract(startMarker, endMarker) {
    const start = SOURCE.indexOf(startMarker);
    const end = SOURCE.indexOf(endMarker, start + startMarker.length);
    assert.ok(start >= 0 && end > start, '无法定位单函数提取片段：' + startMarker);
    return SOURCE.slice(start, end);
  }
  const cleanIdSource = extract('  function cleanIdList(', '  // 过长 ID');
  const shortIdSource = extract('  function shortId(', '  function clampInt(');
  const buildSummarySource = extract('  function buildWaitingRelaySummary(', '  // 在 state.threads 中按 id');
  const findThreadSource = extract('  function findThreadById(', '  // ===== 对外辅助 2');
  const applySavedSource = extract('  function applySavedRelayToState(', '  // ===== 对外辅助 3');
  assert.doesNotMatch(applySavedSource, /\b(?:resultTargetForSync|mergeThreadModelPrefs)\s*\(/,
    'applySavedRelayToState 必须完全自包含');
  const applySavedRelayToState = vm.runInNewContext(
    '(()=>{' + cleanIdSource + shortIdSource + buildSummarySource + findThreadSource + applySavedSource
      + 'return applySavedRelayToState;})()',
    {},
  );
  const target = { id: 'd1', waiting_relay: { relay_id: 'r1', status: 'waiting' } };
  const state = { threads: [target], activeThreadId: 'd1', activeThread: target };
  assert.doesNotThrow(() => applySavedRelayToState(state, null, null, 'd1'));
  assert.equal(target.waiting_relay, null, '独立提取的清除路径必须清理目标条目');
  assert.equal(state.activeThread.waiting_relay, null, '独立提取的清除路径必须清理活跃对象');
}

// ===== 执行模式：三选项渲染/切换与四种打开方式的默认继承 =====
async function testPermissionModeControlAndInheritance() {
  const app = boot();
  const threads = [{ id: 'up1', title: '上游' }];
  const cases = [
    {
      name: 'from_upstream', initial: 'plan',
      opts: { mode: 'from_upstream', upstreamThread: { id: 'up1', permission_mode: 'plan' }, targetThread: { id: 'down1', permission_mode: 'delegate' } },
    },
    {
      name: 'for_target', initial: 'delegate',
      opts: { mode: 'for_target', upstreamThread: { id: 'up1', permission_mode: 'plan' }, targetThread: { id: 'down1', permission_mode: 'delegate' } },
    },
    {
      name: 'edit', initial: 'plan',
      opts: { mode: 'edit', relay: { id: 'r1', target_thread_id: 'down1', watch_thread_ids: ['up1'], prompt: '旧指令' }, upstreamThread: { id: 'up1', permission_mode: 'delegate' }, targetThread: { id: 'down1', permission_mode: 'plan' } },
    },
    {
      name: 'blankTarget', initial: 'delegate',
      opts: { mode: 'for_target', targetThread: null, draftConfig: { permission_mode: 'delegate' } },
    },
    { name: 'invalid', initial: 'auto', opts: { mode: 'for_target', targetThread: { id: 'down1', permission_mode: 'yolo' } } },
  ];
  for (const item of cases) {
    const mask = app.api.openRelayModal({ threads, ...item.opts });
    assertPermissionOptions(mask, item.initial);
    assert.equal(app.calls.filter((call) => call.method === 'GET').length, 0,
      item.name + ' 已有合法来源时不得额外补拉详情');
    mask.querySelector('[data-wr-action="close"]').click();
  }
  const switched = app.api.openRelayModal({
    mode: 'for_target', targetThread: { id: 'down1', permission_mode: 'auto' }, threads,
  });
  ['plan', 'delegate', 'auto'].forEach((mode) => {
    switched.querySelector('[data-wr-permission-mode="' + mode + '"]').click();
    assertPermissionOptions(switched, mode);
  });
}

// ===== 执行模式：活跃会话状态兼容、详情异步补拉与用户选择/关闭竞态 =====
async function testPermissionModeLiveStateAndAsyncFallback() {
  const app = boot();
  const threads = [{ id: 'up1', title: '上游' }];
  const openTarget = (hooks = {}, extra = {}) => app.api.openRelayModal({
    mode: 'for_target', targetThread: { id: 'down1' }, threads, hooks, ...extra,
  });
  let state = { activeThreadId: 'down1', activeThread: { id: 'down1' }, permissionMode: 'plan' };
  let mask = openTarget({ getState: () => state });
  assertPermissionOptions(mask, 'plan');
  assert.equal(app.calls.length, 0, '活跃会话控件状态可直接继承，无需请求');
  mask.remove();
  state = { activeThreadId: 'down1', activeThread: { id: 'down1', permission_mode: 'delegate' }, permissionMode: 'plan' };
  app.window.state = state;
  mask = openTarget();
  assertPermissionOptions(mask, 'delegate', '活跃线程字段优先于控件状态');
  assert.equal(app.calls.length, 0, 'window.state 活跃线程字段可直接继承');
  mask.remove();
  app.window.state = { activeThreadId: 'other', activeThread: { id: 'other', permission_mode: 'plan' }, permissionMode: 'plan' };
  mask = openTarget({ lookupThread: (id) => ({ id, permission_mode: 'delegate' }) });
  assertPermissionOptions(mask, 'delegate');
  assert.equal(app.calls.length, 0, '完整会话查询 hook 可直接继承');
  mask.remove();

  mask = openTarget({ getThreadDetail: async () => ({ thread: { id: 'down1', permission_mode: 'plan' } }) });
  await flush();
  assertPermissionOptions(mask, 'plan', '宿主详情加载能力可补齐未知模式');
  assert.equal(app.calls.length, 0, '宿主详情 hook 不应重复调用全局请求出口');
  mask.remove();

  // 模拟浏览器真实挂载环境；旧沙箱没有 window.fetch，保持零额外 GET。
  app.window.fetch = () => Promise.resolve({});
  app.window.state = { activeThreadId: 'down1', activeThread: { id: 'down1' }, permissionMode: 'auto' };
  mask = openTarget();
  assertPermissionOptions(mask, 'auto');
  assert.equal(app.calls.length, 0, '已知活跃会话就是 auto 时不得补拉详情');
  mask.remove();
  app.window.state = { activeThreadId: 'other', activeThread: { id: 'other' }, permissionMode: 'plan' };

  let resolveDetail;
  app.setResponder(() => new Promise((resolve) => { resolveDetail = resolve; }));
  mask = openTarget();
  assertPermissionOptions(mask, 'auto', '详情返回前先展示默认模式');
  const getCall = app.calls.find((call) => call.method === 'GET' && call.path === '/api/threads/down1');
  assert.ok(getCall, '裁剪字段必须静默补拉目标会话详情');
  resolveDetail(jsonReply({ thread: { id: 'down1', permission_mode: 'plan' } }));
  await flush();
  assertPermissionOptions(mask, 'plan', '异步详情返回后同步选中态与说明');
  assert.equal(app.toasts.length, 0, '补拉不得弹提示');
  mask.remove();

  resolveDetail = null;
  mask = openTarget();
  mask.querySelector('[data-wr-permission-mode="delegate"]').click();
  resolveDetail(jsonReply({ thread: { id: 'down1', permission_mode: 'plan' } }));
  await flush();
  assertPermissionOptions(mask, 'delegate', '用户手动切换后不得被在途详情覆盖');
  fillAndSubmit(app, mask);
  await flush();
  assert.equal(app.calls.filter((call) => call.method === 'POST').at(-1).body.permission_mode, 'delegate');

  resolveDetail = null;
  mask = openTarget();
  mask.querySelector('[data-wr-action="close"]').click();
  resolveDetail(jsonReply({ thread: { id: 'down1', permission_mode: 'plan' } }));
  await flush();
  assert.equal(app.document.getElementById('wr-relay-modal'), null, '关闭后补拉不得重新打开或修改弹窗');

  app.setResponder(() => { throw new Error('详情读取失败'); });
  mask = openTarget();
  await flush();
  assertPermissionOptions(mask, 'auto', '补拉失败保持默认模式');
  assert.equal(app.toasts.length, 0, '补拉失败必须静默忽略');
  assert.equal(mask.querySelector('.wr-modal-error').hidden, true, '补拉失败不得污染提交错误区');
}

// ===== 执行模式：四种提交路径携带新值，目标会话回调与空白草稿覆盖 =====
async function testPermissionModeFourPayloadsAndTargetCallback() {
  const cases = [
    { mode: 'from_upstream', initial: 'plan', picked: 'auto', upstreamThread: { id: 'up1', permission_mode: 'plan' }, path: '/api/threads/up1/relays', method: 'POST' },
    { mode: 'for_target', initial: 'auto', picked: 'plan', targetThread: { id: 'down1', permission_mode: 'auto' }, path: '/api/threads/down1/relays', method: 'POST' },
    { mode: 'edit', initial: 'delegate', picked: 'plan', targetThread: { id: 'down1', permission_mode: 'delegate' }, relay: { id: 'r1', target_thread_id: 'down1', watch_thread_ids: ['up1'], prompt: '旧指令' }, path: '/api/threads/down1/relays/r1', method: 'PATCH' },
    { mode: 'for_target', initial: 'plan', picked: 'delegate', targetThread: null, draftConfig: { permission_mode: 'plan', workspace_dir: '/tmp/ws' }, path: '/api/relays', method: 'POST' },
  ];
  for (const item of cases) {
    const app = boot();
    const updated = [];
    const mask = app.api.openRelayModal({
      mode: item.mode, upstreamThread: item.upstreamThread, targetThread: item.targetThread,
      relay: item.relay, draftConfig: item.draftConfig, threads: [{ id: 'up1', title: '上游' }],
      hooks: { onTargetThreadUpdated: (target) => updated.push(target) },
    });
    assertPermissionOptions(mask, item.initial);
    mask.querySelector('[data-wr-permission-mode="' + item.picked + '"]').click();
    app.setResponder(() => jsonReply({
      relay: { id: 'r2', status: 'waiting' },
      target_thread: { id: item.targetThread ? 'down1' : 'new1', permission_mode: item.picked, subagent_override: 'reviewer' },
    }));
    fillAndSubmit(app, mask);
    await flush();
    const call = app.calls.find((entry) => entry.path === item.path && entry.method === item.method);
    assert.ok(call, item.mode + ' 必须发出对应请求');
    assert.equal(call.body.permission_mode, item.picked, item.mode + ' 必须携带弹窗新选的执行模式');
    if (item.targetThread || item.draftConfig) {
      assert.deepEqual(JSON.parse(JSON.stringify(updated)),
        [{ id: item.targetThread ? 'down1' : 'new1', permission_mode: item.picked, subagent_override: 'reviewer' }],
        item.mode + ' 保存后必须同步目标会话回调');
    } else {
      assert.equal(updated.length, 0, '快捷接力不得误报已有目标更新');
    }
    if (item.draftConfig) {
      assert.equal(call.body.workspace_dir, '/tmp/ws', '其余空白草稿字段仍须透传');
    }
  }
}

// ===== 等待横条：执行模式胶囊与模式变更签名刷新 =====
async function testWaitingBannerPermissionModePillAndRefresh() {
  const app = boot();
  const host = app.document.createElement('div');
  const thread = {
    id: 'down1', permission_mode: 'plan', preferred_engine: 'agy', preferred_model: 'neon-high',
    waiting_relay: { relay_id: 'r1', status: 'waiting', watch_thread_ids: ['up1'], watch_titles: ['上游'] },
  };
  app.api.renderWaitingBanner(host, thread, {});
  let pill = host.querySelector('.wr-wait-mode');
  assert.ok(pill, '等待横条必须展示执行模式胶囊');
  assert.equal(pill.textContent, '只读规划');
  assert.equal(pill.getAttribute('data-wr-permission-mode'), 'plan');
  assert.equal(pill.getAttribute('aria-label'), '执行模式：只读规划');
  const headChildren = pill.parentNode.children;
  assert.equal(headChildren.indexOf(pill), headChildren.indexOf(host.querySelector('.wr-wait-model')) + 1,
    '模式胶囊必须紧邻模型胶囊');
  const oldPill = pill;
  app.api.renderWaitingBanner(host, thread, {});
  assert.equal(host.querySelector('.wr-wait-mode'), oldPill, '相同模式签名不得重复重建');
  thread.permission_mode = 'delegate';
  app.api.renderWaitingBanner(host, thread, {});
  pill = host.querySelector('.wr-wait-mode');
  assert.notEqual(pill, oldPill, '模式变更必须进入渲染签名并刷新节点');
  assert.equal(pill.textContent, '主审子做');
  thread.permission_mode = 'yolo';
  app.api.renderWaitingBanner(host, thread, {});
  assert.equal(host.querySelector('.wr-wait-mode'), null, '非法模式不得展示胶囊');
  thread.permission_mode = 'auto';
  app.api.renderWaitingBanner(host, thread, {});
  assert.equal(host.querySelector('.wr-wait-mode').textContent, '读写执行');
}

// ===== 接力附件：粘贴 / 选择 / 拖拽 / 缩略图 / 移除 =====
async function testRelayAttachmentInteractions() {
  const app = boot();
  const { api, document } = app;
  const mask = api.openRelayModal({
    mode: 'for_target', targetThread: { id: 'down1' },
    threads: [{ id: 'u1', title: '上游' }],
  });
  const prompt = mask.querySelector('.wr-prompt');
  const input = mask.querySelector('.wr-att-input');
  assert.equal(input.type, 'file');
  assert.equal(input.multiple, true);
  assert.equal(mask.querySelector('[data-wr-action="pick-files"]').type, 'button');
  assert.ok(mask.textContent.includes('最多 8 个 / 200 MiB'));

  // clipboardData.files 优先：图片生成缩略图并显示文件名。
  const paste = new FakeEvent('paste', { bubbles: true, cancelable: true });
  paste.clipboardData = { files: [{ name: '截图.png', type: 'image/png', size: 5, text: 'png' }], items: [] };
  prompt.dispatchEvent(paste);
  assert.equal(paste.defaultPrevented, true, '附件粘贴必须阻止默认文本插入');
  assert.deepEqual(mask.querySelectorAll('.wr-att-chip').map((chip) => chip.textContent), ['截图.png×']);
  assert.equal(mask.querySelector('.wr-att-thumb').src, 'blob:wr-test-1');

  // files 为空时回退 items，getAsFile 为 null 的条目被过滤。
  const itemPaste = new FakeEvent('paste', { bubbles: true, cancelable: true });
  itemPaste.clipboardData = {
    files: [],
    items: [
      { kind: 'string', getAsFile: () => null },
      { kind: 'file', getAsFile: () => ({ name: '说明.txt', type: 'text/plain', size: 3, text: 'txt' }) },
    ],
  };
  dialogPaste(mask, itemPaste);
  assert.equal(mask.querySelectorAll('.wr-att-chip').length, 2, 'dialog 粘贴也应接入附件队列');

  // 选择文件：input change 接入队列，并清空 input 以便重复选择。
  input.files = [{ name: '数据.json', type: 'application/json', size: 2, text: '{}' }];
  input.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  assert.equal(input.value, '');
  assert.equal(mask.querySelectorAll('.wr-att-chip').length, 3);

  // 拖拽：高亮态随 dragover 出现，drop 阻止冒泡并添加附件。
  const drag = new FakeEvent('dragenter', { bubbles: true, cancelable: true });
  drag.dataTransfer = { files: [], types: ['Files'] };
  mask.querySelector('.wr-modal').dispatchEvent(drag);
  assert.equal(mask.querySelector('.wr-field.is-dragover') !== null, true);
  const drop = new FakeEvent('drop', { bubbles: true, cancelable: true });
  drop.dataTransfer = { files: [{ name: '报告.pdf', type: 'application/pdf', size: 4, text: 'pdf' }], types: ['Files'] };
  mask.querySelector('.wr-modal').dispatchEvent(drop);
  assert.equal(drop.defaultPrevented, true);
  assert.equal(drop.cancelBubble, true, 'drop 不得继续冒泡到全局落区');
  assert.equal(mask.querySelector('.wr-field.is-dragover'), null);
  assert.equal(mask.querySelectorAll('.wr-att-chip').length, 4);
  assert.ok(mask.textContent.includes('报告.pdf'), '拖入文件必须显示文件名');

  // 单个移除：释放新图片 ObjectURL 并保留其余附件。
  mask.querySelector('[data-wr-remove-att="0"]').click();
  assert.equal(mask.querySelectorAll('.wr-att-chip').length, 3);
  assert.deepEqual(app.revoked, ['blob:wr-test-1']);
  assert.equal(mask.querySelector('.wr-att-thumb'), null);

  // 无文件的普通文本粘贴不得被拦截，避免干扰 IME 与文本输入。
  const textPaste = new FakeEvent('paste', { bubbles: true, cancelable: true });
  textPaste.clipboardData = { files: [], items: [{ kind: 'string', getAsFile: () => null }] };
  prompt.dispatchEvent(textPaste);
  assert.equal(textPaste.defaultPrevented, false);
  mask.querySelector('[data-wr-action="close"]').click();
}

function dialogPaste(mask, event) {
  mask.querySelector('.wr-modal').dispatchEvent(event);
}

// ===== 接力附件：数量 / 总字节超限时整体拒绝 =====
async function testRelayAttachmentLimits() {
  const app = boot();
  const { api } = app;
  const open = () => api.openRelayModal({
    mode: 'for_target', targetThread: { id: 'down1' }, threads: [{ id: 'u1' }],
  });
  const mask = open();
  const input = mask.querySelector('.wr-att-input');
  input.files = Array.from({ length: 9 }, (_, i) => ({ name: i + '.txt', size: 1, type: 'text/plain' }));
  input.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  assert.equal(mask.querySelectorAll('.wr-att-chip').length, 0, '超过 8 个时不得部分追加');
  assert.match(mask.querySelector('.wr-modal-error').textContent, /最多添加 8 个附件/);

  input.files = Array.from({ length: 8 }, (_, i) => ({ name: i + '.bin', size: 25 * 1024 * 1024 + 1, type: 'application/octet-stream' }));
  input.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  assert.equal(mask.querySelectorAll('.wr-att-chip').length, 0, '超过 200 MiB 时不得部分追加');
  assert.match(mask.querySelector('.wr-modal-error').textContent, /合计不能超过 200 MiB/);

  // 恰好达到两个上限时允许添加，已有附件也计入总数与总字节。
  input.files = Array.from({ length: 8 }, (_, i) => ({ name: i + '.bin', size: 25 * 1024 * 1024, type: 'application/octet-stream' }));
  input.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  assert.equal(mask.querySelectorAll('.wr-att-chip').length, 8);
  input.files = [{ name: 'extra.txt', size: 1, type: 'text/plain' }];
  input.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  assert.match(mask.querySelector('.wr-modal-error').textContent, /最多添加 8 个附件/);
  assert.equal(mask.querySelectorAll('.wr-att-chip').length, 8);
  mask.querySelector('[data-wr-action="close"]').click();
}

// ===== 接力附件：仅附件无文字可提交，payload + 原始 File 走 FormData =====
async function testRelayAttachmentOnlySubmit() {
  const app = boot();
  const { api, calls } = app;
  const mask = api.openRelayModal({
    mode: 'for_target', targetThread: { id: 'down1' }, threads: [{ id: 'u1' }],
  });
  mask.querySelector('[data-wr-action="submit"]').click();
  assert.match(mask.querySelector('.wr-modal-error').textContent, /请填写接力指令或添加至少一个附件/);
  mask.querySelector('.wr-cand').click();
  const input = mask.querySelector('.wr-att-input');
  const file = { name: '图片.png', size: 5, type: 'image/png' };
  input.files = [file];
  input.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  app.setResponder(() => jsonReply({ relay: { id: 'r1' } }));
  mask.querySelector('[data-wr-action="submit"]').click();
  await flush();
  await flush();
  const request = calls.find((call) => call.path === '/api/threads/down1/relays');
  assert.ok(request, '仅附件提交必须发出创建请求，实际请求：' + JSON.stringify(calls) + ' 弹窗错误：' + mask.querySelector('.wr-modal-error').textContent);
  assert.ok(request.form instanceof TestFormData, '附件提交必须使用 FormData');
  assert.equal(request.body.prompt, '请查看附件。', '仅附件时提交非空默认指令，兼容创建与编辑接口');
  assert.deepEqual(request.body.files, [file], 'files 必须保留原始 File');
  assert.equal(request.body.attachments, undefined, '不得再发送 Base64 attachments 字段');
  assert.equal(request.form.getAll('files')[0], file, 'FormData files 不得提前编码');
  assert.equal(app.document.getElementById('wr-relay-modal'), null);
  assert.deepEqual(app.revoked, ['blob:wr-test-1'], '成功关窗同样释放附件预览');
}

// ===== 接力附件：空白新对话与快捷接力均发送附件-only 创建载荷 =====
async function testRelayAttachmentCreateBranches() {
  const scenarios = [
    {
      name: 'blankTarget',
      open: (api) => api.openRelayModal({ mode: 'for_target', threads: [{ id: 'u1', title: '上游' }] }),
      path: '/api/relays',
    },
    {
      name: 'from_upstream',
      open: (api) => api.openRelayModal({
        mode: 'from_upstream', upstreamThread: { id: 'up1', title: '当前上游' },
        threads: [{ id: 'up1', title: '当前上游' }],
      }),
      path: '/api/threads/up1/relays',
    },
  ];
  for (const scenario of scenarios) {
    const app = boot();
    const { api, calls } = app;
    const mask = scenario.open(api);
    // 指令保持为空，仅添加附件；快捷模式已锁定当前上游。
    if (scenario.name === 'blankTarget') mask.querySelector('.wr-cand').click();
    const file = { name: '附件.txt', size: 5, type: 'text/plain' };
    mask.querySelector('.wr-att-input').files = [file];
    mask.querySelector('.wr-att-input').dispatchEvent(new FakeEvent('change', { bubbles: true }));
    app.setResponder(() => jsonReply({ relay: { id: 'r1' } }));
    mask.querySelector('[data-wr-action="submit"]').click();
    await flush();
    await flush();
    const request = calls.find((call) => call.path === scenario.path && call.method === 'POST');
    assert.ok(request, scenario.name + ' 必须发出创建请求，实际请求：' + JSON.stringify(calls));
    assert.ok(request.form instanceof TestFormData, scenario.name + ' 必须使用 FormData');
    assert.equal(request.body.create_target, true);
    assert.equal(request.body.prompt, '请查看附件。', '附件-only 创建也必须发送非空指令');
    assert.deepEqual(request.body.files.map(file => file.name), ['附件.txt'], scenario.name + ' 的 files 必须携带原始 File');
    assert.equal(request.body.files[0], file, scenario.name + ' 不得提前编码原始 File');
    assert.equal(request.body.attachments, undefined, '不得再发送 Base64 attachments 字段');
    assert.equal(app.document.getElementById('wr-relay-modal'), null);
  }
}

// ===== 接力附件：原始二进制 File 不做 FileReader / Base64 降级读取 =====
async function testRelayAttachmentRawFilePassthrough() {
  const app = boot();
  const { api, calls, sandbox } = app;
  delete sandbox.FileReader;
  const mask = api.openRelayModal({
    mode: 'for_target', targetThread: { id: 'down1' }, threads: [{ id: 'u1' }],
  });
  mask.querySelector('.wr-cand').click();
  const file = {
    name: '二进制.bin', size: 6, type: 'application/octet-stream',
    arrayBuffer: async () => { throw new Error('不得读取或编码附件'); },
  };
  mask.querySelector('.wr-att-input').files = [file];
  mask.querySelector('.wr-att-input').dispatchEvent(new FakeEvent('change', { bubbles: true }));
  app.setResponder(() => jsonReply({ relay: { id: 'r1' } }));
  mask.querySelector('[data-wr-action="submit"]').click();
  await flush();
  await flush();
  const request = calls.find((call) => call.path === '/api/threads/down1/relays');
  assert.ok(request.form instanceof TestFormData);
  assert.deepEqual(request.body.files, [file]);
  assert.equal(request.body.files[0], file, '原始 File 引用必须保持不变');
}

// ===== 接力附件：编辑态预加载、移除既有、追加新文件及 PATCH 契约 =====
async function testRelayAttachmentEditSubmit() {
  const app = boot();
  const { api, calls } = app;
  const relay = {
    id: 'r1', target_thread_id: 'down1', watch_thread_ids: ['u1'], prompt: '继续',
    attachments: [
      { rel_path: '.tailai_uploads/old.png', name: 'old.png', size: 5, mime: 'image/png', is_image: true },
      { rel_path: '.tailai_uploads/keep.txt', name: 'keep.txt', size: 3, mime: 'text/plain', is_image: false },
    ],
  };
  const mask = api.openRelayModal({ mode: 'edit', relay, threads: [{ id: 'u1' }] });
  assert.equal(mask.querySelectorAll('.wr-att-chip').length, 2, '编辑态必须预加载既有附件');
  assert.equal(mask.querySelectorAll('[data-wr-existing="true"]').length, 2);
  assert.equal(mask.querySelector('.wr-att-thumb').src, '/api/threads/down1/uploads/.tailai_uploads/old.png');
  mask.querySelector('[data-wr-remove-att="0"]').click();
  const input = mask.querySelector('.wr-att-input');
  const file = { name: '新增.txt', size: 3, type: 'text/plain' };
  input.files = [file];
  input.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  app.setResponder(() => jsonReply({ relay: { id: 'r1' } }));
  mask.querySelector('[data-wr-action="submit"]').click();
  await flush();
  const patch = calls.find((call) => call.method === 'PATCH');
  assert.ok(patch.form instanceof TestFormData);
  assert.deepEqual(patch.body.keep_attachments, ['.tailai_uploads/keep.txt']);
  assert.deepEqual(patch.body.new_attachments, []);
  assert.deepEqual(patch.body.files, [file]);
  assert.equal(patch.body.attachments, undefined, '编辑态不得误用创建态 attachments 字段');

  // targetThread.waiting_relay.attachments 也可作为编辑态回显来源。
  const fallback = api.openRelayModal({
    mode: 'edit', relay: { id: 'r2', target_thread_id: 'down2', watch_thread_ids: ['u1'], prompt: '' },
    targetThread: { id: 'down2', waiting_relay: { attachments: [relay.attachments[1]] } },
    threads: [{ id: 'u1' }],
  });
  assert.equal(fallback.querySelectorAll('.wr-att-chip').length, 1);
  fallback.querySelector('[data-wr-action="close"]').click();
}

// ===== 接力附件：编辑态附件-only 提交时补齐非空指令并保留附件字段 =====
async function testRelayAttachmentEditOnlySubmit() {
  // 分别覆盖仅保留既有附件、清空指令后仅新增附件两种场景。
  for (const scenario of ['existing', 'new']) {
    const app = boot();
    const { api, calls } = app;
    const existing = [{ rel_path: '.tailai_uploads/old.txt', name: 'old.txt', size: 3, mime: 'text/plain', is_image: false }];
    const relay = {
      id: 'r1', target_thread_id: 'down1', watch_thread_ids: ['u1'], prompt: '原指令',
      attachments: scenario === 'existing' ? existing : [],
    };
    const mask = api.openRelayModal({ mode: 'edit', relay, threads: [{ id: 'u1' }] });
    typeInto(mask.querySelector('.wr-prompt'), '');
    if (scenario === 'new') {
      const file = { name: '新增.txt', size: 3, type: 'text/plain' };
      mask.querySelector('.wr-att-input').files = [file];
      mask.querySelector('.wr-att-input').dispatchEvent(new FakeEvent('change', { bubbles: true }));
    }
    app.setResponder(() => jsonReply({ relay: { id: 'r1' } }));
    mask.querySelector('[data-wr-action="submit"]').click();
    await flush();
    await flush();
    const patch = calls.find((call) => call.method === 'PATCH');
    assert.ok(patch, scenario + ' 场景必须发送 PATCH');
    assert.equal(patch.body.prompt, '请查看附件。', 'PATCH 后端拒绝空指令，附件-only 必须发送非空兜底文案');
    assert.deepEqual(patch.body.keep_attachments, scenario === 'existing' ? ['.tailai_uploads/old.txt'] : []);
    assert.deepEqual(patch.body.new_attachments, []);
    assert.equal((patch.body.files || []).length, scenario === 'new' ? 1 : 0);
    if (scenario === 'new') assert.ok(patch.form instanceof TestFormData);
    assert.equal(patch.body.attachments, undefined, '编辑态不得发送创建态附件字段');
  }
}

// ===== 接力附件：关窗与重新打开均释放 ObjectURL =====
async function testRelayAttachmentObjectUrlCleanup() {
  const app = boot();
  const { api } = app;
  const mask = api.openRelayModal({
    mode: 'for_target', targetThread: { id: 'down1' }, threads: [{ id: 'u1' }],
  });
  mask.querySelector('.wr-att-input').files = [
    { name: '一.png', size: 1, type: 'image/png' },
    { name: '二.jpg', size: 1, type: 'image/jpeg' },
  ];
  mask.querySelector('.wr-att-input').dispatchEvent(new FakeEvent('change', { bubbles: true }));
  assert.deepEqual(app.revoked, []);
  mask.querySelector('[data-wr-remove-att="0"]').click();
  assert.deepEqual(app.revoked, ['blob:wr-test-1']);
  api.openRelayModal({ mode: 'for_target', targetThread: { id: 'down2' }, threads: [{ id: 'u1' }] });
  assert.deepEqual(app.revoked, ['blob:wr-test-1', 'blob:wr-test-2'], '单例重开也须关闭旧弹窗并释放预览');
  app.document.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(app.document.getElementById('wr-relay-modal'), null);
}

// ===== 等待横条：附件胶囊与数量/路径变更刷新签名 =====
async function testWaitingBannerAttachmentsSignature() {
  const app = boot();
  const { api, document } = app;
  const host = document.createElement('div');
  host.id = 'waitRelayTray';
  document.body.appendChild(host);
  const thread = {
    id: 'down1', waiting_relay: {
      relay_id: 'r1', status: 'waiting', watch_thread_ids: ['u1'], attachment_count: 1,
      attachments: [{ rel_path: '.tailai_uploads/a.png', name: 'a.png' }],
    },
  };
  api.renderWaitingBanner(host, thread, {});
  const banner = host.querySelector('.wr-wait-banner');
  assert.equal(banner.querySelector('.wr-wait-att').textContent, '附件 1');
  const firstSignature = banner.__wrSignature;
  thread.waiting_relay.attachment_count = 2;
  api.renderWaitingBanner(host, thread, {});
  assert.notEqual(banner.__wrSignature, firstSignature, '附件数量变化必须刷新签名');
  assert.equal(host.querySelector('.wr-wait-banner'), banner, '刷新复用既有横条节点');
  assert.equal(banner.querySelector('.wr-wait-att').textContent, '附件 2');
  const secondSignature = banner.__wrSignature;
  thread.waiting_relay.attachments = [{ rel_path: '.tailai_uploads/b.png', name: 'b.png' }];
  api.renderWaitingBanner(host, thread, {});
  assert.notEqual(banner.__wrSignature, secondSignature, '附件路径变化必须刷新签名');
}

// ===== 一键全选运行中：完整候选口径、搜索无关、二次取消与手动同步 =====
async function testSelectRunningCandidates() {
  const app = boot();
  const { api, document } = app;
  const threads = [
    { id: 'run1', title: '运行任务一', running: true },
    { id: 'run2', title: '运行任务二', last_status: 'running' },
    { id: 'idle1', title: '空闲任务' },
    { id: 'down1', title: '目标自身', running: true },
  ];
  const mask = api.openRelayModal({ mode: 'for_target', targetThread: threads[3], threads });
  const quick = mask.querySelector('[data-wr-action="select-running"]');
  const head = mask.querySelector('.wr-field-head');
  const card = (id) => mask.querySelector('[data-wr-cand="' + id + '"]');
  assert.ok(quick, '前置会话标题行必须提供一键全选运行中按钮');
  assert.equal(quick.type, 'button');
  assert.equal(quick.parentNode, head, '快捷按钮必须与前置会话标签同一标题行');
  assert.equal(head.firstChild.textContent, '前置会话（结束后触发）');
  assert.equal(head.lastChild, quick, '快捷按钮必须位于标题行右侧');
  assert.equal(quick.disabled, false);
  assert.equal(quick.textContent, '全选运行中 (2)', '两个运行中候选可全选，目标自身即使运行中也必须排除');
  assert.equal(quick.getAttribute('aria-pressed'), 'false');
  assert.equal(quick.classList.contains('is-selected'), false);
  assert.equal(mask.querySelector('[data-wr-cand="down1"]'), null, '目标自身不得进入候选列表');

  // 先制造错误提示，再验证一键全选会清除错误且不受搜索关键词限制。
  typeInto(mask.querySelector('.wr-prompt'), '汇总运行结果');
  mask.querySelector('[data-wr-action="submit"]').click();
  assert.equal(mask.querySelector('.wr-modal-error').hidden, false, '提交前应存在未选会话错误');
  typeInto(mask.querySelector('.wr-filter'), '运行任务一');
  assert.deepEqual(mask.querySelectorAll('.wr-cand').map((cand) => cand.getAttribute('data-wr-cand')), ['run1']);
  quick.click();
  assert.equal(mask.querySelector('.wr-modal-error').hidden, true, '一键全选后必须清除错误提示');
  assert.equal(mask.querySelector('.wr-filter').value, '运行任务一', '一键全选不得篡改搜索关键词');
  assert.equal(card('run1').classList.contains('is-selected'), true, '搜索命中的运行会话必须选中');
  typeInto(mask.querySelector('.wr-filter'), '');
  assert.equal(card('run2').classList.contains('is-selected'), true, '被搜索隐藏的运行会话也必须选中');
  assert.equal(card('idle1').classList.contains('is-selected'), false);
  assert.equal(quick.textContent, '已全选运行中 (2)');
  assert.equal(quick.getAttribute('aria-pressed'), 'true');
  assert.equal(quick.classList.contains('is-selected'), true);
  assert.equal(quick.disabled, false);

  // 已勾选的空闲会话必须保留；再次点击只取消两个可勾选的运行会话。
  card('idle1').click();
  assert.equal(card('idle1').classList.contains('is-selected'), true);
  quick.click();
  assert.equal(card('run1').classList.contains('is-selected'), false);
  assert.equal(card('run2').classList.contains('is-selected'), false);
  assert.equal(card('idle1').classList.contains('is-selected'), true, '二次取消必须保留非运行中会话');
  assert.equal(quick.textContent, '全选运行中 (2)');
  assert.equal(quick.getAttribute('aria-pressed'), 'false');
  assert.equal(quick.classList.contains('is-selected'), false);

  // 手动选中与取消运行会话都必须立即回写按钮态。
  quick.click();
  card('run1').click();
  assert.equal(quick.textContent, '全选运行中 (2)', '手动取消一个运行会话后按钮必须立即回退');
  assert.equal(quick.getAttribute('aria-pressed'), 'false');
  assert.equal(quick.classList.contains('is-selected'), false);
  card('run1').click();
  assert.equal(quick.textContent, '已全选运行中 (2)', '手动补齐运行会话后按钮必须立即恢复全选态');
  assert.equal(quick.getAttribute('aria-pressed'), 'true');
  assert.equal(document.getElementById('wr-relay-modal'), mask);

  // 无运行中会话时按钮置灰，点击无效且不选中空闲会话。
  const idleMask = api.openRelayModal({
    mode: 'for_target', targetThread: { id: 'down2' },
    threads: [{ id: 'idle2', title: '空闲甲' }, { id: 'idle3', title: '空闲乙' }],
  });
  const idleQuick = idleMask.querySelector('[data-wr-action="select-running"]');
  assert.equal(idleQuick.disabled, true);
  assert.equal(idleQuick.textContent, '暂无运行中');
  assert.equal(idleQuick.getAttribute('aria-pressed'), 'false');
  assert.equal(idleQuick.classList.contains('is-selected'), false);
  idleQuick.click();
  assert.equal(idleMask.querySelectorAll('.wr-cand.is-selected').length, 0, '置灰按钮不得产生选中副作用');

  // 排队与压缩使用同一活跃态胶囊口径，锁定上游保留且不重复计数。
  const activeMask = api.openRelayModal({
    mode: 'from_upstream', upstreamThread: { id: 'up-lock', title: '锁定上游', running: true },
    threads: [
      { id: 'up-lock', title: '锁定上游', running: true },
      { id: 'queued1', title: '排队任务', queued_count: 2 },
      { id: 'compact1', title: '压缩任务', compacting: true },
      { id: 'idle4', title: '空闲任务' },
    ],
  });
  const activeQuick = activeMask.querySelector('[data-wr-action="select-running"]');
  assert.equal(activeQuick.textContent, '全选运行中 (2)', '排队与压缩计入活跃态，锁定上游不重复计数');
  const queuedCard = activeMask.querySelector('[data-wr-cand="queued1"]');
  const compactCard = activeMask.querySelector('[data-wr-cand="compact1"]');
  const lockedCard = activeMask.querySelector('[data-wr-cand="up-lock"]');
  assert.match(queuedCard.querySelector('.wr-cand-status').textContent, /排队中/);
  assert.match(compactCard.querySelector('.wr-cand-status').textContent, /压缩中/);
  assert.ok(queuedCard.querySelector('.wr-cand-status').classList.contains('is-run'));
  assert.ok(compactCard.querySelector('.wr-cand-status').classList.contains('is-run'));
  activeQuick.click();
  assert.equal(lockedCard.classList.contains('is-selected'), true, '全选必须保留锁定上游');
  activeQuick.click();
  assert.equal(lockedCard.classList.contains('is-selected'), true, '取消全选必须保留锁定上游');
  assert.equal(lockedCard.disabled, true);
}

// ===== 宿主集成：提取真实 buildWaitRelayHooks，验证执行模式内存与底栏同步 =====
async function testBuildWaitRelayHooksPermissionModeSync() {
  // 只提取真实函数体执行，避免加载整个宿主时触碰无关 DOM 与网络初始化。
  const start = SHELL_SOURCE.indexOf('  function buildWaitRelayHooks()');
  const end = SHELL_SOURCE.indexOf('  // 等待横条停靠宿主', start);
  assert.ok(start >= 0 && end > start, '必须能定位真实 buildWaitRelayHooks 函数');
  const state = {
    threads: [
      { id: 'active1', permission_mode: 'auto', preferred_model: '旧模型' },
      { id: 'other1', permission_mode: 'delegate', preferred_model: '其他模型' },
    ],
    activeThreadId: 'active1',
    // 使用独立对象验证线程列表与活跃快照都会更新。
    activeThread: { id: 'active1', permission_mode: 'auto' },
    permissionMode: 'auto',
    uiPrefs: { last_permission_mode: 'delegate' },
    selectedEngine: 'agy', selectedModel: '', selectedEffort: '', selectedAccountMode: '', selectedAccount: '',
  };
  let modeRefreshes = 0;
  let controlRefreshes = 0;
  const restored = [];
  const sandbox = {
    state,
    restoreComposerChoice(...args) { restored.push(args); },
    syncControlsUI() { controlRefreshes++; sandbox.syncModeChip(); },
    syncModeChip() { modeRefreshes++; },
  };
  const buildWaitRelayHooks = vm.runInNewContext(
    '(() => {\n' + SHELL_SOURCE.slice(start, end) + '\nreturn buildWaitRelayHooks; })()', sandbox,
  );
  const hooks = buildWaitRelayHooks();
  hooks.onTargetThreadUpdated({ id: 'active1', permission_mode: 'plan', preferred_model: '新模型' });
  assert.equal(state.threads[0].permission_mode, 'plan', '目标线程条目必须同步执行模式');
  assert.equal(state.threads[0].preferred_model, '新模型', '原有模型偏好同步不得回归');
  assert.equal(state.activeThread.permission_mode, 'plan', '活跃线程快照必须同步执行模式');
  assert.equal(state.permissionMode, 'plan', '当前控件状态必须同步执行模式');
  assert.equal(modeRefreshes, 1, '必须经宿主刷新链路更新底栏模式芯片');
  assert.equal(controlRefreshes, 1, '必须调用宿主控件刷新函数');
  assert.equal(restored.length, 1, '模型偏好仍应走原宿主恢复链路');
  assert.equal(restored[0][3], false, '恢复模型选择不得触发全局偏好通知');
  assert.equal(state.threads[1].permission_mode, 'delegate', '不得污染非活跃会话的执行模式');
  assert.equal(state.threads[1].preferred_model, '其他模型', '不得污染非活跃会话的模型偏好');
  assert.equal(state.uiPrefs.last_permission_mode, 'delegate', '严禁改写全局默认执行模式');

  // 非活跃会话只更新自身条目，不改变当前控件或刷新底栏。
  hooks.onTargetThreadUpdated({ id: 'other1', permission_mode: 'auto', preferred_model: '离线新模型' });
  assert.equal(state.threads[1].permission_mode, 'auto', '非活跃目标条目仍须同步自身模式');
  assert.equal(state.threads[1].preferred_model, '离线新模型');
  assert.equal(state.activeThread.permission_mode, 'plan', '非活跃目标不得覆盖活跃快照');
  assert.equal(state.permissionMode, 'plan', '非活跃目标不得覆盖当前控件模式');
  assert.equal(modeRefreshes, 1, '非活跃目标不得刷新当前会话底栏');
  assert.equal(state.uiPrefs.last_permission_mode, 'delegate', '跨会话同步仍不得改写全局默认');

  // 非法模式与空回调必须被忽略，不能破坏已有合法状态。
  hooks.onTargetThreadUpdated({ id: 'active1', permission_mode: 'yolo' });
  hooks.onTargetThreadUpdated(null);
  assert.equal(state.threads[0].permission_mode, 'plan');
  assert.equal(state.activeThread.permission_mode, 'plan');
  assert.equal(state.permissionMode, 'plan');
  assert.equal(modeRefreshes, 1, '非法模式不得触发底栏刷新');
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
    testRelayModalEditHandoffModes,
    testRelayModalValidationAndDuplicateGuard,
    testTogglePushWhenDone,
    testReminderSettingsModal,
    testGlobalEventHandler,
    testMemorySyncHelpers,
    testRelayModalBlankTargetGlobalCreate,
    testCandidateDualRowCardsAndSearch,
    testSelectRunningCandidates,
    testBuildWaitRelayHooksPermissionModeSync,
    testDockedWaitingBannerLifecycle,
    testExecutionModelExpandCollapseAndFallback,
    testExecutionModelEngineSwitchClearsAndSearches,
    testExecutionModelSingleAgYGroupSixLevelsSearch,
    testExecutionModelAgYLevelsAndIndependentEffort,
    testExecutionModelAccountLockCycle,
    testExecutionModelFourModePayloads,
    testWaitingBannerWrappedOptionsCallbacks,
    testWaitingBannerAliasModelRefresh,
    testWaitingBannerModelSummaryRefreshAndHandoff,
    testApplySavedRelayMergesTargetModelPrefs,
    testApplySavedRelaySelfContainedClear,
    testPermissionModeControlAndInheritance,
    testPermissionModeLiveStateAndAsyncFallback,
    testPermissionModeFourPayloadsAndTargetCallback,
    testWaitingBannerPermissionModePillAndRefresh,
    testRelayAttachmentInteractions,
    testRelayAttachmentLimits,
    testRelayAttachmentOnlySubmit,
    testRelayAttachmentCreateBranches,
    testRelayAttachmentRawFilePassthrough,
    testRelayAttachmentEditSubmit,
    testRelayAttachmentEditOnlySubmit,
    testRelayAttachmentObjectUrlCleanup,
    testWaitingBannerAttachmentsSignature,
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
