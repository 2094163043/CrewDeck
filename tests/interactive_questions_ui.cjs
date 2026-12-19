'use strict';

// 交互式提问选择栏的轻量 DOM 契约测试：不依赖浏览器，也不启动应用其他模块。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../static/src/89_interactive_questions.js'), 'utf8');
const SHELL_SOURCE = fs.readFileSync(path.join(__dirname, '../static/src/10_shell_threads.js'), 'utf8');
const LIVE_SOURCE = fs.readFileSync(path.join(__dirname, '../static/src/50_live_sessions.js'), 'utf8');
const COMPOSER_SOURCE = fs.readFileSync(path.join(__dirname, '../static/src/60_composer_commands.js'), 'utf8');
const clone = (value) => JSON.parse(JSON.stringify(value));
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

function decodeHtmlText(value) {
  return String(value)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function parseAttributes(source, node) {
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let match;
  while ((match = re.exec(source))) {
    const name = match[1];
    const value = decodeHtmlText(match[2] ?? match[3] ?? match[4] ?? '');
    node.setAttribute(name, value);
  }
}

function parseHtmlInto(container, html, document) {
  container.children = [];
  container._text = '';
  const stack = [container];
  const source = String(html == null ? '' : html);
  const token = /<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let match;
  while ((match = token.exec(source))) {
    const parent = stack[stack.length - 1];
    if (match[5] !== undefined) {
      const text = decodeHtmlText(match[5]);
      if (text) {
        const node = document.createTextNode(text);
        node.parentNode = parent;
        parent.children.push(node);
      }
      continue;
    }
    const closing = Boolean(match[1]);
    const tag = match[2].toLowerCase();
    if (closing) {
      for (let index = stack.length - 1; index > 0; index--) {
        if (stack[index].tagName.toLowerCase() === tag) { stack.length = index; break; }
      }
      continue;
    }
    const element = new FakeElement(tag, document);
    parseAttributes(match[3] || '', element);
    element.parentNode = parent;
    parent.children.push(element);
    if (tag === 'input') {
      if (element.attributes.value != null) element.value = element.attributes.value;
    }
    if (!match[4] && !['input', 'br', 'hr', 'img', 'meta', 'link'].includes(tag)) stack.push(element);
  }
}

function serializeNode(node) {
  if (!node || node.nodeType !== 1) return String(node?.textContent ?? '');
  const tag = node.tagName.toLowerCase();
  const attrs = Object.assign({}, node.attributes || {});
  if (node._className) attrs.class = node._className; else delete attrs.class;
  if (node.id) attrs.id = node.id;
  const parts = Object.keys(attrs).filter((name) => attrs[name] !== undefined && attrs[name] !== null)
    .map((name) => ' ' + name + '="' + String(attrs[name]).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '"').join('');
  if (['input', 'br', 'hr', 'img', 'meta', 'link'].includes(tag)) return '<' + tag + parts + '>';
  const inner = (node.children || []).map(serializeNode).join('');
  return '<' + tag + parts + '>' + inner + '</' + tag + '>';
}

function serializeChildren(node) {
  return (node?.children || []).map(serializeNode).join('');
}

class FakeText {
  constructor(text) {
    this.nodeType = 3;
    this.textContent = String(text);
    this.children = [];
    this.parentNode = null;
  }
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
    this._scrollIntoViewCalls = [];
    this._rect = null;
    this.classList = new FakeClassList(this);
  }
  get className() { return this._className; }
  set className(value) {
    this._className = String(value || '');
    this.classList.names = new Set(this._className.split(/\s+/).filter(Boolean));
    if (this.attributes) this.attributes.class = this._className;
  }
  get innerHTML() { return serializeChildren(this); }
  set innerHTML(value) {
    if (this.tagName === 'TEMPLATE') {
      const fragment = new FakeElement('#fragment', this.ownerDocument);
      parseHtmlInto(fragment, value, this.ownerDocument);
      const content = {
        childNodes: fragment.children,
        get firstElementChild() { return fragment.children.find((node) => node.nodeType === 1) || null; },
        append(...nodes) { nodes.forEach((node) => fragment.appendChild(node)); },
      };
      this.content = content;
      this.children = fragment.children;
      return;
    }
    parseHtmlInto(this, value, this.ownerDocument);
  }
  get outerHTML() { return serializeNode(this); }
  getBoundingClientRect() {
    if (typeof this._rect === 'function') return this._rect();
    if (this._rect) return this._rect;
    return {top: 0, left: 0, right: 100, bottom: 100, width: 100, height: 100};
  }
  scrollIntoView(options) { this._scrollIntoViewCalls.push(options || {}); }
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
  appendChild(node) {
    if (!node) return node;
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.children.push(node);
    return node;
  }
  append(...nodes) { nodes.forEach((node) => this.appendChild(node)); }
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
  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = value;
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[key] = String(value);
    }
    if (name === 'hidden') this.hidden = true;
    if (name === 'disabled') this.disabled = true;
    if (name === 'placeholder') this.placeholder = String(value);
    if (name === 'type') this.type = String(value);
  }
  getAttribute(name) {
    if (Object.prototype.hasOwnProperty.call(this.attributes, name)) return this.attributes[name];
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    if (name in this && this[name] != null) return String(this[name]);
    return null;
  }
  hasAttribute(name) { return this.getAttribute(name) !== null; }
  removeAttribute(name) {
    delete this.attributes[name];
    if (name === 'id') this.id = '';
    if (name === 'class') this.className = '';
    if (name === 'hidden') this.hidden = false;
    if (name === 'disabled') this.disabled = false;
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
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
    this.dispatchEvent(new FakeEvent('focus'));
    this.dispatchEvent(new FakeEvent('focusin', {bubbles: true}));
  }
  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  matches(selector) {
    return String(selector).split(',').some((part) => {
      const chain = part.trim().split(/\s+/).filter(Boolean);
      if (chain.length <= 1) return this.matchesSimple(part.trim());
      if (!this.matchesSimple(chain[chain.length - 1])) return false;
      let ancestor = this.parentNode;
      for (let index = chain.length - 2; index >= 0; index--) {
        while (ancestor && !(ancestor.nodeType === 1 && ancestor.matchesSimple(chain[index]))) ancestor = ancestor.parentNode;
        if (!ancestor) return false;
        ancestor = ancestor.parentNode;
      }
      return true;
    });
  }
  matchesSimple(selector) {
    if (!selector) return false;
    let rest = selector;
    if (rest.includes(':not(:disabled)')) {
      if (this.disabled) return false;
      rest = rest.replace(/:not\(:disabled\)/g, '');
    }
    if (rest.includes(':scope')) rest = rest.replace(/:scope/g, '');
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
  closest(selector) {
    let node = this;
    while (node) {
      if (node.nodeType === 1 && node.matches(selector)) return node;
      node = node.parentNode;
    }
    return null;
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
    this.matchMedia = () => ({ matches: false, addEventListener() {} });
    this.requestAnimationFrame = () => 0;
    this.cancelAnimationFrame = () => {};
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
    this._isDocument = true;
    this.documentElement = new FakeElement('html', this);
    this.head = new FakeElement('head', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.documentElement.parentNode = this;
    this.listeners = new Map();
    this.activeElement = this.body;
    this.readyState = 'complete';
  }
  createElement(tag) {
    const node = new FakeElement(tag, this);
    if (String(tag).toLowerCase() === 'template') node.content = {childNodes: [], firstElementChild: null};
    return node;
  }
  createTextNode(text) { return new FakeText(text); }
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
    if (event.bubbles && !event.cancelBubble && this.defaultView) return this.defaultView.dispatchEvent(event);
    return !event.defaultPrevented;
  }
}

function singleThread() {
  return {
    id: 'thread-a',
    awaiting_input: true,
    pending_question: {
      id: 'pq-single',
      title: '请选择实现方案',
      questions: [{
        id: 'q-single',
        title: '选择一种方案',
        type: 'single',
        required: true,
        options: [
          { value: 'raw-alpha', label: '干净选项甲 (Recommended)', description: '这是推荐方案的说明' },
          { value: 'raw-beta', label: '干净选项乙', description: '这是备用方案的说明' },
        ],
      }],
    },
  };
}

function multiThread() {
  return {
    id: 'thread-a',
    pending_question: {
      id: 'pq-multi',
      title: '请补充项目信息',
      questions: [
        {
          id: 'q-one', title: '第一题：选择方向', type: 'multiple', required: true,
          options: [
            { value: 'one-a', label: '方向甲' },
            { value: 'one-b', label: '方向乙' },
            { value: 'one-c', label: '方向丙' },
          ],
        },
        {
          id: 'q-two', title: '第二题：选择优先级', type: 'single', required: false,
          options: [
            { value: 'two-a', label: '优先级甲' },
            { value: 'two-b', label: '优先级乙', recommended: true },
          ],
        },
        {
          id: 'q-three', title: '第三题：补充说明', type: 'text', required: true,
          options: [],
        },
      ],
    },
  };
}

function boot(options = {}) {
  const document = new FakeDocument();
  const composerInner = document.createElement('div');
  composerInner.className = 'composer-inner';
  const island = document.createElement('div');
  island.className = 'composer-island';
  composerInner.appendChild(island);
  document.body.appendChild(composerInner);
  const window = new FakeWindow(document);
  document.defaultView = window;
  const timers = new Map();
  const timerDelays = [];
  let timerSequence = 0;
  let clock = 0;
  const scheduleTimer = (callback, delay = 0) => {
    const id = ++timerSequence;
    const wait = Math.max(0, Number(delay) || 0);
    timers.set(id, {callback, at: clock + wait});
    timerDelays.push(wait);
    return id;
  };
  const cancelTimer = id => timers.delete(id);
  const advanceTime = milliseconds => {
    const target = clock + Math.max(0, Number(milliseconds) || 0);
    while (true) {
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((first, second) => first[1].at - second[1].at || first[0] - second[0])[0];
      if (!due) break;
      const [id, timer] = due;
      timers.delete(id);
      clock = timer.at;
      timer.callback();
    }
    clock = target;
  };
  window.setTimeout = scheduleTimer;
  window.clearTimeout = cancelTimer;
  window.matchMedia = () => ({matches: Boolean(options.reducedMotion), addEventListener() {}});

  const calls = [];
  const toasts = [];
  let activeThreadId = 'thread-a';
  let submitHandler = async () => {};
  let skipHandler = async () => {};
  const sandbox = { window, document, console, setTimeout: scheduleTimer, clearTimeout: cancelTimer };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: '89_interactive_questions.js' });
  const api = window.TailAIInteractiveQuestions;
  assert.ok(api && api.__interactiveQuestionsReady, '模块必须自动挂载统一接口');
  api.configure({
    onSubmit(threadId, payload) {
      calls.push({ type: 'submit', threadId, payload: clone(payload) });
      return submitHandler(threadId, payload);
    },
    onSkip(threadId, payload) {
      calls.push({ type: 'skip', threadId, payload: clone(payload) });
      return skipHandler(threadId, payload);
    },
    onToast(text, kind) { toasts.push({ text, kind }); },
    getActiveThreadId() { return activeThreadId; },
  });
  const answeredCards = [];
  const worklogHost = document.createElement('details');
  worklogHost.className = 'trace-item is-thinking is-worklog codex-worklog';
  worklogHost.open = true;
  document.body.appendChild(worklogHost);
  const rawSync = api.sync.bind(api);
  api.sync = (thread, hostEl) => {
    const pending = thread && typeof thread === 'object' ? thread.pending_question : null;
    const pendingId = pending ? String(pending.id ?? pending.question_id ?? pending.question?.id ?? '') : '';
    let reusable = null;
    if (pendingId) {
      reusable = appDocumentCards(document).find((card) => String(card.dataset.inlineQuestionId ?? '') === pendingId) || null;
    }
    if (!reusable) {
      for (const old of appDocumentCards(document)) old.remove();
      if (pending && pendingId) {
        const html = api.renderInlinePendingQuestionCard(pending, {id: pending.message_id ?? 2});
        if (html) {
          const holder = document.createElement('div');
          holder.className = 'worklog-body';
          holder.innerHTML = html;
          worklogHost.appendChild(holder);
        }
      }
    }
    return rawSync(thread, hostEl);
  };
  sandbox.finalizeAnsweredQuestionUI = (threadId, pending, action, payload) => {
    const card = document.querySelector('.inline-question-card.is-pending');
    if (card) {
      const answeredHtml = api.renderInlineAnsweredQuestionCard({
        question_resolution: {
          question_id: pending?.id ?? pending?.question_id ?? '',
          action: action === 'skip' ? 'skip' : 'submit',
          answers: payload && typeof payload.answers === 'object' ? payload.answers : {},
          note: payload && typeof payload.note === 'string' ? payload.note : '',
          questions: Array.isArray(pending?.questions) ? pending.questions : [],
          title: pending?.title || pending?.message || '',
          duration_ms: 0,
        },
      }, {id: pending?.message_id ?? 2});
      const parent = card.parentNode;
      if (answeredHtml && parent) {
        const holder = document.createElement('div');
        holder.innerHTML = answeredHtml;
        const fresh = holder.children.find((node) => node.nodeType === 1);
        if (fresh) {
          parent.insertBefore(fresh, card);
          card.remove();
          answeredCards.push(fresh);
        }
      }
    }
    for (const left of appDocumentCards(document)) left.remove();
    rawSync({id: threadId, pending_question: null});
  };
  return {
    api,
    sandbox,
    document,
    window,
    composerInner,
    island,
    worklogHost,
    calls,
    toasts,
    answeredCards,
    advanceTime,
    timerDelays,
    pendingTimers: () => timers.size,
    setSubmitHandler(handler) { submitHandler = handler; },
    setSkipHandler(handler) { skipHandler = handler; },
    setActiveThreadId(value) { activeThreadId = value; },
  };
}

