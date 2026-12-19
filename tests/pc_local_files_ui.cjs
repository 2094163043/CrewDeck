'use strict';

// 本机导入会话随行文档与按需只读取件界面契约测试：直接拼接全部前端源码分片在 VM 沙箱执行。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const srcDir = path.join(root, 'static/src');
const srcFiles = fs.readdirSync(srcDir).filter((name) => name.endsWith('.js')).sort();
const sources = Object.fromEntries(srcFiles.map((name) => [name, fs.readFileSync(path.join(srcDir, name), 'utf8')]));
const bundleSource = srcFiles.map((name) => sources[name]).join('\n');
const css = fs.readFileSync(path.join(root, 'static/app.css'), 'utf8');
const shellSource = sources['10_shell_threads.js'];
const pcSource = sources['15_pc_local_files.js'];

const plain = (value) => JSON.parse(JSON.stringify(value));
const decodeEntities = (value) => String(value)
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'")
  .replace(/&amp;/g, '&');

class FakeClassList {
  constructor(owner) {
    this.owner = owner;
    this.names = new Set();
  }
  sync() {
    this.owner._className = Array.from(this.names).join(' ');
    this.owner.attributes.class = this.owner._className;
  }
  add(...list) {
    list.filter(Boolean).forEach((name) => this.names.add(name));
    this.sync();
  }
  remove(...list) {
    list.filter(Boolean).forEach((name) => this.names.delete(name));
    this.sync();
  }
  contains(name) {
    return this.names.has(name);
  }
  toggle(name, force) {
    const next = force === undefined ? !this.names.has(name) : Boolean(force);
    if (next) this.names.add(name);
    else this.names.delete(name);
    this.sync();
    return next;
  }
}

class FakeText {
  constructor(text) {
    this.nodeType = 3;
    this.textContent = String(text == null ? '' : text);
    this.children = [];
    this.parentNode = null;
  }
}