function appDocumentCards(document) {
  return document.querySelectorAll('.inline-question-card.is-pending');
}

function cardOf(app) {
  return app.document.querySelector('.inline-question-card.is-pending');
}

function dockOf(app) { return app.document.getElementById('questionDock'); }
function optionsOf(app) { return cardOf(app)?.querySelectorAll('.iq-option') || []; }
function stepsOf(app) { return cardOf(app)?.querySelectorAll('.iq-step') || []; }
function actionOf(app, action) { return (cardOf(app)?.querySelectorAll('[data-action="' + action + '"]') || [])[0] || null; }
function editorOf(app) { return cardOf(app)?.querySelector('.iq-editor') || null; }
function titleOf(app) { return cardOf(app)?.querySelector('.iq-question-title')?.textContent || ''; }
function press(target, options) {
  const event = new FakeEvent('keydown', { bubbles: true, cancelable: true, ...options });
  target.dispatchEvent(event);
  return event;
}
function typeInto(editor, value) {
  editor.value = value;
  editor.dispatchEvent(new FakeEvent('input', { bubbles: true }));
}

async function testApiMountAndStyle() {
  const app = boot();
  const { api, document } = app;
  assert.equal(typeof api.initInteractiveQuestions, 'undefined');
  assert.equal(api.isAwaitingInput(null), false);
  assert.equal(api.isAwaitingInput({ id: 'normal' }), false);
  assert.equal(api.isAwaitingInput({ awaiting_input: true }), true);
  assert.equal(api.isAwaitingInput({ pending_question: { id: 'pq' } }), true);
  assert.equal(api.statusBadgeHtml({ id: 'normal' }), '');
  assert.match(api.statusBadgeHtml({ awaiting_input: true }), /^<span class="iq-status-pill">/);
  assert.match(api.statusBadgeHtml({ awaiting_input: true }), /待回答<\/span>$/);
  assert.match(api.statusBadgeHtml({ awaiting_input: true }, { className: 'side-status' }), /iq-status-pill side-status/);
  assert.equal(api.sync(singleThread()), dockOf(app));
  assert.equal(dockOf(app).parentNode, app.composerInner);
  assert.equal(dockOf(app).nextSibling, app.island, '未传宿主时必须插在输入岛之前');
  assert.equal(dockOf(app).hidden, true, '内联卡片在视口内时底部定位胶囊必须隐藏');
  assert.match(dockOf(app).className, /iq-locator/);
  assert.ok(cardOf(app)?.classList.contains('is-pending'), '待回答提问表单必须渲染在思考框内联卡片中');
  assert.ok(cardOf(app)?.parentNode?.classList.contains('worklog-body'), '内联提问卡片位于思考框工作流容器内');

  const styles = document.querySelectorAll('#iq-dock-style');
  assert.equal(styles.length, 1, '重复初始化只能注入一份样式');
  assert.equal(vm.runInContext('initInteractiveQuestions()', app.sandbox), api, '初始化必须幂等');
  const css = styles[0].textContent;
  assert.match(css, /@media\s*\(max-width:\s*760px\)/);
  assert.match(css, /@media\s*\(min-width:761px\)\s+and\s+\(max-width:1180px\)/);
  assert.match(css, /\.iq-status-pill/);
  assert.match(css, /\.thread-state-ic\.is-awaiting-input\{[^}]*width:\s*15px;[^}]*height:\s*15px;[^}]*color:\s*var\(--warn,#d48216\);[^}]*animation:\s*none/);
  assert.match(css, /\.iq-status-pill-sm\{[^}]*gap:\s*3px;[^}]*padding:\s*1px 5px;[^}]*font-size:\s*10\.5px/);
  assert.match(css, /\.iq-stepper/);
  assert.match(css, /\.iq-option/);
  assert.match(css, /\.iq-other-row/);
  assert.match(css, /\.iq-footer/);
  assert.match(css, /\.iq-collapse-btn\{[^}]*min-height:\s*36px/);
  assert.match(css, /\.iq-dock\.is-collapsed \.iq-body[^}]*display:\s*none/);
  assert.match(css, /max-height:\s*clamp\(150px,30vh,300px\)/);
  assert.match(css, /max-height:\s*clamp\(140px,28vh,260px\)/);
  assert.match(css, /max-height:\s*clamp\(140px,28vh,250px\)/);
  assert.match(css, /@keyframes iq-dock-collapse-in/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /font-size:\s*16px/);
  assert.match(css, /min-height:\s*40px/);
  assert.match(css, /max-height:\s*clamp/);
  assert.doesNotMatch(css, /backdrop-filter/i, '选择栏不得使用背景模糊');
  assert.match(css, /\.inline-question-card\.is-pending/);
  assert.match(css, /\.iq-dock\.iq-locator/);
  assert.match(css, /\.iq-locator-btn/);
  assert.match(css, /\.inline-question-card \.iq-inline-collapse-btn\{[^}]*min-height:\s*28px/);
  assert.match(css, /\.inline-question-card\.is-collapsed \.iq-card-title[^}]*display:\s*none!important/);
  assert.match(css, /\.inline-question-card \.iq-body\{[^}]*max-height:\s*none;[^}]*overflow-y:\s*visible;[^}]*overscroll-behavior:\s*auto/);
  assert.match(css, /\.inline-question-card \.iq-footer-nav[^}]*display:\s*flex/);
  ['--surface', '--surface-soft', '--line', '--line-strong', '--ink', '--ink-2', '--ink-3', '--accent', '--accent-soft', '--warn', '--ok', '--err', '--island-shadow']
    .forEach((name) => assert.ok(css.includes(name), '缺少主题变量 ' + name));

  api.sync({ id: 'thread-a', pending_question: null });
  assert.equal(dockOf(app).hidden, true);
  assert.equal(api.getDraft('pq-single'), null);
}

async function testConfirmSynthesizedOptions() {
  for (const inputKind of ['confirm', 'boolean']) {
    for (const [index, expected] of ['true', 'false'].entries()) {
      const app = boot();
      app.api.sync({
        id: 'thread-a',
        pending_question: {
          id: 'pq-' + inputKind,
          questions: [{id: 'confirm', title: '是否继续执行？', input_kind: inputKind, options: [], required: true}],
        },
      });
      const options = optionsOf(app);
      assert.equal(options.length, 2, inputKind + ' 必须合成确认/取消两个选项');
      assert.deepEqual(options.map(option => option.textContent.replace(/^\[\d+\]/, '')), ['确认', '取消']);
      assert.equal(options[0].getAttribute('data-mode'), 'single');
      assert.equal(options[0].getAttribute('role'), 'radio');
      options[index].click();
      actionOf(app, 'submit').click();
      await flush();
      assert.equal(app.calls.length, 1);
      assert.deepEqual(app.calls[0].payload.answers.confirm, {selected: [expected], other_text: ''});
    }
  }
}

async function testPendingModeHints() {
  const app = boot();
  for (const [mode, expected] of [
    ['live', '原轮等待中 · 提交后直接继续'],
    ['followup', '等待回复 · 提交后自动续聊'],
    ['other', '选择后继续'],
    [undefined, '选择后继续'],
  ]) {
    const thread = singleThread();
    thread.pending_question.mode = mode;
    app.api.sync(thread);
    assert.equal(cardOf(app).querySelector('.iq-inline-hint').textContent, expected);
  }
}

async function testSingleSelectPayload() {
  const app = boot();
  app.api.sync(singleThread());
  const option = optionsOf(app)[0];
  assert.match(option.textContent, /\[1\]/);
  assert.match(option.textContent, /干净选项甲/);
  assert.match(option.textContent, /推荐/);
  assert.match(option.textContent, /这是推荐方案的说明/);
  assert.doesNotMatch(option.textContent, /raw-alpha/, '展示文案不能泄漏原始值');
  assert.equal(option.getAttribute('data-mode'), 'single');
  assert.equal(option.getAttribute('role'), 'radio');
  option.click();
  assert.equal(option.classList.contains('is-selected'), true);
  assert.equal(option.getAttribute('aria-checked'), 'true');
  option.click();
  assert.equal(option.classList.contains('is-selected'), false, '再次点击单选应允许取消并改用自定义回复');
  option.click();
  actionOf(app, 'submit').click();
  await flush();
  assert.equal(app.calls.length, 1);
  assert.deepEqual(app.calls[0], {
    type: 'submit',
    threadId: 'thread-a',
    payload: {
      question_id: 'pq-single',
      action: 'submit',
      answers: { 'q-single': { selected: ['raw-alpha'], other_text: '' } },
      note: '',
    },
  });
  assert.equal(dockOf(app).hidden, true);
  assert.equal(app.api.getDraft('pq-single'), null);
}

async function testMultipleWithOtherText() {
  const app = boot();
  app.api.sync({
    id: 'thread-a',
    pending_question: {
      id: 'pq-checkbox',
      questions: [{
        id: 'q-checkbox', title: '可多选', type: 'multiple', required: true,
        options: [
          { value: 'check-1', label: '第一项' },
          { value: 'check-2', label: '第二项' },
          { value: 'check-3', label: '第三项' },
        ],
      }],
    },
  });
  assert.equal(optionsOf(app)[0].getAttribute('data-mode'), 'multiple');
  assert.equal(optionsOf(app)[0].getAttribute('role'), 'checkbox');
  optionsOf(app)[2].click();
  optionsOf(app)[0].click();
  typeInto(editorOf(app), '  多选补充说明  ');
  actionOf(app, 'submit').click();
  await flush();
  assert.deepEqual(app.calls[0].payload, {
    question_id: 'pq-checkbox',
    action: 'submit',
    answers: { 'q-checkbox': { selected: ['check-1', 'check-3'], other_text: '多选补充说明' } },
    note: '',
  });
}

async function testNormalizedBackendContract() {
  const app = boot();
  app.api.sync({
    id: 'thread-a',
    pending_question: {
      id: 'pq-normalized',
      title: '交互式提问',
      message: '请确认发布方式',
      questions: [
        {
          id: 'release', header: '发布', question: '选择发布渠道', input_kind: 'choice',
          multi_select: false, required: true, allow_other: true,
          options: [
            { value: '稳定版 (Recommended)', label: '稳定版', recommended: true },
            { value: '预览版', label: '预览版' },
          ],
        },
        {
          id: 'targets', header: '平台', question: '选择目标平台', input_kind: 'choice',
          multi_select: true, required: true,
          options: [{ value: 'linux', label: 'Linux' }, { value: 'macos', label: 'macOS' }],
        },
        {
          id: 'notes', header: '备注', question: '补充保密备注', input_kind: 'text',
          multi_select: false, required: true, is_secret: true, other_placeholder: '请输入保密备注…', options: [],
        },
      ],
    },
  });
  assert.equal(cardOf(app).querySelector('.iq-card-title').textContent, '请确认发布方式');
  assert.equal(titleOf(app), '选择发布渠道');
  assert.equal(optionsOf(app)[0].getAttribute('data-mode'), 'single');
  assert.match(optionsOf(app)[0].textContent, /稳定版/);
  assert.match(optionsOf(app)[0].textContent, /推荐/);
  assert.doesNotMatch(optionsOf(app)[0].textContent, /Recommended/);
  optionsOf(app)[0].click();
  actionOf(app, 'next').click();
  assert.equal(optionsOf(app)[0].getAttribute('data-mode'), 'multiple');
  optionsOf(app)[0].click();
  optionsOf(app)[1].click();
  actionOf(app, 'next').click();
  assert.equal(editorOf(app).type, 'password');
  assert.equal(editorOf(app).placeholder, '请输入保密备注…');
  typeInto(editorOf(app), '内部渠道');
  actionOf(app, 'submit').click();
  await flush();
  assert.deepEqual(app.calls[0].payload, {
    question_id: 'pq-normalized',
    action: 'submit',
    answers: {
      release: { selected: ['稳定版 (Recommended)'], other_text: '' },
      targets: { selected: ['linux', 'macos'], other_text: '' },
      notes: { selected: [], other_text: '内部渠道' },
    },
    note: '',
  });
}

function autoAdvanceThread() {
  return {
    id: 'thread-a',
    pending_question: {
      id: 'pq-auto-advance',
      title: '多题自动切题验收',
      questions: [
        {id: 'auto-one', title: '自动第一题', type: 'single', required: true,
          options: [{value: 'auto-a', label: '选项甲'}, {value: 'auto-b', label: '选项乙'}]},
        {id: 'auto-two', title: '自动第二题', type: 'single', required: true,
          options: [{value: 'next-a', label: '下一题甲'}, {value: 'next-b', label: '下一题乙'}]},
        {id: 'auto-three', title: '自动第三题', input_kind: 'confirm', required: true, options: []},
      ],
    },
  };
}

async function testAutoAdvancePositiveAndBoundaries() {
  for (const trigger of ['click', 'digit']) {
    const app = boot();
    app.api.sync(autoAdvanceThread());
    if (trigger === 'click') optionsOf(app)[0].click();
    else {
      app.document.body.focus();
      assert.equal(press(app.document.body, {key: '1'}).defaultPrevented, true);
    }
    assert.deepEqual(app.timerDelays, [160], trigger + ' 必须采用 160ms 确认拍');
    assert.equal(titleOf(app), '自动第一题');
    assert.equal(optionsOf(app)[0].classList.contains('is-selected'), true);
    assert.equal(stepsOf(app)[0].classList.contains('is-answered'), true);
    assert.equal(cardOf(app).querySelector('.iq-progress').textContent, '已答 1 / 3 题');
    app.advanceTime(159);
    assert.equal(titleOf(app), '自动第一题', trigger + ' 在确认拍结束前不得切题');
    app.advanceTime(1);
    assert.equal(titleOf(app), '自动第二题', trigger + ' 必须在约 160ms 后自动切题');
    assert.equal(stepsOf(app)[0].classList.contains('is-answered'), true, '切题后第 1 题必须保留已答标记');
    assert.equal(app.pendingTimers(), 0, '自动切题后不得残留定时器');
  }

  for (const inputKind of ['confirm', 'boolean']) {
    const synthesized = boot();
    synthesized.api.sync({
      id: 'thread-a',
      pending_question: {id: 'pq-' + inputKind, questions: [
        {id: 'synth-confirm', title: '合成单选确认题', input_kind: inputKind, required: true, options: []},
        {id: 'synth-next', title: '合成单选后的下一题', type: 'text', required: true, options: []},
      ]},
    });
    optionsOf(synthesized)[0].click();
    synthesized.advanceTime(160);
    assert.equal(titleOf(synthesized), '合成单选后的下一题', inputKind + ' 合成单选必须自动切题');
    assert.equal(stepsOf(synthesized)[0].classList.contains('is-answered'), true);
  }

  const text = boot();
  text.api.sync({
    id: 'thread-a',
    pending_question: {id: 'pq-text-auto', questions: [
      {id: 'text-first', title: '文本第一题', type: 'text', required: true, options: []},
      {id: 'text-second', title: '文本第二题', type: 'single', required: true,
        options: [{value: 'text-next', label: '下一题'}]},
    ]},
  });
  typeInto(editorOf(text), '文本题严禁自动切题');
  text.advanceTime(500);
  assert.equal(titleOf(text), '文本第一题', '文本题输入后严禁自动切题');
  assert.equal(text.pendingTimers(), 0);

  const reduced = boot({reducedMotion: true});
  reduced.api.sync(autoAdvanceThread());
  optionsOf(reduced)[0].click();
  assert.deepEqual(reduced.timerDelays, [60], '减少动态效果环境必须采用 60ms 极短确认拍');
  reduced.advanceTime(59);
  assert.equal(titleOf(reduced), '自动第一题');
  reduced.advanceTime(1);
  assert.equal(titleOf(reduced), '自动第二题');

  const multiple = boot();
  const multipleThread = autoAdvanceThread();
  multipleThread.pending_question.questions[0].type = 'multiple';
  multiple.api.sync(multipleThread);
  optionsOf(multiple)[0].click();
  optionsOf(multiple)[1].click();
  multiple.advanceTime(500);
  assert.equal(titleOf(multiple), '自动第一题', '多选题点选后严禁自动切题');
  assert.equal(multiple.pendingTimers(), 0);

  const cancelled = boot();
  cancelled.api.sync(autoAdvanceThread());
  optionsOf(cancelled)[0].click();
  optionsOf(cancelled)[0].click();
  cancelled.advanceTime(500);
  assert.equal(titleOf(cancelled), '自动第一题', '单选再次点击取消后严禁自动切题');
  assert.equal(optionsOf(cancelled)[0].classList.contains('is-selected'), false);
  assert.equal(cancelled.pendingTimers(), 0);

  for (const lastKind of ['single', 'confirm']) {
    const last = boot();
    const lastThread = autoAdvanceThread();
    if (lastKind === 'confirm') {
      lastThread.pending_question.questions = [
        {id: 'last-one', title: '倒数第二题', type: 'single', required: true,
          options: [{value: 'one', label: '一'}]},
        {id: 'last-confirm', title: '末题确认', input_kind: 'confirm', required: true, options: []},
      ];
    }
    last.api.sync(lastThread);
    stepsOf(last).at(-1).click();
    optionsOf(last)[0].click();
    last.advanceTime(500);
    assert.equal(titleOf(last), lastKind === 'confirm' ? '末题确认' : '自动第三题', '末题必须停留在原题');
    assert.equal(last.calls.length, 0, '末题单选或 confirm 严禁自动提交');
    assert.equal(last.pendingTimers(), 0, '末题不得安排自动切题定时器');
  }
}

async function testAutoAdvanceCancellationAndRaceGuards() {
  for (const manual of ['next', 'step']) {
    const app = boot();
    app.api.sync(autoAdvanceThread());
    optionsOf(app)[0].click();
    if (manual === 'next') actionOf(app, 'next').click();
    else stepsOf(app)[1].click();
    app.advanceTime(500);
    assert.equal(titleOf(app), '自动第二题', manual + ' 手动切题后不得发生第二次跳转');
    assert.equal(app.pendingTimers(), 0);
  }

  for (const interrupt of ['focus', 'input']) {
    const app = boot();
    app.api.sync(autoAdvanceThread());
    optionsOf(app)[0].click();
    const editor = editorOf(app);
    if (interrupt === 'focus') editor.focus();
    else typeInto(editor, '用户主动补充备注');
    app.advanceTime(500);
    assert.equal(titleOf(app), '自动第一题', interrupt + ' 自定义回复必须取消自动切题');
    assert.equal(editorOf(app), editor, interrupt + ' 后不得重建输入框');
    assert.equal(app.pendingTimers(), 0);
  }

  for (const interrupt of ['clear', 'thread', 'question', 'hide', 'empty', 'submit', 'skip']) {
    const app = boot();
    app.api.sync(autoAdvanceThread());
    optionsOf(app)[0].click();
    if (interrupt === 'clear') app.api.clearDraft('pq-auto-advance');
    else if (interrupt === 'thread') app.api.sync({...autoAdvanceThread(), id: 'thread-b'});
    else if (interrupt === 'question') {
      const replacement = autoAdvanceThread();
      replacement.pending_question.id = 'pq-replacement';
      app.api.sync(replacement);
    } else if (interrupt === 'hide') app.api.sync({id: 'thread-a', pending_question: null});
    else if (interrupt === 'empty') app.api.sync({id: 'thread-a', pending_question: {id: 'pq-empty', questions: []}});
    else if (interrupt === 'submit') actionOf(app, 'submit').click();
    else actionOf(app, 'skip').click();
    await flush();
    app.advanceTime(500);
    assert.equal(app.pendingTimers(), 0, interrupt + ' 必须清理自动切题定时器');
    if (interrupt === 'thread' || interrupt === 'question') {
      assert.equal(titleOf(app), '自动第一题', interrupt + ' 后旧定时器不得切换到新提问第 2 题');
      assert.equal(optionsOf(app)[0].classList.contains('is-selected'), false, interrupt + ' 后不得串用旧选中态');
    } else if (interrupt === 'clear') {
      assert.equal(titleOf(app), '自动第一题');
      assert.equal(optionsOf(app)[0].classList.contains('is-selected'), false);
    } else if (interrupt === 'submit' || interrupt === 'skip') {
      assert.equal(app.calls.length, 1, interrupt + ' 只能发出一次动作请求');
      assert.equal(dockOf(app).hidden, true);
    } else {
      assert.equal(dockOf(app).hidden, true);
    }
  }
}