function parseAttributes(source, element) {
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let match;
  while ((match = re.exec(source || ''))) {
    const name = match[1];
    if (!name) continue;
    const raw = match[2] !== undefined ? match[2] : (match[3] !== undefined ? match[3] : (match[4] !== undefined ? match[4] : ''));
    element.setAttribute(name, decodeEntities(raw));
  }
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function parseHtmlInto(container, html) {
  container.children = [];
  container._text = '';
  const stack = [container];
  const source = String(html == null ? '' : html);
  const token = /<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let match;
  while ((match = token.exec(source))) {
    const parent = stack[stack.length - 1];
    if (match[5] !== undefined) {
      if (match[5]) {
        const text = new FakeText(decodeEntities(match[5]));
        text.parentNode = parent;
        parent.children.push(text);
      }
      continue;
    }
    const closing = Boolean(match[1]);
    const tag = match[2].toLowerCase();
    if (closing) {
      for (let index = stack.length - 1; index > 0; index--) {
        if (stack[index].tagName.toLowerCase() === tag) {
          stack.length = index;
          break;
        }
      }
      continue;
    }
    const element = new FakeElement(tag, container.ownerDocument);
    parseAttributes(match[3] || '', element);
    element.parentNode = parent;
    parent.children.push(element);
    if (!match[4] && !VOID_TAGS.has(tag)) stack.push(element);
  }
}

function serializeNode(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent;
  const tag = node.tagName.toLowerCase();
  const attrs = Object.assign({}, node.attributes || {});
  if (node._className) attrs.class = node._className;
  if (node.id) attrs.id = node.id;
  const attrHtml = Object.keys(attrs)
    .filter((name) => attrs[name] !== undefined && attrs[name] !== null)
    .map((name) => ` ${name}="${String(attrs[name]).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}"`)
    .join('');
  if (VOID_TAGS.has(tag)) return `<${tag}${attrHtml}>`;
  return `<${tag}${attrHtml}>${(node.children || []).map(serializeNode).join('')}</${tag}>`;
}

function matchesSelector(element, selector) {
  if (!element || element.nodeType !== 1) return false;
  const raw = String(selector || '').trim();
  if (!raw) return false;
  if (raw.includes(',')) return raw.split(',').some((part) => matchesSelector(element, part));
  const parts = raw.split(/\s+/).filter(Boolean);
  if (parts.length > 1) {
    if (!matchesSelector(element, parts[parts.length - 1])) return false;
    let parent = element.parentNode;
    for (let index = parts.length - 2; index >= 0; index--) {
      while (parent && !matchesSelector(parent, parts[index])) parent = parent.parentNode;
      if (!parent) return false;
      parent = parent.parentNode;
    }
    return true;
  }
  let rest = raw;
  const tagMatch = rest.match(/^([a-zA-Z][\w-]*)/);
  if (tagMatch) {
    if (element.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest) {
    if (rest.startsWith('#')) {
      const m = rest.match(/^#([\w-]+)/);
      if (!m || element.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith('.')) {
      const m = rest.match(/^\.([\w-]+)/);
      if (!m || !element.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith('[')) {
      const end = rest.indexOf(']');
      if (end < 0) return false;
      const inside = rest.slice(1, end).trim();
      rest = rest.slice(end + 1);
      const m = inside.match(/^([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?$/);
      if (!m) return false;
      const attrName = m[1];
      const expected = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4]);
      const actual = element.getAttribute(attrName);
      if (expected === undefined) {
        if (actual === null || actual === undefined) return false;
      } else if (String(actual) !== expected) {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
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
    this.style = {
      position: '',
      top: '',
      left: '',
      opacity: '',
      height: '',
      setProperty(name, value) { this[name] = value; },
      removeProperty(name) { delete this[name]; },
    };
    this._className = '';
    this._classNames = new Set();
    this._text = '';
    this._id = '';
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.scrollTop = 0;
    this.classList = new FakeClassList(this);
  }
  get id() { return this._id; }
  set id(value) {
    this._id = String(value || '');
    if (this.attributes) this.attributes.id = this._id;
  }
  get className() { return this._className; }
  set className(value) {
    this._className = String(value || '');
    this._classNames = new Set(this._className.split(/\s+/).filter(Boolean));
    this.classList.names = this._classNames;
    this.attributes.class = this._className;
  }
  get innerHTML() { return serializeNode(this).replace(/^<[^>]+>|<\/[^>]+>$/g, ''); }
  set innerHTML(value) { parseHtmlInto(this, value); }
  get outerHTML() { return serializeNode(this); }
  get textContent() { return this._text + this.children.map((child) => child.textContent).join(''); }
  set textContent(value) {
    this.children.forEach((child) => { child.parentNode = null; });
    this.children = [];
    this._text = String(value == null ? '' : value);
  }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.children.indexOf(this);
    return index >= 0 ? (this.parentNode.children[index + 1] || null) : null;
  }
  get isConnected() {
    let node = this;
    while (node) {
      if (node._isDocument) return true;
      node = node.parentNode;
    }
    return false;
  }
  setAttribute(name, value) {
    const key = String(name || '');
    const text = String(value == null ? '' : value);
    this.attributes[key] = text;
    if (key === 'id') this._id = text;
    else if (key === 'class') this.className = text;
    else if (key === 'hidden') this.hidden = true;
    else if (key === 'disabled') this.disabled = true;
    else if (key.startsWith('data-')) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = text;
    }
  }
  getAttribute(name) {
    const key = String(name || '');
    if (key === 'id') return this._id || null;
    if (key === 'class') return this._className || null;
    if (Object.prototype.hasOwnProperty.call(this.attributes, key)) return this.attributes[key];
    return null;
  }
  hasAttribute(name) { return this.getAttribute(name) !== null; }
  removeAttribute(name) {
    const key = String(name || '');
    delete this.attributes[key];
    if (key === 'hidden') this.hidden = false;
    else if (key === 'disabled') this.disabled = false;
    else if (key === 'id') this._id = '';
    else if (key.startsWith('data-')) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      delete this.dataset[camel];
    }
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  removeEventListener(type, listener) {
    const list = this.listeners.get(type) || [];
    const index = list.indexOf(listener);
    if (index >= 0) list.splice(index, 1);
  }
  appendChild(node) {
    if (!node) return node;
    if (node.parentNode && node.parentNode.removeChild && node.parentNode !== this) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.children.push(node);
    return node;
  }
  insertBefore(node, reference) {
    if (!reference) return this.appendChild(node);
    if (node.parentNode && node.parentNode.removeChild && node.parentNode !== this) node.parentNode.removeChild(node);
    const index = this.children.indexOf(reference);
    node.parentNode = this;
    if (index >= 0) this.children.splice(index, 0, node);
    else this.children.push(node);
    return node;
  }
  prepend(...nodes) {
    nodes.reverse().forEach((node) => {
      if (!node) return;
      if (node.parentNode && node.parentNode.removeChild && node.parentNode !== this) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.children.unshift(node);
    });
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
    if (this.parentNode && this.parentNode.removeChild) this.parentNode.removeChild(this);
  }
  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }
  matches(selector) { return matchesSelector(this, selector); }
  closest(selector) {
    let current = this;
    while (current) {
      if (current.nodeType === 1 && matchesSelector(current, selector)) return current;
      current = current.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const result = [];
    const walk = (node) => {
      for (const child of node.children || []) {
        if (child.nodeType !== 1) continue;
        if (matchesSelector(child, selector)) result.push(child);
        walk(child);
      }
    };
    walk(this);
    return result;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  focus() {}
  select() {}
  setSelectionRange() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0 }; }
}

class FakeDocument {
  constructor() {
    this._isDocument = true;
    this.nodeType = 9;
    this.documentElement = new FakeElement('html', this);
    this.head = new FakeElement('head', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.documentElement.parentNode = this;
    this.listeners = new Map();
    this.activeElement = this.body;
    this.visibilityState = 'visible';
    this.readyState = 'complete';
  }
  createElement(tag) { return new FakeElement(tag, this); }
  createTextNode(text) { return new FakeText(text); }
  getElementById(id) {
    const target = String(id || '');
    let found = null;
    const walk = (node) => {
      if (found) return;
      if (node.nodeType === 1) {
        if (node.id === target) { found = node; return; }
        for (const child of node.children || []) {
          if (child.nodeType === 1) walk(child);
          if (found) return;
        }
      }
    };
    walk(this.documentElement);
    return found;
  }
  querySelector(selector) { return this.documentElement.querySelector(selector); }
  querySelectorAll(selector) { return this.documentElement.querySelectorAll(selector); }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  removeEventListener(type, listener) {
    const list = this.listeners.get(type) || [];
    const index = list.indexOf(listener);
    if (index >= 0) list.splice(index, 1);
  }
  execCommand() { return false; }
}

async function fireEvent(node, type, document, extra = {}) {
  const event = Object.assign({
    type,
    target: node,
    currentTarget: null,
    stopped: false,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.stopped = true; },
  }, extra);
  const path = [];
  let current = node;
  while (current) {
    path.push(current);
    if (current === document) break;
    current = current.parentNode;
  }
  for (const target of path) {
    if (event.stopped) break;
    event.currentTarget = target;
    const listeners = target.listeners && target.listeners.get(type) ? target.listeners.get(type).slice() : [];
    for (const listener of listeners) {
      if (event.stopped) break;
      const result = listener.call(target, event);
      if (result && typeof result.then === 'function') await result;
    }
  }
  return event;
}

async function click(node, document) {
  await fireEvent(node, 'click', document);
  await flush();
}
async function flush(times = 5) {
  for (let index = 0; index < times; index++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function allElements(rootNode) {
  const result = [];
  const walk = (node) => {
    for (const child of node.children || []) {
      if (child.nodeType !== 1) continue;
      result.push(child);
      walk(child);
    }
  };
  walk(rootNode);
  return result;
}

function findByAction(rootNode, action, attrs = {}) {
  return allElements(rootNode).find((el) => (
    el.getAttribute('data-tlf-action') === action
    && Object.keys(attrs).every((key) => el.getAttribute(key) === attrs[key])
  )) || null;
}

function findAllByAction(rootNode, action, attrs = {}) {
  return allElements(rootNode).filter((el) => (
    el.getAttribute('data-tlf-action') === action
    && Object.keys(attrs).every((key) => el.getAttribute(key) === attrs[key])
  ));
}

function assertNoInternalTerms(text, label) {
  assert.doesNotMatch(String(text || ''), /引擎|RPC|capsule|artifact/i, `${label} 不得出现内部工程术语`);
}

function makeCapsule(overrides = {}) {
  return Object.assign({
    ok: true,
    has_capsule: true,
    thread_id: 'imp-1',
    host_label: '工作室电脑',
    source_workspace_name: 'private-proj',
    host_online: true,
    ws_connected: true,
    can_fetch_files: true,
    agent_upgrade_needed: false,
    artifacts_meta: [{ name: 'plan.md', bytes: 120, mtime: 1 }],
    artifacts_omitted: 0,
    referenced_files: [
      { path: 'docs/spec.md', kind: 'md', reason: 'text' },
      { path: 'src/app.py', kind: 'py', reason: 'text' },
    ],
    pulled_files: [],
    quota: { max_total_bytes: 512 * 1024 * 1024, max_file_bytes: 20 * 1024 * 1024, ttl_days: 7 },
  }, overrides);
}

function bootEnv(apiHandler) {
  const document = new FakeDocument();
  const island = document.createElement('div');
  island.className = 'composer-island';
  const hint = document.createElement('div');
  hint.id = 'pcHandoffFileHint';
  hint.className = 'pc-handoff-file-hint';
  hint.hidden = true;
  island.appendChild(hint);
  document.body.appendChild(island);

  const calls = [];
  const toasts = [];
  const copied = [];
  const opened = [];
  const timers = [];
  const localMap = new Map();
  const sessionMap = new Map();
  const fakeSetTimeout = (fn, delay = 0) => {
    const timer = { fn, delay, cleared: false };
    timers.push(timer);
    return timer;
  };
  const fakeClearTimeout = (timer) => { if (timer) timer.cleared = true; };
  const navigator = {
    userAgent: 'node',
    platform: 'Linux',
    maxTouchPoints: 0,
    clipboard: { writeText: async (text) => { copied.push(String(text)); } },
  };
  const location = {
    protocol: 'https:',
    host: 'ai.local',
    origin: 'https://ai.local',
    pathname: '/',
    search: '',
    href: 'https://ai.local/',
  };
  const windowObj = {
    document,
    location,
    navigator,
    isSecureContext: true,
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    open: (url, target) => { opened.push({ url, target }); return null; },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    localStorage: {
      getItem: (key) => (localMap.has(key) ? localMap.get(key) : null),
      setItem: (key, value) => localMap.set(key, String(value)),
      removeItem: (key) => localMap.delete(key),
    },
    sessionStorage: {
      getItem: (key) => (sessionMap.has(key) ? sessionMap.get(key) : null),
      setItem: (key, value) => sessionMap.set(key, String(value)),
      removeItem: (key) => sessionMap.delete(key),
    },
  };
  windowObj.location = location;
  windowObj.document = document;

  const context = {
    console,
    window: windowObj,
    document,
    navigator,
    location,
    CSS: { escape: String },
    localStorage: windowObj.localStorage,
    sessionStorage: windowObj.sessionStorage,
    matchMedia: windowObj.matchMedia,
    requestAnimationFrame: windowObj.requestAnimationFrame,
    cancelAnimationFrame: windowObj.cancelAnimationFrame,
    performance: { now: () => 1000 },
    crypto: { getRandomValues: (array) => { array.fill(7); return array; } },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    MutationObserver: class { observe() {} disconnect() {} },
    WebSocket: class { constructor(url) { this.url = url; this.readyState = 1; } close() {} },
    __calls: calls,
    __toasts: toasts,
    __apiHandler: apiHandler,
  };
  context.globalThis = context;

  const bootstrap = `
    apiFetch = async (path, opts = {}) => {
      const body = opts.body ? (typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body) : null;
      const record = { path, method: opts.method || 'GET', body };
      globalThis.__calls.push(record);
      return await globalThis.__apiHandler(path, opts, body, record);
    };
    showToast = (message) => { globalThis.__toasts.push(String(message)); };
    Object.assign(globalThis, { __test: {
      state,
      syncPcHandoffAttachUI,
      syncThreadLocalFilesUI,
      ensureThreadLocalFilesMount,
      buildThreadLocalUpgradeCommand,
      openThreadLocalDocModal,
      openThreadLocalBrowser
    }});
  `;
  const wrapped = "let follow = true;\n(() => {\n  'use strict';\n" + bundleSource + '\n})();\n';
  assert.ok(wrapped.includes('  init();'), '拼接源码中应存在可替换的初始化调用');
  vm.runInNewContext(
    wrapped.replace('  init();', bootstrap),
    context,
    { filename: 'pc_local_files_ui_bundle.js' },
  );
  return {
    document,
    window: windowObj,
    navigator,
    location,
    api: context.__test,
    calls,
    toasts,
    copied,
    opened,
    timers,
    island,
    hint,
  };
}

async function syncThread(env, threadId, pc = false) {
  const { state } = env.api;
  state.activeThreadId = threadId || null;
  state.currentThreadId = threadId || '';
  state.activePcSessionId = pc ? 'pc:1' : null;
  env.api.syncPcHandoffAttachUI();
  await flush(6);
}

// 1. 静态契约：挂载入口、单次委托、样式红线与工程术语检查。
function testStaticContracts() {
  assert.ok(sources['15_pc_local_files.js'], '必须新增 15_pc_local_files.js');
  assert.match(shellSource, /updatePcHandoffFileHint\(\);[\s\S]{0,260}syncThreadLocalFilesUI\(/, '10_shell_threads.js 必须在会话刷新链路调用 syncThreadLocalFilesUI');
  assert.match(pcSource, /function ensureThreadLocalFilesMount\(/, '必须动态挂载容器');
  assert.match(pcSource, /className\s*=\s*['"]thread-local-files['"]/, '容器需使用 thread-local-files 样式');
  assert.ok(!/attachmentList/.test(pcSource), '容器不得塞入 #attachmentList');
  assert.ok(!/backdrop-filter/.test(pcSource), '脚本样式拼接不得使用 backdrop-filter');

  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'CSS 花括号必须配对');
  const newBlockStart = css.indexOf('.thread-local-files {');
  assert.ok(newBlockStart > -1, '缺少 .thread-local-files 新增样式块');
  const newCss = css.slice(newBlockStart);
  assert.ok(!/backdrop-filter/.test(newCss), '新增样式块严禁 backdrop-filter');
  assert.match(newCss, /:root\[data-theme="dark"\]/, '新增样式需覆盖暗色主题');
  assert.match(newCss, /font-variant-numeric:\s*tabular-nums/, '新增样式需启用等宽数字');
  assert.match(newCss, /@media \(max-width: 640px\)/, '新增样式需包含手机窄屏适配');
  assert.match(newCss, /@media \(prefers-reduced-motion: reduce\)/, '新增样式需支持减少动效');
  assert.match(newCss, /text-overflow:\s*ellipsis/, '窄屏文件名与按钮需支持安全截断');
}

// 2. 场景一：普通云端会话隐藏；切到导入会话立即显示状态、文档与引用文件。
async function testScenarioSwitchAndSummary() {
  const capsule = makeCapsule();
  const env = bootEnv(async (url) => {
    if (url === '/api/threads/cloud-1/pc-capsule') return { ok: true, has_capsule: false };
    if (url === '/api/threads/imp-1/pc-capsule') return capsule;
    throw new Error('意外请求：' + url);
  });
  const mount = env.api.ensureThreadLocalFilesMount();
  assert.ok(mount, '应动态创建 #threadLocalFiles');
  assert.equal(mount.id, 'threadLocalFiles');
  assert.equal(mount.parentNode, env.island, '容器必须挂载在 .composer-island 内');
  assert.equal(mount.nextSibling, env.hint, '容器必须位于 #pcHandoffFileHint 上方');
  assert.equal(mount.listeners.get('click')?.length, 1, '事件委托只能绑定一次');

  await syncThread(env, 'cloud-1');
  assert.equal(mount.hidden, true, '普通云端会话必须隐藏本机文件区');
  assert.ok(env.calls.some((call) => call.path === '/api/threads/cloud-1/pc-capsule'), '应查询会话是否为本机导入会话');
  assert.equal(mount.innerHTML, '', '普通云端会话不渲染本机文件内容');

  await syncThread(env, 'imp-1');
  env.api.syncPcHandoffAttachUI();
  await flush(4);
  env.api.syncPcHandoffAttachUI();
  await flush(4);
  assert.equal(mount.listeners.get('click')?.length, 1, '重复刷新不得重复绑定事件委托');
  assert.equal(mount.hidden, false, '导入会话必须显示本机文件区');
  const summary = mount.textContent;
  assert.match(summary, /本机接力 · private-proj/);
  assert.match(summary, /本机在线 · 可按需取件/);
  assert.match(summary, /随行文档\s*1/);
  assert.match(summary, /引用\s*2/);
  assert.ok(findByAction(mount, 'open-doc', { 'data-name': 'plan.md' }), '应渲染随行 .md 文档');
  assert.ok(findByAction(mount, 'browse-local'), '在线时应显示浏览本机目录按钮');
  assert.ok(mount.textContent.includes('docs/spec.md'), '应显示未上云引用文件');
  assert.ok(mount.textContent.includes('src/app.py'));
  assertNoInternalTerms(env.document.body.textContent, '主界面');

  // 切到本机会话（非云端线程）必须立即隐藏。
  await syncThread(env, 'imp-1', true);
  assert.equal(mount.hidden, true, '本机原生会话必须隐藏本机接力文件区');
}

// 3. 场景二：点击随行文档加载正文并支持复制全文。
async function testScenarioReadArtifact() {
  const responses = {
    '/api/threads/imp-1/pc-capsule': makeCapsule({ referenced_files: [] }),
    '/api/threads/imp-1/pc-capsule/artifacts/plan.md': {
      ok: true, thread_id: 'imp-1', name: 'plan.md', bytes: 24, text: '# 方案\n这里是随行文档正文内容',
    },
  };
  const env = bootEnv(async (url) => {
    if (responses[url]) return responses[url];
    throw new Error('意外请求：' + url);
  });
  await syncThread(env, 'imp-1');
  const mount = env.document.getElementById('threadLocalFiles');
  const docChip = findByAction(mount, 'open-doc', { 'data-name': 'plan.md' });
  assert.ok(docChip, '应渲染随行文档胶囊');
  await click(docChip, env.document);
  await flush(4);
  const overlay = env.document.getElementById('tlfModalOverlay');
  assert.ok(overlay, '点击文档应打开阅读浮层');
  assert.equal(overlay.hidden, false);
  const title = env.document.getElementById('tlfModalTitle').textContent;
  assert.match(title, /plan\.md/);
  const body = env.document.getElementById('tlfModalBody');
  assert.ok(body.textContent.includes('方案'), '正文应渲染 Markdown 标题内容');
  assert.ok(body.textContent.includes('这里是随行文档正文内容'), '正文应完整展示');
  assertNoInternalTerms(overlay.textContent, '随行文档浮层');
  const copyBtn = findByAction(overlay, 'copy-doc', { 'data-tlf-label': '复制全文' });
  assert.ok(copyBtn, '应提供复制全文按钮');
  await click(copyBtn, env.document);
  await flush(2);
  assert.ok(env.copied.some((text) => text.includes('这里是随行文档正文内容')), '复制全文应写入剪贴板');
  assert.equal(copyBtn.textContent, '✓ 已复制', '复制按钮应显示绿勾反馈');

  const closeBtn = findByAction(overlay, 'close-modal');
  await click(closeBtn, env.document);
  assert.equal(overlay.hidden, true, '关闭按钮应关闭浮层');
}

// 4. 场景三：引用文件一键拉取、加载态、过期缓存重拉与强制刷新。
async function testScenarioFetchAndExpired() {
  let resolvePending = null;
  const capsule = makeCapsule({
    artifacts_meta: [],
    referenced_files: [{ path: 'docs/spec.md', kind: 'md', reason: 'text' }],
    pulled_files: [{
      name: 'old.pdf',
      source_rel_path: 'docs/old.pdf',
      upload_rel_path: 'tailai-files-old/1-old.pdf',
      preview_url: '/api/threads/imp-1/uploads/tailai-files-old/1-old.pdf',
      size: 2048,
      mtime: 10,
      fetched_at: 20,
      cached_on_cloud: false,
    }],
  });
  const env = bootEnv(async (url, opts, body) => {
    if (url === '/api/threads/imp-1/pc-capsule') return capsule;
    if (url === '/api/threads/imp-1/pc-files/fetch') {
      if (body.rel_path === 'docs/spec.md' && body.force === false) {
        return new Promise((resolve) => {
          resolvePending = resolve;
        });
      }
      if (body.rel_path === 'docs/spec.md' && body.force === true) {
        return {
          ok: true, reused: false, cached_on_cloud: true,
          name: 'spec.md', source_rel_path: 'docs/spec.md',
          upload_rel_path: 'tailai-files-force/1-spec.md',
          size: 4096, mtime: 30, fetched_at: 400,
        };
      }
      if (body.rel_path === 'docs/old.pdf') {
        return {
          ok: true, reused: false, cached_on_cloud: true,
          name: 'old.pdf', source_rel_path: 'docs/old.pdf',
          upload_rel_path: 'tailai-files-new/1-old.pdf',
          size: 2048, mtime: 10, fetched_at: 300,
        };
      }
      throw new Error('未知拉取请求：' + JSON.stringify(body));
    }
    throw new Error('意外请求：' + url);
  });
  await syncThread(env, 'imp-1');
  const mount = env.document.getElementById('threadLocalFiles');
  assert.ok(mount.textContent.includes('缓存已过期'), '已过期文件应标注缓存已过期');
  const expiredBtn = findByAction(mount, 'fetch-file', { 'data-rel-path': 'docs/old.pdf' });
  assert.ok(expiredBtn, '已过期文件应提供重新拉取按钮');
  assert.equal(expiredBtn.textContent, '重新拉取');
  const specBtn = findByAction(mount, 'fetch-file', { 'data-rel-path': 'docs/spec.md' });
  assert.ok(specBtn && specBtn.textContent === '拉取', '引用文件应提供拉取按钮');
  assert.ok(!specBtn.disabled, '在线时拉取按钮应可用');

  // 点击拉取：先验证按钮进入加载态，再完成并移入已在云端。
  const clickPromise = click(specBtn, env.document);
  assert.equal(specBtn.disabled, true, '拉取中按钮应禁用');
  assert.match(specBtn.textContent, /拉取中/);
  assert.ok(specBtn.classList.contains('is-loading'), '拉取中按钮应带加载样式');
  resolvePending({
    ok: true, reused: false, cached_on_cloud: true,
    name: 'spec.md', source_rel_path: 'docs/spec.md',
    upload_rel_path: 'tailai-files-1/1-spec.md',
    size: 4096, mtime: 30, fetched_at: 400,
  });
  await clickPromise;
  await flush(4);
  const fetchCall = env.calls.find((call) => call.path === '/api/threads/imp-1/pc-files/fetch');
  assert.deepEqual(plain(fetchCall.body), { rel_path: 'docs/spec.md', force: false });
  assert.equal(env.toasts.at(-1), '已拉取至云端临时区（AI 可直接读取，7 天未用自动清理）');
  const cachedChip = allElements(mount).find((el) => el.classList.contains('tlf-file-chip') && el.classList.contains('is-cached') && el.textContent.includes('spec.md'));
  assert.ok(cachedChip, '拉取成功后文件应移入已在云端');
  assert.match(cachedChip.textContent, /已在云端/);
  assert.match(cachedChip.textContent, /4\.0 KB/);
  const pendingSpecButtons = findAllByAction(mount, 'fetch-file', { 'data-rel-path': 'docs/spec.md' })
    .filter((btn) => btn.getAttribute('data-force') !== '1');
  assert.equal(pendingSpecButtons.length, 0, '引用文件拉取后不应继续显示普通拉取按钮');

  // 云端预览点击打开 preview_url。
  const openBtn = findByAction(cachedChip, 'open-cloud-file');
  await click(openBtn, env.document);
  assert.equal(env.opened.length, 1);
  assert.equal(env.opened[0].url, '/api/threads/imp-1/uploads/tailai-files-1/1-spec.md');

  // 电脑在线时小刷新图标强制重拉。
  const refreshBtn = findByAction(cachedChip, 'fetch-file', { 'data-rel-path': 'docs/spec.md', 'data-force': '1' });
  assert.ok(refreshBtn, '已缓存文件应提供在线刷新图标');
  await click(refreshBtn, env.document);
  await flush(4);
  const forceCall = env.calls.filter((call) => call.path === '/api/threads/imp-1/pc-files/fetch').at(-1);
  assert.deepEqual(plain(forceCall.body), { rel_path: 'docs/spec.md', force: true });

  // 过期缓存重新拉取后更新为新上传路径。
  const mountAfter = env.document.getElementById('threadLocalFiles');
  const expiredBtnAgain = findByAction(mountAfter, 'fetch-file', { 'data-rel-path': 'docs/old.pdf' });
  await click(expiredBtnAgain, env.document);
  await flush(4);
  assert.ok(!env.document.getElementById('threadLocalFiles').textContent.includes('缓存已过期'), '重新拉取成功后不应再显示缓存已过期');
  const oldChip = allElements(env.document.getElementById('threadLocalFiles')).find((el) => el.classList.contains('is-cached') && el.textContent.includes('old.pdf'));
  assert.ok(oldChip, '过期文件重新拉取后应移入已在云端');
  assertNoInternalTerms(env.document.getElementById('threadLocalFiles').textContent, '拉取文件区');
}

// 5. 场景四：浏览本机目录单层列表、进入子目录并拉取文件。
async function testScenarioBrowseDirectory() {
  const capsule = makeCapsule({ artifacts_meta: [], referenced_files: [], pulled_files: [] });
  const env = bootEnv(async (url, opts, body) => {
    if (url === '/api/threads/imp-1/pc-capsule') return capsule;
    if (url.startsWith('/api/threads/imp-1/pc-files/list')) {
      if (url.includes('subpath=docs')) {
        return {
          ok: true, thread_id: 'imp-1', subpath: 'docs',
          entries: [{ name: 'sub.txt', rel_path: 'docs/sub.txt', is_dir: false, size: 12, mtime: 1 }],
        };
      }
      return {
        ok: true, thread_id: 'imp-1', subpath: '',
        entries: [
          { name: 'docs', rel_path: 'docs', is_dir: true, size: 0, mtime: 1 },
          { name: 'small.txt', rel_path: 'small.txt', is_dir: false, size: 128, mtime: 1 },
          { name: 'huge.bin', rel_path: 'huge.bin', is_dir: false, size: 21 * 1024 * 1024, mtime: 1 },
        ],
      };
    }
    if (url === '/api/threads/imp-1/pc-files/fetch') {
      return {
        ok: true, reused: false, cached_on_cloud: true,
        name: 'sub.txt', source_rel_path: 'docs/sub.txt',
        upload_rel_path: 'tailai-files-sub/1-sub.txt',
        size: 12, mtime: 1, fetched_at: 100,
      };
    }
    throw new Error('意外请求：' + url);
  });
  await syncThread(env, 'imp-1');
  const mount = env.document.getElementById('threadLocalFiles');
  const browseBtn = findByAction(mount, 'browse-local');
  assert.ok(browseBtn, '应显示浏览本机目录按钮');
  await click(browseBtn, env.document);
  await flush(5);
  const overlay = env.document.getElementById('tlfModalOverlay');
  assert.equal(overlay.hidden, false, '应打开目录浏览浮层');
  assert.equal(env.document.getElementById('tlfModalTitle').textContent, '浏览本机目录');
  const listCall = env.calls.find((call) => call.path.includes('/pc-files/list'));
  assert.equal(listCall.path, '/api/threads/imp-1/pc-files/list?subpath=');
  const body = env.document.getElementById('tlfModalBody');
  assert.ok(body.textContent.includes('docs'));
  assert.ok(body.textContent.includes('small.txt'));
  assert.ok(body.textContent.includes('huge.bin'));
  assert.ok(body.textContent.includes('超 20 MB 上限'), '超过 20 MB 文件需置灰标注上限');
  assert.ok(body.textContent.includes('128 B'));
  assertNoInternalTerms(overlay.textContent, '本机目录浮层');

  const dirBtn = findByAction(body, 'dir-open', { 'data-subpath': 'docs' });
  assert.ok(dirBtn, '目录行应可点击进入下一层');
  await click(dirBtn, env.document);
  await flush(5);
  const subCall = env.calls.filter((call) => call.path.includes('/pc-files/list')).at(-1);
  assert.equal(subCall.path, '/api/threads/imp-1/pc-files/list?subpath=docs');
  const bodyAfter = env.document.getElementById('tlfModalBody');
  assert.ok(bodyAfter.textContent.includes('docs'), '应显示面包屑路径');
  assert.ok(bodyAfter.textContent.includes('sub.txt'), '应展示子目录内文件');
  const fetchBtn = findByAction(bodyAfter, 'browser-fetch', { 'data-rel-path': 'docs/sub.txt' });
  assert.ok(fetchBtn, '子目录内文件应可拉取到云端');
  await click(fetchBtn, env.document);
  await flush(5);
  const fetchCall = env.calls.filter((call) => call.path === '/api/threads/imp-1/pc-files/fetch').at(-1);
  assert.deepEqual(plain(fetchCall.body), { rel_path: 'docs/sub.txt', force: false });
  assert.equal(env.toasts.at(-1), '已拉取至云端临时区（AI 可直接读取，7 天未用自动清理）');
  const bodyDone = env.document.getElementById('tlfModalBody');
  assert.ok(bodyDone.textContent.includes('已在云端'), '拉取后目录条目应变为已在云端');
  const mainAfter = env.document.getElementById('threadLocalFiles');
  assert.ok(allElements(mainAfter).some((el) => el.classList.contains('is-cached') && el.textContent.includes('sub.txt')), '拉取后主面板应同步显示已在云端文件');
}

// 6. 场景五：旧版电脑端升级指引与无明文密钥命令复制；同时核验离线按钮置灰原因。
async function testScenarioUpgradeAndOffline() {
  const upgradeCapsule = makeCapsule({
    can_fetch_files: false,
    agent_upgrade_needed: true,
    artifacts_meta: [],
    referenced_files: [{ path: 'docs/spec.md', kind: 'md', reason: 'text' }],
    pulled_files: [],
  });
  const env = bootEnv(async (url) => {
    if (url === '/api/threads/imp-1/pc-capsule') return upgradeCapsule;
    throw new Error('意外请求：' + url);
  });
  await syncThread(env, 'imp-1');
  const mount = env.document.getElementById('threadLocalFiles');
  assert.ok(mount.textContent.includes('本机在线 · 待更新取件插件'), '升级场景应显示待更新取件插件状态');
  const copyBtn = findByAction(mount, 'copy-upgrade', { 'data-tlf-label': '复制升级命令' });
  assert.ok(copyBtn, '应提供复制升级命令按钮');
  const helpBtn = findByAction(mount, 'upgrade-help');
  assert.ok(helpBtn, '应提供查看升级说明按钮');
  const disabledFetch = findByAction(mount, 'fetch-file', { 'data-rel-path': 'docs/spec.md' });
  assert.ok(disabledFetch, '待升级时引用文件仍应展示');
  assert.equal(disabledFetch.disabled, true, '待升级时拉取按钮必须置灰');
  assert.match(disabledFetch.getAttribute('title'), /更新电脑端取件插件/);

  const command = env.api.buildThreadLocalUpgradeCommand();
  assert.ok(command.includes('config.json'), '升级命令需读取同目录 config.json');
  assert.ok(command.includes('X-TailAI-PC-Token'), '升级命令需携带 PC 令牌请求头');
  assert.ok(command.includes('https://ai.local/api/pc/agent/file-addon.py'), '升级命令需使用当前站点地址下载插件');
  assert.ok(command.includes('pc_agent_file_addon.py --install .\\tailai_pc_agent.py'), '升级命令需安装到现有本机守护脚本');
  assert.ok(!/sk-[A-Za-z0-9]{10,}|Bearer\s+[A-Za-z0-9._-]{10,}/.test(command), '升级命令不得硬编码明文密钥');
  assert.match(command, /ConvertFrom-Json/, '升级命令需从配置文件动态解析令牌');

  await click(copyBtn, env.document);
  await flush(2);
  assert.ok(env.copied.includes(command), '复制按钮应复制完整升级命令');
  assert.equal(copyBtn.textContent, '✓ 已复制', '升级命令复制按钮应显示绿勾反馈');

  await click(helpBtn, env.document);
  await flush(3);
  const overlay = env.document.getElementById('tlfModalOverlay');
  assert.equal(overlay.hidden, false, '应打开升级说明浮层');
  const body = env.document.getElementById('tlfModalBody');
  assert.ok(body.textContent.includes('config.json'));
  assert.ok(body.textContent.includes('tailai-pc-bridge'));
  assert.ok(body.textContent.includes('pc_agent_file_addon.py'));
  assertNoInternalTerms(overlay.textContent, '升级说明浮层');
  const modalCommand = env.document.getElementById('tlfUpgradeCommand');
  assert.ok(modalCommand && modalCommand.textContent.includes('X-TailAI-PC-Token'));

  // 离线态：不具备取件能力且未提示升级时，按钮置灰并给出本机离线原因。
  const offlineCapsule = makeCapsule({
    host_online: false,
    ws_connected: false,
    can_fetch_files: false,
    agent_upgrade_needed: false,
    artifacts_meta: [],
    referenced_files: [{ path: 'docs/spec.md', kind: 'md', reason: 'text' }],
    pulled_files: [],
  });
  const offlineEnv = bootEnv(async (url) => {
    if (url === '/api/threads/imp-1/pc-capsule') return offlineCapsule;
    throw new Error('意外请求：' + url);
  });
  await syncThread(offlineEnv, 'imp-1');
  const offlineMount = offlineEnv.document.getElementById('threadLocalFiles');
  assert.match(offlineMount.textContent, /本机离线 · 可看已同步文档/);
  const offlineBtn = findByAction(offlineMount, 'fetch-file', { 'data-rel-path': 'docs/spec.md' });
  assert.equal(offlineBtn.disabled, true, '离线时拉取按钮必须置灰');
  assert.match(offlineMount.textContent, /本机当前离线/);
  assert.equal(findByAction(offlineMount, 'browse-local'), null, '离线时不显示浏览本机目录按钮');
}

async function run() {
  testStaticContracts();
  await testScenarioSwitchAndSummary();
  await testScenarioReadArtifact();
  await testScenarioFetchAndExpired();
  await testScenarioBrowseDirectory();
  await testScenarioUpgradeAndOffline();
  console.log('本机按需取件界面契约通过（5 组场景 + 静态红线）');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