async function testInlineCollapseContractAndLocatorExpansion() {
  const app = boot();
  app.api.sync(singleThread());
  const card = cardOf(app);
  const head = card.querySelector('.iq-inline-head');
  const collapseBtn = card.querySelector('.iq-inline-collapse-btn');
  assert.ok(head && collapseBtn, '卡片头部必须提供顶部收起/展开按钮');
  assert.ok(head.contains(collapseBtn), '收起/展开按钮必须位于 .iq-inline-head 顶部区域');
  assert.equal(collapseBtn.getAttribute('data-action'), 'toggle-inline-collapse');
  assert.equal(collapseBtn.textContent, '收起');
  assert.equal(collapseBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(card.querySelector('.iq-footer-nav').hidden, true, '单题卡片必须隐藏上一题/下一题导航');
  const multi = boot();
  multi.api.sync(multiThread());
  assert.equal(cardOf(multi).querySelector('.iq-footer-nav').hidden, false, '多题卡片必须保留上一题/下一题导航');

  optionsOf(app)[0].click();
  typeInto(editorOf(app), '收起前的草稿');
  const draftBefore = clone(app.api.getDraft('pq-single'));
  collapseBtn.click();
  assert.equal(card.classList.contains('is-collapsed'), true, '点击收起按钮必须切换 .is-collapsed');
  assert.equal(collapseBtn.textContent, '展开', '收起后按钮文案必须变为「展开」');
  assert.equal(collapseBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(collapseBtn.getAttribute('aria-label'), '展开提问');
  assert.equal(card.querySelector('.iq-inline-summary').textContent, '选择一种方案');
  assert.equal(editorOf(app).value, '收起前的草稿', '收起后输入草稿必须保留');
  assert.equal(optionsOf(app)[0].classList.contains('is-selected'), true, '收起后已选项草稿必须保留');
  assert.deepEqual(clone(app.api.getDraft('pq-single')), draftBefore, '收起后完整草稿不得丢失');

  app.api.sync(clone(singleThread()));
  assert.equal(cardOf(app).classList.contains('is-collapsed'), true, '同步刷新后卡片必须保持收起不弹回');
  assert.equal(cardOf(app).querySelector('.iq-inline-collapse-btn').textContent, '展开');
  assert.equal(editorOf(app).value, '收起前的草稿', '刷新后输入草稿必须保留');
  assert.equal(optionsOf(app)[0].classList.contains('is-selected'), true, '刷新后已选项草稿必须保留');

  cardOf(app).querySelector('.iq-inline-head').click();
  assert.equal(cardOf(app).classList.contains('is-collapsed'), false, '点击头部必须恢复展开');
  assert.equal(cardOf(app).querySelector('.iq-inline-collapse-btn').textContent, '收起');
  cardOf(app).querySelector('.iq-inline-collapse-btn').click();
  assert.equal(cardOf(app).classList.contains('is-collapsed'), true);
  cardOf(app).querySelector('.iq-inline-collapse-btn').click();
  assert.equal(cardOf(app).classList.contains('is-collapsed'), false, '点击「展开」按钮必须恢复展开');

  // 定位胶囊回跳：思考框被收起且卡片处于收起态时，一键同时展开思考框与卡片并聚焦。
  const targetCard = cardOf(app);
  targetCard.querySelector('.iq-inline-collapse-btn').click();
  assert.equal(targetCard.classList.contains('is-collapsed'), true);
  targetCard._rect = () => ({top: -1200, left: 0, right: 320, bottom: -1080, width: 320, height: 120});
  app.api.refreshLocator();
  assert.equal(dockOf(app).hidden, false, '卡片滚离视口后定位胶囊必须显示');
  app.worklogHost.open = false;
  dockOf(app).querySelector('.iq-locator-btn').click();
  assert.equal(app.worklogHost.open, true, '定位胶囊必须重新打开思考框');
  assert.equal(targetCard.classList.contains('is-collapsed'), false, '定位胶囊必须自动展开处于收起态的卡片');
  assert.ok(targetCard.contains(app.document.activeElement), '定位回跳后必须聚焦卡片内可交互控件');
  assert.equal(editorOf(app).value, '收起前的草稿', '定位展开后草稿不得丢失');
  assert.equal(optionsOf(app)[0].classList.contains('is-selected'), true, '定位展开后已选项不得丢失');
}

async function testDockCollapseStateAndDraftPreservation() {
  // 新契约：取消底部独立提问面板与收起按钮，草稿与焦点留在思考框内联卡片；底部只在卡片滚离视口时显示定位胶囊。
  const app = boot();
  app.api.sync(autoAdvanceThread());
  typeInto(editorOf(app), '同步刷新必须保留的备注');
  optionsOf(app)[0].click();
  assert.equal(app.pendingTimers(), 1, '单选自动切题定时器应已建立');
  const before = clone(app.api.getDraft('pq-auto-advance'));
  const editor = editorOf(app);
  editor.focus();
  editor.setSelectionRange(3, 3);
  assert.equal(actionOf(app, 'toggle-collapse'), null, '底部不再渲染独立提问面板的收起按钮');
  assert.equal(dockOf(app).querySelector('.iq-dock-head'), null, '底部仅保留单行定位胶囊，不渲染完整提问头');

  app.api.sync(clone(autoAdvanceThread()));
  assert.equal(cardOf(app).classList.contains('is-pending'), true, '同步刷新保持思考框内联待回答卡片');
  assert.equal(editorOf(app), editor, '同步刷新不得重建正在输入的节点');
  assert.equal(editor.value, '同步刷新必须保留的备注');
  assert.equal(app.document.activeElement, editor);
  assert.equal(editor.selectionStart, 3);
  assert.deepEqual(clone(app.api.getDraft('pq-auto-advance')), before, '同步刷新必须保留完整草稿');
  assert.equal(titleOf(app), '自动第一题');

  // 卡片在视口内时定位胶囊隐藏；滚离视口后显示单行胶囊，点击可展开思考框、滚回卡片并聚焦控件。
  const card = cardOf(app);
  assert.equal(dockOf(app).hidden, true, '卡片在视口内时 #questionDock 隐藏');
  card._rect = () => ({top: -1200, left: 0, right: 320, bottom: -1080, width: 320, height: 120});
  app.api.refreshLocator();
  assert.equal(dockOf(app).hidden, false, '卡片滚离视口时底部定位胶囊显示');
  assert.match(dockOf(app).className, /iq-dock iq-locator/);
  assert.equal(dockOf(app).querySelector('.iq-locator-label').textContent, '待你回答（3 题）');
  assert.equal(dockOf(app).querySelector('.iq-locator-title').textContent, '多题自动切题验收');
  assert.equal(dockOf(app).querySelector('.iq-locator-btn').textContent, '定位到问题 ↑');
  const details = app.worklogHost;
  details.open = false;
  dockOf(app).querySelector('.iq-locator-btn').click();
  assert.equal(details.open, true, '点击定位胶囊必须展开思考框');
  assert.equal(card._scrollIntoViewCalls.length, 1, '点击定位胶囊必须滚动回内联卡片');
  assert.ok(card.contains(app.document.activeElement), '点击定位胶囊必须聚焦卡片内首个可交互控件');
  card._rect = null;
  app.api.refreshLocator();
  assert.equal(dockOf(app).hidden, true, '卡片回到视口后定位胶囊重新隐藏');

  // 提交/跳过成功后原位切换为已回答卡片并解除待回答状态；定位胶囊隐藏、草稿清理。
  for (const action of ['submit', 'skip']) {
    const actionApp = boot();
    actionApp.api.sync(singleThread());
    if (action === 'submit') optionsOf(actionApp)[0].click();
    let release;
    const handler = () => new Promise((resolve) => { release = resolve; });
    if (action === 'submit') actionApp.setSubmitHandler(handler);
    else actionApp.setSkipHandler(handler);
    actionOf(actionApp, action).click();
    await flush();
    assert.equal(actionOf(actionApp, 'submit').disabled, true, action + ' 等待期间禁止重复动作');
    release();
    await flush();
    assert.equal(actionApp.calls.length, 1, action + ' 只发出一次请求');
    assert.equal(cardOf(actionApp), null, action + ' 成功后待回答内联卡片必须归档');
    assert.ok(actionApp.document.querySelector('.inline-question-card.is-answered'), action + ' 成功后原位切换为已回答卡片');
    assert.equal(dockOf(actionApp).hidden, true, action + ' 成功后定位胶囊隐藏');
    assert.equal(actionApp.api.getDraft('pq-single'), null, action + ' 成功后清理草稿');
  }

  const clear = boot();
  clear.api.sync(singleThread());
  optionsOf(clear)[0].click();
  typeInto(editorOf(clear), '待清理草稿');
  assert.ok(clear.api.getDraft('pq-single'));
  assert.equal(clear.api.clearDraft('pq-single'), true);
  assert.equal(clear.api.getDraft('pq-single'), null);
  assert.equal(optionsOf(clear)[0].classList.contains('is-selected'), false);
  assert.equal(editorOf(clear).value, '');
  clear.api.sync({id: 'thread-a', pending_question: null});
  assert.equal(clear.api.getDraft('pq-single'), null);
}

async function testCustomOnlySecretAndTextarea() {
  const custom = boot();
  custom.api.sync({
    id: 'thread-a',
    pending_question: {
      id: 'pq-custom',
      questions: [{ id: 'q-custom', title: '直接回复', type: 'text', required: true, options: [] }],
    },
  });
  assert.equal(editorOf(custom).tagName, 'INPUT');
  assert.equal(editorOf(custom).type, 'text');
  assert.equal(editorOf(custom).placeholder, '输入你自己的回复或补充说明（可选）…');
  typeInto(editorOf(custom), '  完全自定义  ');
  const enter = press(editorOf(custom), { key: 'Enter' });
  assert.equal(enter.defaultPrevented, true);
  await flush();
  assert.deepEqual(custom.calls[0].payload.answers, { 'q-custom': { selected: [], other_text: '完全自定义' } });

  const secret = boot();
  secret.api.sync({
    id: 'thread-a',
    pending_question: {
      id: 'pq-secret',
      questions: [{ id: 'q-secret', title: '密钥', type: 'text', is_secret: true, required: true, options: [] }],
    },
  });
  assert.equal(editorOf(secret).tagName, 'INPUT');
  assert.equal(editorOf(secret).type, 'password');
  typeInto(editorOf(secret), 'secret-value');
  actionOf(secret, 'submit').click();
  await flush();
  assert.deepEqual(secret.calls[0].payload.answers, { 'q-secret': { selected: [], other_text: 'secret-value' } });

  const textarea = boot();
  textarea.api.sync({
    id: 'thread-a',
    pending_question: {
      id: 'pq-textarea',
      questions: [{ id: 'q-textarea', title: '多行回复', type: 'text', multiline: true, required: true, options: [] }],
    },
  });
  assert.equal(editorOf(textarea).tagName, 'TEXTAREA');
  typeInto(editorOf(textarea), '第一行\n第二行');
  const textareaEnter = press(editorOf(textarea), { key: 'Enter' });
  assert.equal(textareaEnter.defaultPrevented, false, '多行文本框回车必须保留换行能力');
  assert.equal(textarea.calls.length, 0);
  actionOf(textarea, 'submit').click();
  await flush();
  assert.deepEqual(textarea.calls[0].payload.answers, { 'q-textarea': { selected: [], other_text: '第一行\n第二行' } });
}

async function testMultiNavigationAnsweredAndValidation() {
  const app = boot();
  app.api.sync(multiThread());
  assert.equal(stepsOf(app).length, 3);
  assert.equal(cardOf(app).querySelector('.iq-progress').textContent, '已答 0 / 3 题');
  actionOf(app, 'submit').click();
  assert.equal(app.calls.length, 0, '空提交不能发请求');
  assert.equal(cardOf(app).querySelector('.iq-feedback').hidden, false);
  assert.equal(cardOf(app).querySelector('.iq-feedback').textContent, '请先选择至少一个选项或填写自定义回复');
  assert.equal(app.document.activeElement, editorOf(app), '校验失败必须聚焦当前题输入区');

  optionsOf(app)[0].click();
  assert.equal(stepsOf(app)[0].classList.contains('is-answered'), true);
  assert.equal(cardOf(app).querySelector('.iq-progress').textContent, '已答 1 / 3 题');
  actionOf(app, 'next').click();
  assert.equal(titleOf(app), '第二题：选择优先级');
  assert.equal(stepsOf(app)[1].classList.contains('is-current'), true);
  assert.equal(actionOf(app, 'prev').disabled, false);
  actionOf(app, 'prev').click();
  assert.equal(titleOf(app), '第一题：选择方向');
  assert.equal(optionsOf(app)[0].classList.contains('is-selected'), true);
  assert.equal(actionOf(app, 'prev').disabled, true);

  stepsOf(app)[2].click();
  assert.equal(titleOf(app), '第三题：补充说明');
  assert.equal(stepsOf(app)[2].classList.contains('is-current'), true);
  typeInto(editorOf(app), '第三题回复');
  assert.equal(stepsOf(app)[2].classList.contains('is-answered'), true);
  assert.equal(cardOf(app).querySelector('.iq-progress').textContent, '已答 2 / 3 题');
  actionOf(app, 'submit').click();
  await flush();
  assert.deepEqual(app.calls[0].payload.answers, {
    'q-one': { selected: ['one-a'], other_text: '' },
    'q-two': { selected: [], other_text: '' },
    'q-three': { selected: [], other_text: '第三题回复' },
  });
}

async function testImeAndKeyboard() {
  const app = boot();
  app.api.sync({
    id: 'thread-a',
    pending_question: {
      id: 'pq-keys',
      questions: [
        {
          id: 'key-one', title: '键盘第一题', type: 'single', required: true,
          options: [{ value: 'k1', label: '键一' }, { value: 'k2', label: '键二' }, { value: 'k3', label: '键三' }],
        },
        {
          id: 'key-two', title: '键盘第二题', type: 'single', required: true,
          options: [{ value: 'k4', label: '键四' }, { value: 'k5', label: '键五' }],
        },
      ],
    },
  });
  app.document.body.focus();
  const digit = press(app.document.body, { key: '2' });
  assert.equal(digit.defaultPrevented, true);
  assert.equal(optionsOf(app)[1].classList.contains('is-selected'), true);
  const composingDigit = press(app.document.body, { key: '1', isComposing: true });
  assert.equal(composingDigit.defaultPrevented, false);
  assert.equal(optionsOf(app)[0].classList.contains('is-selected'), false);
  const legacyDigit = press(app.document.body, { key: '3', keyCode: 229 });
  assert.equal(legacyDigit.defaultPrevented, false);
  assert.equal(optionsOf(app)[2].classList.contains('is-selected'), false);
  const modifiedDigit = press(app.document.body, { key: '3', ctrlKey: true });
  assert.equal(modifiedDigit.defaultPrevented, false);
  assert.equal(optionsOf(app)[2].classList.contains('is-selected'), false);

  const firstEditor = editorOf(app);
  firstEditor.focus();
  press(firstEditor, { key: '1' });
  assert.equal(optionsOf(app)[0].classList.contains('is-selected'), false, '输入框内数字不能触发选项快捷键');
  const composingEnter = press(firstEditor, { key: 'Enter', isComposing: true });
  assert.equal(composingEnter.defaultPrevented, false);
  assert.equal(titleOf(app), '键盘第一题');
  const legacyEnter = press(firstEditor, { key: 'Enter', keyCode: 229 });
  assert.equal(legacyEnter.defaultPrevented, false);
  assert.equal(titleOf(app), '键盘第一题');
  const shiftEnter = press(firstEditor, { key: 'Enter', shiftKey: true });
  assert.equal(shiftEnter.defaultPrevented, false);
  assert.equal(titleOf(app), '键盘第一题');
  assert.equal(app.calls.length, 0);

  const nextEnter = press(firstEditor, { key: 'Enter' });
  assert.equal(nextEnter.defaultPrevented, true);
  assert.equal(titleOf(app), '键盘第二题');
  assert.equal(app.document.activeElement, editorOf(app));
  app.document.body.focus();
  press(app.document.body, { key: '1' });
  assert.equal(optionsOf(app)[0].classList.contains('is-selected'), true);
  typeInto(editorOf(app), '最后一题补充');
  press(editorOf(app), { key: 'Enter' });
  await flush();
  assert.equal(app.calls.length, 1);
  assert.deepEqual(app.calls[0].payload.answers, {
    'key-one': { selected: ['k2'], other_text: '' },
    'key-two': { selected: ['k4'], other_text: '最后一题补充' },
  });
}

async function testRepeatedSyncPreservesDraftAndFocus() {
  const app = boot();
  const thread = multiThread();
  app.api.sync(thread);
  optionsOf(app)[0].click();
  optionsOf(app)[2].click();
  typeInto(editorOf(app), '保留甲');
  actionOf(app, 'next').click();
  optionsOf(app)[1].click();
  const editor = editorOf(app);
  typeInto(editor, '保留乙');
  editor.focus();
  editor.setSelectionRange(2, 2);

  const refreshed = clone(thread);
  refreshed.pending_question.title = '流式刷新后的标题';
  app.api.sync(refreshed);
  app.api.sync(clone(refreshed));
  assert.equal(editorOf(app), editor, '重复同步不得重建正在输入的节点');
  assert.equal(editorOf(app).value, '保留乙');
  assert.equal(app.document.activeElement, editor);
  assert.equal(editor.selectionStart, 2);
  assert.equal(editor.selectionEnd, 2);
  assert.equal(titleOf(app), '第二题：选择优先级');
  assert.equal(stepsOf(app)[1].classList.contains('is-current'), true);
  assert.equal(stepsOf(app)[0].classList.contains('is-answered'), true);
  assert.equal(cardOf(app).querySelector('.iq-card-title').textContent, '流式刷新后的标题');
  assert.equal(dockOf(app).nextSibling, app.island, '重复同步不得移动选择栏节点');
  const draft = clone(app.api.getDraft('pq-multi'));
  assert.equal(draft.current_index, 1);
  assert.deepEqual(draft.answers['q-one'], { selected: ['one-a', 'one-c'], other_text: '保留甲' });
  assert.deepEqual(draft.answers['q-two'], { selected: ['two-b'], other_text: '保留乙' });

  stepsOf(app)[2].click();
  typeInto(editorOf(app), '第三题同步');
  actionOf(app, 'submit').click();
  await flush();
  assert.deepEqual(app.calls[0].payload.answers, {
    'q-one': { selected: ['one-a', 'one-c'], other_text: '保留甲' },
    'q-two': { selected: ['two-b'], other_text: '保留乙' },
    'q-three': { selected: [], other_text: '第三题同步' },
  });
}

async function testSubmitFailureAndDuplicateGuard() {
  const app = boot();
  app.api.sync(singleThread());
  optionsOf(app)[1].click();
  const editor = editorOf(app);
  typeInto(editor, '失败也必须保留');
  let rejectSubmit;
  app.setSubmitHandler(() => new Promise((resolve, reject) => { rejectSubmit = reject; }));
  actionOf(app, 'submit').click();
  assert.equal(actionOf(app, 'submit').disabled, true);
  assert.equal(actionOf(app, 'submit').classList.contains('is-loading'), true);
  assert.equal(actionOf(app, 'submit').textContent, '提交中…');
  assert.equal(actionOf(app, 'skip').disabled, true);
  actionOf(app, 'submit').click();
  actionOf(app, 'skip').click();
  assert.equal(app.calls.length, 1, '提交中必须阻止重复提交与跳过');
  typeInto(editor, '失败也必须保留（等待中追加）');
  rejectSubmit(new Error('网络繁忙'));
  await flush();
  assert.equal(actionOf(app, 'submit').disabled, false);
  assert.equal(actionOf(app, 'submit').classList.contains('is-loading'), false);
  assert.equal(actionOf(app, 'submit').textContent, '提交并继续');
  assert.equal(actionOf(app, 'skip').disabled, false);
  assert.equal(optionsOf(app)[1].classList.contains('is-selected'), true);
  assert.equal(editorOf(app), editor);
  assert.equal(editor.value, '失败也必须保留（等待中追加）');
  const feedback = cardOf(app).querySelector('.iq-feedback');
  assert.equal(feedback.hidden, false);
  assert.equal(feedback.getAttribute('role'), 'alert');
  assert.match(feedback.textContent, /提交失败.*网络繁忙/);
  assert.match(feedback.textContent, /已保留/);
  assert.equal(app.toasts.at(-1).kind, 'err');
  assert.deepEqual(clone(app.api.getDraft('pq-single')).answers['q-single'], {
    selected: ['raw-beta'], other_text: '失败也必须保留（等待中追加）',
  });

  app.setSubmitHandler(async () => {});
  actionOf(app, 'submit').click();
  await flush();
  assert.equal(app.calls.length, 2);
  assert.deepEqual(app.calls[1].payload.answers['q-single'], {
    selected: ['raw-beta'], other_text: '失败也必须保留（等待中追加）',
  });
}

async function testSkipFailureAndPayload() {
  const app = boot();
  app.api.sync(singleThread());
  optionsOf(app)[0].click();
  typeInto(editorOf(app), '跳过失败也保留');
  let rejectSkip;
  app.setSkipHandler(() => new Promise((resolve, reject) => { rejectSkip = reject; }));
  actionOf(app, 'skip').click();
  assert.equal(actionOf(app, 'skip').disabled, true);
  assert.equal(actionOf(app, 'skip').classList.contains('is-loading'), true);
  assert.equal(actionOf(app, 'skip').textContent, '跳过中…');
  assert.equal(actionOf(app, 'submit').disabled, true);
  rejectSkip(new Error('稍后再试'));
  await flush();
  assert.equal(actionOf(app, 'skip').disabled, false);
  assert.equal(actionOf(app, 'submit').disabled, false);
  assert.equal(optionsOf(app)[0].classList.contains('is-selected'), true);
  assert.equal(editorOf(app).value, '跳过失败也保留');
  assert.match(cardOf(app).querySelector('.iq-feedback').textContent, /跳过失败.*稍后再试/);

  app.setSkipHandler(async () => {});
  actionOf(app, 'skip').click();
  await flush();
  assert.deepEqual(app.calls.at(-1), {
    type: 'skip',
    threadId: 'thread-a',
    payload: { question_id: 'pq-single', action: 'skip', answers: {}, note: '' },
  });
  assert.equal(dockOf(app).hidden, true);
  assert.equal(app.api.getDraft('pq-single'), null);
}

async function testDraftClearAndThreadCleanup() {
  const app = boot();
  app.api.sync(singleThread());
  optionsOf(app)[0].click();
  typeInto(editorOf(app), '待清理');
  assert.ok(app.api.getDraft('pq-single'));
  assert.equal(app.api.clearDraft('pq-single'), true);
  assert.equal(app.api.getDraft('pq-single'), null, '清除后草稿映射必须被删除');
  assert.equal(optionsOf(app)[0].classList.contains('is-selected'), false);
  assert.equal(editorOf(app).value, '');
  assert.equal(app.api.clearDraft('not-exist'), false);

  optionsOf(app)[0].click();
  typeInto(editorOf(app), '线程甲草稿');
  app.api.sync({ id: 'thread-b', pending_question: null });
  assert.equal(dockOf(app).hidden, true);
  assert.equal(app.api.getDraft('pq-single'), null, '切走会话必须清理旧草稿');

  app.api.sync(singleThread());
  typeInto(editorOf(app), '同线程移除');
  app.api.sync({ id: 'thread-a', pending_question: null });
  assert.equal(app.api.getDraft('pq-single'), null, '提问被移除必须清理旧草稿');

  app.api.sync(singleThread());
  typeInto(editorOf(app), '旧提问');
  const next = singleThread();
  next.pending_question.id = 'pq-next';
  app.api.sync(next);
  assert.equal(app.api.getDraft('pq-single'), null, '新提问 id 必须清理已移除提问');
  assert.ok(app.api.getDraft('pq-next'));
}

// 直接拼接最新源码分片，执行真实接线函数；仅替换网络、渲染与时钟等外部边界。
function integrationApp() {
  const nodes = new Map();
  function element(id) {
    if (!nodes.has(id)) nodes.set(id, {
      id, value: '', hidden: false, innerHTML: '', textContent: '', dataset: {}, style: {},
      classList: {toggle() {}, contains() { return false; }, add() {}, remove() {}},
      setAttribute(name, value) { this[name] = value; }, removeAttribute(name) { delete this[name]; }, getAttribute() { return null; },
      addEventListener() {}, appendChild() {}, querySelector() { return null; }, querySelectorAll() { return []; },
    });
    return nodes.get(id);
  }
  const document = {
    hidden: false, visibilityState: 'visible', documentElement: element('html'), head: element('head'), body: element('body'),
    getElementById: element, createElement: element,
    querySelector() { return null; }, querySelectorAll() { return []; }, addEventListener() {},
  };
  const window = {addEventListener() {}};
  const calls = {threads: [], composer: 0, scroll: 0, toasts: [], requests: [], connections: [], queued: [], merged: [], evicted: [], sockets: []};
  let reply = {};
  const dock = {configureCount: 0, hooks: null, current: undefined};
  const directory = path.join(__dirname, '../static/src');
  const parts = fs.readdirSync(directory).filter(name => name.endsWith('.js')).sort().map(name => fs.readFileSync(path.join(directory, name), 'utf8'));
  const bundle = 'let follow = true;\n(() => {\n\'use strict\';\n' + parts.join('') + '\n})();\n';
  const bootstrap = `
    renderQueueTray=renderStream=resetHistory=scheduleTurn=notifyInbox=refreshSlashDirectory=scheduleDiff=renderContextAlertBanner=()=>{};
    finishConversationView=()=>{};restoreComposerChoice=()=>{};
    updateCard=()=>{};
    selectThread=async()=>{};refreshUsageView=()=>{};loadDrawerUsage=()=>{};
    renderThreads=rows=>__calls.threads.push(rows?Array.from(rows):null);
    scrollBottom=()=>{__calls.scroll++;};showToast=(text,duration)=>__calls.toasts.push({text,duration});
    apiFetch=async(path,opts)=>{__calls.requests.push({path,opts});if(__reply&&typeof __reply==='object'&&typeof __reply.message==='string'&&typeof __reply.stack==='string')throw __reply;return typeof __reply==='function'?__reply():__reply;};
    evictDetailCache=path=>{__calls.evicted.push(path);detailCache.delete(path);};
    const originalSync=syncComposerActions;syncComposerActions=()=>{__calls.composer++;originalSync();};
    const originalQueue=applyQueueThread;applyQueueThread=thread=>{__calls.queued.push(thread);originalQueue(thread);};
    const originalMerge=mergeTurn;mergeTurn=result=>{__calls.merged.push(result);originalMerge(result);};
    const originalConnect=connectThreadWs;connectThreadWs=tid=>{__calls.connections.push(tid);return originalConnect(tid);};
    Object.assign(globalThis,{__integration:{state,detailCache,cards,mergeThreadKeepingTurnControl,rowState,rowSub,isCloudThreadDone,syncComposerActions,connectThreadWs,connectEventsWs,loadThread,finalizeAnsweredQuestionUI,pruneInlineAnsweredQuestions,renderThinkingWorklog,renderThinkingCompactFeed,renderInlineAnsweredQuestionCard:window.TailAIInteractiveQuestions.renderInlineAnsweredQuestionCard},setFollow:value=>{follow=value;},setReply:value=>{__reply=value;}});
  `;
  const context = {
    window, document, navigator: {}, console, setTimeout, clearTimeout, queueMicrotask, performance, AbortController, crypto: require('node:crypto').webcrypto,
    localStorage: {getItem() { return null; }, setItem() {}}, CSS: {escape: String},
    location: {protocol: 'https:', host: 'localhost'}, __calls: calls, __reply: reply,
    WebSocket: class {
      constructor(url) { this.url = url; calls.sockets.push(this); }
      close() {}
      async emit(message) { await this.onmessage({data: JSON.stringify(message)}); }
    },
  };
  vm.runInNewContext(bundle.replace('  init();', bootstrap), context, {filename: 'interactive_questions_integration_bundle.js'});
  window.TailAIInteractiveQuestions = {
    renderInlineAnsweredQuestionCard: context.__integration.renderInlineAnsweredQuestionCard,
    configure(hooks) { dock.configureCount += 1; dock.hooks = hooks; },
    sync(thread) { dock.current = thread; },
  };
  return {
    ...context.__integration, calls, dock, document, window, context,
    setReply(value) { context.__reply = value; },
    setFollow(value) { context.setFollow(value); },
  };
}

function pendingQuestion(mode = 'live', count = 1) {
  return {
    id: 'pq-' + mode,
    mode,
    title: '请确认执行方式',
    questions: Array.from({length: count}, (_, index) => ({id: 'q-' + index, title: '问题 ' + (index + 1), input_kind: 'confirm', options: []})),
  };
}

function testThreadMergeAndSidebarRendering() {
  const app = integrationApp();
  const previous = {
    id: 'thread-a', running: true, active_turn_id: 7, running_input_mode: 'steer', supports_steer: true, supports_interrupt: false,
    awaiting_input: false, pending_question: null,
  };
  const pending = pendingQuestion('live', 2);
  Object.assign(previous, {awaiting_input: true, pending_question: pending, pending_question_count: 2, pending_question_mode: 'live'});
  const slim = app.mergeThreadKeepingTurnControl(previous, {id: 'thread-a', running: true, awaiting_input: true, pending_question_count: 2, pending_question_mode: 'live'});
  assert.equal(slim.active_turn_id, 7, '精简快照必须保留原轮控制');
  assert.equal(slim.running_input_mode, 'steer');
  assert.equal(slim.supports_steer, true);
  assert.equal(slim.pending_question, pending, '精简快照必须保留待回答载荷');
  assert.equal(previous.pending_question_count, 2, '合并不得修改原对象');
  const cleared = app.mergeThreadKeepingTurnControl(slim, {id: 'thread-a', running: false, awaiting_input: false});
  assert.deepEqual(
    [cleared.awaiting_input, cleared.pending_question, cleared.pending_question_count, cleared.pending_question_mode],
    [false, null, 0, null],
  );
  const replacement = pendingQuestion('followup');
  const replaced = app.mergeThreadKeepingTurnControl(slim, {awaiting_input: true, pending_question: replacement});
  assert.equal(replaced.pending_question, replacement, '新提问载荷必须覆盖旧提问');

  const questionFields = merged => [merged.awaiting_input, merged.pending_question, merged.pending_question_count, merged.pending_question_mode];
  const crossSlot = app.mergeThreadKeepingTurnControl(previous, {id: 'thread-a', running: true});
  assert.deepEqual(questionFields(crossSlot), [true, pending, 2, 'live'], '跨槽缺字段必须完整保留待回答状态');
  assert.equal(crossSlot.active_turn_id, 7, '跨槽缺字段必须保留原轮控制');
  const explicitClear = app.mergeThreadKeepingTurnControl(previous, {id: 'thread-a', running: true, awaiting_input: false});
  assert.deepEqual(questionFields(explicitClear), [false, null, 0, null], '跨槽显式解除必须立即清空');
  const sameSlot = app.mergeThreadKeepingTurnControl(previous, {id: 'thread-a', running: true, active_turn_id: 7});
  assert.deepEqual(questionFields(sameSlot), [false, null, 0, null], '同槽运行快照缺少提问字段仍按原逻辑清空');
  const ended = app.mergeThreadKeepingTurnControl(previous, {id: 'thread-a', running: false, active_turn_id: null});
  assert.deepEqual(questionFields(ended), [false, null, 0, null], '轮次结束后不得残留待回答状态');
  const slimDefaults = app.mergeThreadKeepingTurnControl(previous, {id: 'thread-a', running: true, awaiting_input: true});
  assert.deepEqual(questionFields(slimDefaults), [true, pending, 2, 'live'], '精简待回答快照缺省计数与模式时沿用旧值');
  const slimRefresh = app.mergeThreadKeepingTurnControl(previous, {id: 'thread-a', running: true, awaiting_input: true, pending_question_count: 3, pending_question_mode: 'followup'});
  assert.deepEqual(questionFields(slimRefresh), [true, pending, 3, 'followup'], '精简待回答快照必须同步最新计数与模式');

  const waiting = {id: 'lock', running: true, waiting_lock: true, awaiting_input: true, pending_question: pending};
  assert.match(app.rowState(waiting), /is-waiting-lock/, '等锁状态优先级保持不变');
  assert.doesNotMatch(app.rowState(waiting), /is-awaiting-input/);
  const awaiting = {id: 'awaiting', running: true, awaiting_input: true, pending_question: pending, last_started_at: Date.now() / 1000 - 2};
  assert.match(app.rowState(awaiting), /class="thread-state-ic is-awaiting-input" title="待回答：等待你选择或回复后继续">\?<\/span>/);
  assert.doesNotMatch(app.rowState(awaiting), /is-running/);
  assert.doesNotMatch(app.rowState(awaiting, true), /is-awaiting-input/, '本机会话不得套用云端待回答徽标');
  const singleSub = app.rowSub({id: 'single', awaiting_input: true, pending_question: pendingQuestion('live'), last_status: 'done', last_done_at: 10});
  assert.match(singleSub, /iq-status-pill-sm[\s\S]*待回答<\/span>/);
  assert.doesNotMatch(singleSub, /待回答 ·/);
  assert.doesNotMatch(singleSub, /完成 /);
  const multiSub = app.rowSub(awaiting);
  assert.match(multiSub, /待回答 · 2 题<\/span>/);
  assert.match(multiSub, /<span class="run-live-pill[^"]*" data-run-clock="awaiting"/, '运行中待回答必须并列实时计时');
  assert.match(multiSub, /data-omit-phase="1"/, '待回答运行胶囊不得重复阶段');
  assert.doesNotMatch(multiSub, /run-pulse-dot/, '待回答运行胶囊不再重复绘制脉冲点');
  const runningText=multiSub.match(/data-run-clock-text>(.*?)<\/span>/)[1];
  assert.doesNotMatch(runningText, /待回答/, '右侧运行胶囊不得重复输出第二个待回答');
  assert.match(runningText, /\d/);
  assert.equal((multiSub.replace(/<[^>]*>/g,'').match(/待回答/g)||[]).length,1,'待回答只保留黄色徽章一次');
  assert.match(multiSub.match(/title="([^"]*)"/)?.[1]||'',/^待回答 · \d/,'悬停标题必须保留完整待回答阶段');
  assert.doesNotMatch(app.rowSub(awaiting, true), /iq-status-pill-sm/);
  assert.match(app.rowSub({id: 'compact', compacting: true, awaiting_input: true}), /压缩中/);
  assert.doesNotMatch(app.rowSub({id: 'compact', compacting: true, awaiting_input: true}), /待回答/);
  assert.equal(app.isCloudThreadDone({...awaiting, running: false, last_status: 'done', unread_done: 0}), false);
  assert.equal(app.isCloudThreadDone({id: 'done', running: false, last_status: 'done', unread_done: 0}), true);
  assert.match(LIVE_SOURCE, /const applySidebarThreadEvent=applyThreadEvent;/);
  assert.match(LIVE_SOURCE, /notifyInbox\(\{?\.\.\.row/);
  assert.match(SHELL_SOURCE, /function setThreadManualConfirm\(/);
}

async function testCrossSlotQuestionEventSync() {
  const app = integrationApp();
  const pending = pendingQuestion('live', 2);
  const thread = {id: 'thread-a', running: true, active_turn_id: 7, awaiting_input: true, pending_question: pending, pending_question_count: 2, pending_question_mode: 'live'};
  Object.assign(app.state, {activeThreadId: thread.id, activeThread: {...thread}, threads: [{...thread}], messages: [], turnControls: true});
  app.syncComposerActions();
  app.connectEventsWs();
  const socket = app.calls.sockets.at(-1);
  await socket.emit({type: 'events_snapshot', version: 1, threads: [{id: thread.id, running: true}]});
  for (const row of [app.state.activeThread, app.state.threads[0]]) {
    assert.equal(row.awaiting_input, true, '全局跨槽快照不得解除待回答');
    assert.equal(row.pending_question, pending, '全局跨槽快照不得卸掉提问载荷');
    assert.equal(row.pending_question_count, 2);
    assert.equal(row.pending_question_mode, 'live');
  }
  assert.equal(app.dock.current, app.state.activeThread, '保留提问时底部选择栏必须继续同步');
  await socket.emit({type: 'thread_progress', thread_id: thread.id, phase: 'awaiting', awaiting_input: true, pending_question_count: 3, pending_question_mode: 'followup'});
  for (const row of [app.state.activeThread, app.state.threads[0]]) {
    assert.equal(row.pending_question, pending, '进度心跳缺少选项全文时必须保留卡片');
    assert.equal(row.pending_question_count, 3, '进度心跳必须同步待回答计数');
    assert.equal(row.pending_question_mode, 'followup', '进度心跳必须同步待回答模式');
  }
  assert.equal(app.dock.current, app.state.activeThread);
  await socket.emit({type: 'thread_state', thread: {id: thread.id, running: true, awaiting_input: false}});
  for (const row of [app.state.activeThread, app.state.threads[0]]) {
    assert.deepEqual([row.awaiting_input, row.pending_question, row.pending_question_count, row.pending_question_mode], [false, null, 0, null]);
  }
  assert.equal(app.dock.current, null, '显式解除后底部选择栏必须立即清除');
  Object.assign(app.state.activeThread, thread);
  Object.assign(app.state.threads[0], thread);
  await socket.emit({type: 'thread_progress', thread_id: thread.id, phase: 'tools', awaiting_input: false, pending_question_count: 0, pending_question_mode: null});
  assert.equal(app.state.activeThread.pending_question, null, '进度心跳显式解除待回答时必须清空');
  assert.equal(app.state.threads[0].pending_question, null);
  assert.equal(app.dock.current, null);
}

async function testLoadThreadCrossSlotQuestionMerge() {
  const app = integrationApp();
  const pending = pendingQuestion('live', 2);
  const thread = {id: 'thread-a', running: true, active_turn_id: 7, awaiting_input: true, pending_question: pending, pending_question_count: 2, pending_question_mode: 'live'};
  Object.assign(app.state, {activeThreadId: thread.id, activeThread: {...thread}, threads: [{...thread}], messages: [], turnControls: true});
  app.setReply({version: 1, thread: {id: thread.id, running: true, title: '主槽标题'}, messages: []});
  await app.loadThread(thread.id, false);
  assert.equal(app.state.activeThread.title, '主槽标题', '主槽详情仍需更新其他字段');
  assert.equal(app.state.activeThread.pending_question, pending, '详情加载不得覆写旧槽提问卡片');
  assert.equal(app.state.activeThread.awaiting_input, true);
  assert.equal(app.state.activeThread.pending_question_count, 2);
  assert.equal(app.state.activeThread.pending_question_mode, 'live');
  assert.equal(app.state.threads[0].pending_question, pending, '侧栏行也不得丢提问载荷');

  const latestPending = pendingQuestion('followup');
  const oldSlotDetail = {id: thread.id, running: true, active_turn_id: 8, awaiting_input: true, pending_question: latestPending, pending_question_count: 1, pending_question_mode: 'followup'};
  app.setReply({version: 2, thread: oldSlotDetail, messages: []});
  await app.loadThread(thread.id, false);
  assert.equal(app.state.activeThread.pending_question, latestPending, '旧槽携带轮次与提问时必须完整采用最新详情');
  assert.equal(app.state.activeThread.active_turn_id, 8);
  assert.equal(app.state.activeThread.pending_question_count, 1);
  assert.equal(app.state.activeThread.pending_question_mode, 'followup');
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

async function testTurnQuestionLiveSync() {
  const app = integrationApp();
  const thread = {id: 'thread/a', running: true, active_turn_id: 3};
  Object.assign(app.state, {activeThreadId: thread.id, activeThread: {...thread}, threads: [{...thread}], messages: [], turnControls: true});
  app.connectThreadWs(thread.id);
  const socket = app.calls.sockets.at(-1);
  assert.match(socket.url, /thread%2Fa/);
  const pending = pendingQuestion('live', 2);
  await socket.emit({type: 'turn_question', thread_id: thread.id, awaiting_input: true, pending_question: pending});
  for (const row of [app.state.activeThread, app.state.threads[0]]) {
    assert.equal(row.awaiting_input, true);
    assert.deepEqual(plain(row.pending_question), pending);
    assert.equal(row.pending_question_count, 2);
    assert.equal(row.pending_question_mode, 'live');
  }
  assert.deepEqual(plain(app.calls.threads.at(-1)), [thread.id]);
  assert.ok(app.calls.composer > 0);
  assert.equal(app.calls.scroll, 1, '跟随态首次出现选择栏必须轻贴底');
  assert.equal(app.dock.current, app.state.activeThread);
  app.setFollow(false);
  await socket.emit({type: 'turn_question', thread_id: thread.id, awaiting_input: true, pending_question: pending});
  assert.equal(app.calls.scroll, 1, '用户离开跟随态时不得强制滚动');
  await socket.emit({type: 'turn_question', thread_id: thread.id, awaiting_input: false, pending_question: null});
  assert.equal(app.state.activeThread.pending_question, null);
  assert.equal(app.state.activeThread.pending_question_count, 0);
  assert.equal(app.state.activeThread.pending_question_mode, null);
  assert.equal(app.dock.current, null);
  const composerCount = app.calls.composer;
  await socket.emit({type: 'turn_question', thread_id: 'other', awaiting_input: true, pending_question: pending});
  assert.equal(app.calls.composer, composerCount, '其他会话提问不得影响当前输入区');
}

async function testTurnDoneFollowupAndComposerHints() {
  const app = integrationApp();
  const thread = {id: 'thread-a', running: true, active_turn_id: 8, last_status: 'running'};
  Object.assign(app.state, {activeThreadId: thread.id, activeThread: {...thread}, threads: [{...thread}], messages: [], turnControls: true});
  app.connectThreadWs(thread.id);
  const socket = app.calls.sockets.at(-1);
  app.setFollow(false);
  app.syncComposerActions();
  const runningHint = '待回答 · 请在上方选择栏作答并点击「提交并继续」，提交后原轮自动继续';
  const idleHint = '待回答 · 请在上方选择栏选择或填写自定义回复，提交后自动继续';
  await socket.emit({type: 'turn_question', thread_id: thread.id, awaiting_input: true, pending_question: pendingQuestion('live')});
  assert.equal(app.document.getElementById('turnHint').hidden, false);
  assert.equal(app.document.getElementById('turnHint').textContent, runningHint);
  const pending = pendingQuestion('followup');
  await socket.emit({type: 'turn_done', thread_id: thread.id, message_id: 8, status: 'done', thread: {
    id: thread.id, running: false, active_turn_id: null, awaiting_input: true, pending_question: pending,
    pending_question_count: 1, pending_question_mode: 'followup', last_status: 'done',
  }});
  assert.deepEqual(JSON.parse(JSON.stringify(app.state.activeThread.pending_question)), pending, '轮次结束必须立即写入兜底提问');
  assert.deepEqual(JSON.parse(JSON.stringify(app.state.threads[0].pending_question)), pending);
  assert.equal(app.dock.current, app.state.activeThread);
  assert.equal(app.document.getElementById('turnHint').textContent, idleHint);
  assert.equal(app.document.getElementById('turnHint').hidden, false, '非运行态待回答也必须显示提示');
  assert.match(app.rowState(app.state.threads[0]), /is-awaiting-input/);
  assert.match(app.rowSub(app.state.threads[0]), /待回答/);
  await socket.emit({type: 'turn_done', thread_id: thread.id, message_id: 8, status: 'done', thread: {
    id: thread.id, running: false, active_turn_id: null, awaiting_input: false, pending_question: null,
  }});
  assert.equal(app.state.activeThread.pending_question, null, '轮次结束显式解除后不得残留提问');
  assert.equal(app.state.activeThread.pending_question_count, 0);
  assert.equal(app.state.activeThread.pending_question_mode, null);
  assert.equal(app.dock.current, null, '轮次结束后选择栏必须清除');

  app.syncComposerActions();
  assert.equal(app.dock.configureCount, 1, '重复同步只能注册一次回调');
  app.state.activePcSessionId = 'pc-a';
  app.syncComposerActions();
  assert.equal(app.dock.current, null, '本机会话必须隐藏云端选择栏');
  app.state.activePcSessionId = null;
  app.state.activeThread = null;
  app.syncComposerActions();
  assert.equal(app.dock.current, null, '无活动会话必须隐藏选择栏');
  delete app.window.TailAIInteractiveQuestions;
  assert.doesNotThrow(() => app.syncComposerActions(), '选择栏模块缺失时必须静默降级');
}

async function testQuestionResponseSubmitAndSkip() {
  const app = integrationApp();
  const thread = {id: 'thread/a', running: true, awaiting_input: true, pending_question: pendingQuestion('live'), pending_question_count: 1, pending_question_mode: 'live'};
  Object.assign(app.state, {activeThreadId: thread.id, activeThread: {...thread}, threads: [{...thread}], messages: [], turnControls: true});
  app.syncComposerActions();
  const path = '/api/threads/' + encodeURIComponent(thread.id);
  app.detailCache.set(path, {thread: {...thread}});
  const payload = {question_id: 'pq-live', action: 'submit', answers: {'q-0': {selected: ['true'], other_text: ''}}, note: ''};
  app.setReply({mode: 'live', summary: '已提交 1 题回答'});
  await app.dock.hooks.onSubmit(thread.id, payload);
  assert.deepEqual(plain(app.calls.requests.at(-1)), {path: path + '/question-response', opts: {method: 'POST', body: JSON.stringify(payload)}});
  assert.ok(app.calls.evicted.includes(path));
  assert.equal(app.detailCache.has(path), false);
  for (const row of [app.state.activeThread, app.state.threads[0]]) {
    assert.deepEqual([row.awaiting_input, row.pending_question, row.pending_question_count, row.pending_question_mode], [false, null, 0, null]);
  }
  assert.equal(app.dock.current, null);
  assert.deepEqual(plain(app.calls.toasts.at(-1)), {text: '已提交 1 题回答', duration: 2600});
  assert.deepEqual(plain(app.calls.threads.at(-1)), [thread.id]);

  const followup = {id: thread.id, running: false, awaiting_input: true, pending_question: pendingQuestion('followup'), pending_question_count: 1, pending_question_mode: 'followup'};
  Object.assign(app.state.activeThread, followup);
  Object.assign(app.state.threads[0], followup);
  app.syncComposerActions();
  app.setReply({mode: 'followup', started: true, summary: '已提交回答'});
  const beforeConnections = app.calls.connections.length;
  await app.dock.hooks.onSubmit(thread.id, payload);
  assert.equal(app.state.activeThread.running, true, '真实布尔 started 响应也必须恢复运行态');
  assert.equal(app.state.activeThread.pending_question, null);
  assert.equal(app.state.threads[0].running, true);
  assert.equal(app.calls.connections.length, beforeConnections + 1, '续聊必须重连专属流');
  assert.equal(app.calls.connections.at(-1), thread.id);
  assert.equal(app.calls.sockets.at(-1).url.includes('known_version'), false);

  const startedThread = {id: thread.id, running: true, active_turn_id: 9};
  app.setReply({mode: 'followup', started: {
    thread: startedThread,
    user_message: {id: 11, role: 'user', content: '确认'},
    assistant_message: {id: 12, role: 'assistant', status: 'streaming', content: '继续执行'},
  }});
  await app.dock.hooks.onSubmit(thread.id, payload);
  assert.equal(app.calls.queued.at(-1), startedThread, '扩展 started.thread 响应必须复用队列会话应用逻辑');
  assert.equal(app.calls.merged.at(-1).thread, startedThread);
  assert.ok(app.state.messages.some(message => message.id === 12 && message.content === '继续执行'));

  const skipPayload = {question_id: 'pq-live', action: 'submit', answers: {}, note: ''};
  app.setReply({summary: '已跳过提问'});
  await app.dock.hooks.onSkip(thread.id, skipPayload);
  assert.deepEqual(JSON.parse(app.calls.requests.at(-1).opts.body), {...skipPayload, action: 'skip'});
  assert.equal(app.state.activeThread.awaiting_input, false);
  assert.equal(app.state.activeThread.pending_question, null);
  assert.deepEqual(plain(app.calls.toasts.at(-1)), {text: '已跳过提问', duration: 2400});

  Object.assign(app.state.activeThread, followup);
  app.setReply(new Error('提问已过期'));
  await assert.rejects(() => app.dock.hooks.onSubmit(thread.id, payload), /提问已过期/);
  assert.equal(app.state.activeThread.pending_question.id, 'pq-followup', '提交失败不得提前清除待回答状态');
}

function answeredCardCount(html) {
  return (String(html).match(/<section class="inline-question-card is-answered"/g) || []).length;
}

async function testAgyAnsweredQuestionDuplicationRegression() {
  const app = integrationApp();
  const pending = {...pendingQuestion('agy'), message_id: 2, tool_id: 'tool-question-1'};
  const thread = {id: 'thread-a', running: true, awaiting_input: true, pending_question: pending};
  const msg = {id: 2, role: 'assistant', status: 'streaming', content: '', thinking: '', tool_events: [], stage_metrics: {trace_stream: []}};
  Object.assign(app.state, {activeThreadId: thread.id, activeThread: thread, threads: [thread], messages: [msg], turnControls: true});
  app.connectThreadWs(thread.id);
  const socket = app.calls.sockets.at(-1);
  app.finalizeAnsweredQuestionUI(thread.id, pending, 'submit', {answers: {'q-0': {selected: ['true'], other_text: ''}}, questions: pending.questions});
  assert.equal(msg._inlineAnsweredQuestions.length, 1, '无工具事件时必须保留本地已答兜底');
  assert.equal(msg._inlineAnsweredQuestions[0].tool_id, pending.tool_id, '兜底项必须保留工具标识');
  const parsed = {thinking: '', content: ''};
  const renderers = [
    (seg = {final: true}) => app.renderThinkingWorklog(msg, msg.stage_metrics, parsed, {}, {}, seg, 0),
    (seg = {final: true}) => app.renderThinkingCompactFeed(msg, msg.stage_metrics, {}, seg, 0),
  ];
  for (const render of renderers) {
    assert.equal(answeredCardCount(render()), 1, '真实工具到达前只显示一张兜底卡片');
    assert.doesNotMatch(render(), /17 秒/, '兜底卡片不应伪造耗时');
    assert.equal(answeredCardCount(render({final: false})), 0, '非尾段不得渲染整条消息的兜底卡片');
  }
  const questionTool = {
    id: pending.tool_id, title: 'Tool: ask_question', status: 'done', duration_ms: 17397,
    detail: JSON.stringify({questions: pending.questions}),
    question_resolution: {question_id: pending.id, action: 'answer', answers: {'q-0': {selected: ['true'], other_text: ''}}, questions: pending.questions},
  };
  const trace = [{kind: 'tool', tool_id: pending.tool_id, text: 'Tool: ask_question'}];
  msg.tool_events = [questionTool];
  msg.stage_metrics = {trace_stream: trace};
  // 即使尚未触发同步清理，渲染层也必须自行过滤被真实工具覆盖的兜底项。
  assert.equal(msg._inlineAnsweredQuestions.length, 1);
  for (const render of renderers) {
    const html = render();
    assert.equal(answeredCardCount(html), 1, '真实工具与兜底项并存时只能渲染一张已回答卡片');
    assert.match(html, /17 秒/, '已回答卡片必须保留后端真实耗时');
    assert.equal(answeredCardCount(render({final: false, items: trace})), 1, '非尾段只渲染本段真实工具，不再追加兜底');
  }
  await socket.emit({type: 'turn_update', thread_id: thread.id, message_id: msg.id, tool_events: [questionTool], telemetry: {stage_metrics: {trace_stream: trace}}});
  assert.equal(msg.tool_events[0].duration_ms, 17397, '实时同步必须写入真实工具事件');
  assert.equal(msg._inlineAnsweredQuestions, undefined, 'turn_update 清理后不得残留旧兜底项');
  for (const render of renderers) assert.equal(answeredCardCount(render()), 1, '实时同步后仍只显示真实工具卡片');
}

function testAnsweredQuestionCoverageMatches() {
  const app = integrationApp();
  const item = {kind: 'question', tool_id: '', question_resolution: {questions: [{title: ' 是否\n继续？ '}], answers: {}}};
  const signatureMsg = {tool_events: [{id: 'other', title: 'Tool: ask_question', status: 'done', detail: JSON.stringify({questions: [{title: '是否 继续？'}]})}]};
  assert.equal(app.pruneInlineAnsweredQuestions({...signatureMsg, _inlineAnsweredQuestions: [item]}), true, '缺少 question_id 时按已完成工具题干签名去重');
  const runningMsg = {tool_events: [{...signatureMsg.tool_events[0], status: 'running'}]};
  assert.equal(app.pruneInlineAnsweredQuestions({...runningMsg, _inlineAnsweredQuestions: [item]}), false, '未完成且无回答快照的工具不能覆盖兜底');
  const byTrace = {stage_metrics: {trace_stream: [{kind: 'question', question_id: 'pq-trace'}]}, _inlineAnsweredQuestions: [{question_id: 'pq-trace'}]};
  assert.equal(app.pruneInlineAnsweredQuestions(byTrace), true, '原生 question 轨迹按 question_id 覆盖兜底');
  const byToolId = {tool_events: [{id: 'tool-only', title: 'Tool: ask_question', status: 'running'}], _inlineAnsweredQuestions: [{tool_id: 'tool-only'}]};
  assert.equal(app.pruneInlineAnsweredQuestions(byToolId), true, 'tool_id 命中时应精准去重');
  const fallback = {_inlineAnsweredQuestions: [item]};
  const parsed = {thinking: '', content: ''};
  assert.equal(answeredCardCount(app.renderThinkingWorklog(fallback, {trace_stream: []}, parsed, {}, {}, {final: true}, 0)), 1);
  assert.equal(answeredCardCount(app.renderThinkingCompactFeed(fallback, {trace_stream: []}, {}, {final: true}, 0)), 1, '纯兜底历史消息仍应正常渲染已答卡片');
}

function pendingCount(html) {
  return (String(html).match(/<section class="inline-question-card is-pending/g) || []).length;
}

async function testStreamingMultiRoundPendingPlacementRegression() {
  const firstQuestions = [{id: 'q-first', title: '第一轮问题', input_kind: 'confirm', options: []}];
  const secondQuestions = [{id: 'q-second', title: '第二轮问题', input_kind: 'confirm', options: []}];
  const firstResolution = {question_id: 'pq-first', action: 'answer', answers: {'q-first': {selected: ['true'], other_text: ''}}, questions: firstQuestions};
  for (const firstKind of ['question', 'tool']) {
    for (const variant of ['no-tool-id', 'new-tool-id', 'old-tool-id-with-anchor']) {
      const app = integrationApp();
      const firstTool = {id: 'tool-first', title: 'Tool: ask_question', status: 'done', detail: JSON.stringify({questions: firstQuestions}), question_resolution: firstResolution};
      const secondTool = {id: 'tool-second', title: 'Tool: ask_question', status: 'running', question_id: 'pq-second', detail: JSON.stringify({questions: secondQuestions})};
      const firstTrace = firstKind === 'question'
        ? {kind: 'question', id: 'trace-first', tool_id: 'tool-first', question_id: 'pq-first', status: 'answered', question_resolution: firstResolution, questions: firstQuestions}
        : {kind: 'tool', tool_id: 'tool-first'};
      const trace = [
        firstTrace,
        {kind: 'commentary', id: 'commentary-second', text: '第二轮说明已经到达'},
        {kind: 'tool', tool_id: 'tool-second'},
      ];
      const pending = {id: 'pq-second', message_id: 2, title: '请确认第二轮', questions: secondQuestions};
      if (variant === 'new-tool-id') pending.tool_id = 'tool-second';
      if (variant === 'old-tool-id-with-anchor') {
        pending.tool_id = 'tool-first';
        pending.anchor_trace_id = 'commentary-second';
      }
      const thread = {id: 'thread-a', running: true, awaiting_input: true, pending_question: pending};
      const msg = {
        id: 2, role: 'assistant', status: 'streaming', content: '', thinking: '',
        tool_events: firstKind === 'tool' ? [firstTool, secondTool] : [secondTool],
        stage_metrics: {trace_stream: trace},
      };
      Object.assign(app.state, {activeThreadId: thread.id, activeThread: thread, threads: [thread], messages: [msg], turnControls: true});
      const html = app.renderThinkingWorklog(msg, msg.stage_metrics, {thinking: '', content: ''}, {}, {}, {final: true}, 0);
      const firstPosition = html.indexOf('data-inline-question-id="pq-first"');
      const pendingPosition = html.indexOf('data-inline-question-id="pq-second"');
      const commentaryPosition = html.indexOf('第二轮说明已经到达');
      assert.equal(answeredCardCount(html), 1, firstKind + '/' + variant + ' 第一题必须只保留一张已答卡片');
      assert.equal(pendingCount(html), 1, firstKind + '/' + variant + ' 第二题必须只有一张待答卡片');
      assert.ok(firstPosition >= 0, firstKind + '/' + variant + ' 必须保留第一题已答卡片');
      assert.ok(commentaryPosition > firstPosition, firstKind + '/' + variant + ' 新说明必须位于第一题之后');
      assert.ok(pendingPosition > commentaryPosition, firstKind + '/' + variant + ' 新待答卡片必须落到新说明之后，不得回兜到第一题位置');
    }
  }

  // 没有任何活跃提问工具可承载时，pending 必须保持在新轨迹末尾，而不是借用旧题工具。
  const app = integrationApp();
  const oldTool = {id: 'tool-old', title: 'Tool: ask_question', status: 'done', question_resolution: firstResolution};
  const pending = {id: 'pq-second', message_id: 2, questions: secondQuestions};
  const thread = {id: 'thread-a', running: true, awaiting_input: true, pending_question: pending};
  const msg = {
    id: 2, role: 'assistant', status: 'streaming', content: '', thinking: '', tool_events: [oldTool],
    stage_metrics: {trace_stream: [
      {kind: 'tool', tool_id: 'tool-old'},
      {kind: 'commentary', id: 'commentary-tail', text: '这里必须是新问题位置'},
    ]},
  };
  Object.assign(app.state, {activeThreadId: thread.id, activeThread: thread, threads: [thread], messages: [msg], turnControls: true});
  const html = app.renderThinkingWorklog(msg, msg.stage_metrics, {thinking: '', content: ''}, {}, {}, {final: true}, 0);
  assert.equal(answeredCardCount(html), 1);
  assert.equal(pendingCount(html), 1);
  assert.ok(html.indexOf('data-inline-question-id="pq-second"') > html.indexOf('这里必须是新问题位置'), '无活跃工具时 pending 必须落在轨迹末尾');
}

async function testQuestionTraceToolDeduplicationRegression() {
  for (const withToolId of [true, false]) {
    for (const traceHasTool of [true, false]) {
      const app = integrationApp();
      const questions = [{id: 'q-one', title: '同一个问题', input_kind: 'confirm', options: []}];
      const resolution = {question_id: 'pq-one', action: 'answer', answers: {'q-one': {selected: ['true'], other_text: ''}}, questions};
      const questionTrace = {kind: 'question', id: 'trace-question', question_id: 'pq-one', status: 'answered', question_resolution: resolution, questions};
      if (withToolId) questionTrace.tool_id = 'tool-one';
      const tool = {id: 'tool-one', title: 'Tool: ask_question', status: 'done', question_id: 'pq-one', detail: JSON.stringify({questions}), question_resolution: resolution};
      const trace = [questionTrace];
      if (traceHasTool) trace.push({kind: 'tool', tool_id: 'tool-one'});
      const msg = {id: 2, role: 'assistant', status: 'streaming', content: '', thinking: '', tool_events: [tool], stage_metrics: {trace_stream: trace}};
      const parsed = {thinking: '', content: ''};
      for (const render of [
        () => app.renderThinkingWorklog(msg, msg.stage_metrics, parsed, {}, {}, {final: true}, 0),
        () => app.renderThinkingCompactFeed(msg, msg.stage_metrics, {}, {final: true}, 0),
      ]) {
        assert.equal(answeredCardCount(render()), 1, '同题 question 轨迹与 ask_question 工具只能渲染一张卡片');
      }
    }
  }

  // 去重只能命中同题，不得把独立的不同问题一起隐藏。
  const app = integrationApp();
  const firstQuestions = [{id: 'q-first', title: '独立第一题', input_kind: 'confirm', options: []}];
  const secondQuestions = [{id: 'q-second', title: '独立第二题', input_kind: 'confirm', options: []}];
  const firstResolution = {question_id: 'pq-first', action: 'answer', answers: {}, questions: firstQuestions};
  const secondResolution = {question_id: 'pq-second', action: 'answer', answers: {}, questions: secondQuestions};
  const msg = {
    id: 2, role: 'assistant', status: 'streaming', content: '', thinking: '',
    tool_events: [{id: 'tool-second', title: 'Tool: ask_question', status: 'done', question_id: 'pq-second', question_resolution: secondResolution}],
    stage_metrics: {trace_stream: [{kind: 'question', id: 'trace-first', question_id: 'pq-first', status: 'answered', question_resolution: firstResolution, questions: firstQuestions}]},
  };
  assert.equal(answeredCardCount(app.renderThinkingWorklog(msg, msg.stage_metrics, {thinking: '', content: ''}, {}, {}, {final: true}, 0)), 2, '不同问题不得被误去重');
  assert.equal(answeredCardCount(app.renderThinkingCompactFeed(msg, msg.stage_metrics, {}, {final: true}, 0)), 2, '紧凑模式也不得隐藏独立问题');
}

async function testTurnQuestionResolutionDoesNotLeakToOldTools() {
  for (const eventType of ['turn_question', 'turn_done']) {
    for (const action of ['answer', 'skip']) {
      const app = integrationApp();
      const questions = [{id: 'q-current', title: '当前问题', input_kind: 'confirm', options: []}];
      const previous = {id: 'pq-current', tool_id: 'tool-resolved-old', message_id: 2, title: '当前问题', questions};
      const oldResolution = {question_id: 'pq-old', action: 'answer', answers: {'q-old': {selected: ['true'], other_text: ''}}, questions: []};
      const endedOld = {id: 'tool-ended-old', title: 'Tool: ask_question', status: 'done'};
      const resolvedOld = {id: 'tool-resolved-old', title: 'Tool: ask_question', status: 'done', question_resolution: oldResolution};
      const current = {id: 'tool-current', title: 'Tool: ask_question', status: 'running', question_id: 'pq-current', detail: JSON.stringify({questions})};
      const oldTraceResolution = {question_id: 'pq-old', action: 'answer', answers: {}, questions: []};
      const trace = [
        {kind: 'question', id: 'trace-old', tool_id: 'tool-resolved-old', question_id: 'pq-old', status: 'answered', question_resolution: oldTraceResolution},
        {kind: 'question', id: 'trace-current', tool_id: 'tool-current', question_id: 'pq-current', status: 'running', questions},
      ];
      const thread = {id: 'thread-a', running: true, awaiting_input: true, pending_question: previous};
      const msg = {id: 2, role: 'assistant', status: 'streaming', content: '', thinking: '', tool_events: [endedOld, resolvedOld, current], stage_metrics: {trace_stream: trace}};
      Object.assign(app.state, {activeThreadId: thread.id, activeThread: {...thread}, threads: [{...thread}], messages: [msg], turnControls: true});
      app.connectThreadWs(thread.id);
      const socket = app.calls.sockets.at(-1);
      if (eventType === 'turn_question') {
        await socket.emit({type: 'turn_question', thread_id: thread.id, awaiting_input: false, pending_question: null, event: action, answers: {'q-current': {selected: ['true'], other_text: ''}}, questions});
      } else {
        await socket.emit({type: 'turn_done', thread_id: thread.id, message_id: 2, status: 'done', thread: {id: thread.id, running: false, awaiting_input: false, pending_question: null}});
      }
      assert.equal(endedOld.question_resolution, undefined, eventType + '/' + action + ' 不得给已结束旧工具补写回答');
      assert.deepEqual(plain(resolvedOld.question_resolution), oldResolution, eventType + '/' + action + ' 不得覆盖已归属他题的旧工具');
      assert.equal(current.question_resolution?.question_id, 'pq-current', eventType + '/' + action + ' 回答必须写到当前活跃工具');
      assert.equal(trace[0].status, 'answered', eventType + '/' + action + ' 不得改写旧题轨迹');
      assert.deepEqual(plain(trace[0].question_resolution), oldTraceResolution);
      assert.equal(trace[1].status, action === 'skip' && eventType === 'turn_question' ? 'skipped' : 'answered', eventType + '/' + action + ' 当前轨迹状态必须立即同步');
      assert.equal(trace[1].question_resolution?.question_id, 'pq-current', eventType + '/' + action + ' 当前轨迹必须写入回答快照');
    }
  }

  // 没有工具事件只有原生 question 轨迹时，也必须同步 answered/skipped，避免刷新前仍显示待答。
  for (const eventType of ['turn_question', 'turn_done']) {
    const app = integrationApp();
    const previous = {id: 'pq-trace-only', message_id: 2, questions: []};
    const thread = {id: 'thread-a', running: true, awaiting_input: true, pending_question: previous};
    const traceItem = {kind: 'question', id: 'trace-only', question_id: 'pq-trace-only', status: 'running'};
    const msg = {id: 2, role: 'assistant', status: 'streaming', content: '', thinking: '', tool_events: [], stage_metrics: {trace_stream: [traceItem]}};
    Object.assign(app.state, {activeThreadId: thread.id, activeThread: {...thread}, threads: [{...thread}], messages: [msg], turnControls: true});
    app.connectThreadWs(thread.id);
    const socket = app.calls.sockets.at(-1);
    if (eventType === 'turn_question') await socket.emit({type: 'turn_question', thread_id: thread.id, awaiting_input: false, pending_question: null, event: 'skip'});
    else await socket.emit({type: 'turn_done', thread_id: thread.id, message_id: 2, status: 'done', thread: {id: thread.id, running: false, awaiting_input: false, pending_question: null}});
    assert.equal(traceItem.status, eventType === 'turn_question' ? 'skipped' : 'answered');
    assert.equal(traceItem.question_resolution?.question_id, 'pq-trace-only');
  }
}

async function run() {
  const tests = [
    testApiMountAndStyle,
    testConfirmSynthesizedOptions,
    testPendingModeHints,
    testSingleSelectPayload,
    testMultipleWithOtherText,
    testAutoAdvancePositiveAndBoundaries,
    testAutoAdvanceCancellationAndRaceGuards,
    testInlineCollapseContractAndLocatorExpansion,
    testDockCollapseStateAndDraftPreservation,
    testNormalizedBackendContract,
    testCustomOnlySecretAndTextarea,
    testMultiNavigationAnsweredAndValidation,
    testImeAndKeyboard,
    testRepeatedSyncPreservesDraftAndFocus,
    testSubmitFailureAndDuplicateGuard,
    testSkipFailureAndPayload,
    testDraftClearAndThreadCleanup,
    testThreadMergeAndSidebarRendering,
    testCrossSlotQuestionEventSync,
    testLoadThreadCrossSlotQuestionMerge,
    testTurnQuestionLiveSync,
    testTurnDoneFollowupAndComposerHints,
    testQuestionResponseSubmitAndSkip,
    testAgyAnsweredQuestionDuplicationRegression,
    testAnsweredQuestionCoverageMatches,
    testStreamingMultiRoundPendingPlacementRegression,
    testQuestionTraceToolDeduplicationRegression,
    testTurnQuestionResolutionDoesNotLeakToOldTools,
  ];
  for (const test of tests) {
    await test();
    console.log('通过：' + test.name);
  }
  console.log('交互式提问选择栏全部单元测试通过');
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
