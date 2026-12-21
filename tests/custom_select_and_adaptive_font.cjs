'use strict';
// 自定义 13px 下拉框与三档字号自适应专项回归：静态 CSS 契约 + 轻量 DOM/VM 行为模拟。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const css = read('static/app.css');
const motionCode = read('static/src/88_motion_craft.js');

let passed = 0;
const ok = (name, fn) => {
  fn();
  passed++;
  console.log('  ✓ ' + name);
};

// ===== 1. 静态 CSS 契约 =====
console.log('[1] 静态 CSS 契约');
ok('app.css 花括号配平', () => {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((stripped.match(/\{/g) || []).length, (stripped.match(/\}/g) || []).length);
});
ok('桌面基线 13px 与非主对话主规则对齐', () => {
  assert.match(css, /\.clean-input\s*\{[^}]*font-size:\s*13px;/);
  assert.match(css, /\.composer-textarea\s*\{\s*font-size:\s*16px;\s*\}/);
  assert.match(css, /\.clean-input\s*\{\s*font-size:\s*13px;\s*\}/);
  assert.match(css, /\.push-settings-block\s+:is\(input,\s*select\)\s*\{[^}]*font-size:\s*13px\s*!important/);
  assert.match(css, /\.im-channels-block\s+:is\(input,\s*select,\s*textarea\)\s*\{[^}]*font-size:\s*13px\s*!important/);
  assert.match(css, /\.plugin-search\s*\{[^}]*font-size:\s*13px\s*!important/);
});
ok('非苹果触屏 13.5px 与苹果触屏 16px !important 三档收口', () => {
  assert.match(css, /@media\s*\(pointer:\s*coarse\)\s*\{[\s\S]*?:root:not\(\.is-apple-touch\)[\s\S]*?font-size:\s*13\.5px\s*!important/);
  assert.match(css, /:root\.is-apple-touch\s+:is\(input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\)[\s\S]{0,420}?textarea,\s*select:not\(\.cs-native-select\),\s*\.xterm-helper-textarea\)\s*\{\s*font-size:\s*16px\s*!important/);
  assert.match(css, /:root\.is-apple-touch\s+#sheetBody\s+:is\(input:not\(\[type="checkbox"\]\)[\s\S]{0,420}?\)\s*\{\s*font-size:\s*16px\s*!important/);
  assert.doesNotMatch(css, /@media\(pointer:coarse\)\{body input[^}]*font-size:16px!important/, '旧的粗粒度触屏 16px 规则必须移除');
});
ok('自定义下拉框全端保持 13px 且退场首帧不吞点击', () => {
  assert.match(css, /\.cs-trigger\s*\{[\s\S]*?font-size:\s*13px;/);
  assert.match(css, /\.cs-option\s*\{[\s\S]*?font-size:\s*13px;/);
  assert.match(css, /:root\.is-apple-touch\s+\.cs-trigger,\s*:root\.is-apple-touch\s+\.cs-option\s*\{\s*font-size:\s*13px\s*!important;/);
  assert.match(css, /#csPopover\.cs-popover\s*\{[^}]*position:\s*fixed;[^}]*z-index:\s*12050;/);
  assert.match(css, /#csPopover\.cs-popover\.is-closing\s*\{[^}]*pointer-events:\s*none\s*!important;/);
  assert.match(css, /#csPopover\.cs-popover\.is-open\s*\{[^}]*opacity:\s*1;[^}]*transform:\s*scale\(1\);/);
  assert.match(css, /#csPopover\.cs-popover\s*\{[^}]*transition:\s*opacity\s+150ms\s+cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\),\s*transform\s+150ms\s+cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)/);
  assert.match(css, /\.cs-native-select\s*\{[^}]*pointer-events:\s*none\s*!important;/);
});
ok('机器人面板路由分区排版与隐藏契约', () => {
  assert.match(css, /\.im-route-head-copy\s*\{[^}]*min-width:\s*0;[^}]*flex:\s*1 1 180px;/);
  assert.match(css, /\.im-route-section\s+\.im-route-summary\s*\{[^}]*display:\s*block;[^}]*margin-top:\s*2px;[^}]*text-align:\s*left;[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;[^}]*font-size:\s*12px;/);
  assert.match(css, /\.im-route-section\s+\.im-route-switch\s*\{[^}]*flex:\s*0 0 auto;/);
  assert.match(css, /\.im-route-body\s*\{[^}]*margin-top:\s*10px;/);
  assert.match(css, /\.im-route-body\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
});
ok('JS 注入样式不再保留硬编码 16px 桌面规则', () => {
  for (const file of ['static/src/85_diff_annotations.js', 'static/src/89_interactive_questions.js', 'static/src/91_wait_relay.js']) {
    const source = read(file);
    assert.match(source, /font-size:\s*13px/);
    assert.match(source, /@media \(pointer:\s*coarse\)\{:root:not\(\.is-apple-touch\)/);
    assert.match(source, /:root\.is-apple-touch/);
    assert.match(source, /font-size:\s*16px !important/);
  }
});

// ===== 2. 轻量 DOM / VM 运行 88_motion_craft.js =====
function createEnv() {
  let now = 0;
  let timerId = 0;
  const timers = new Map();
  let rafId = 0;
  const rafs = new Map();
  const microtasks = [];
  const idleCallbacks = [];
  const observers = new Set();
  const observerQueue = [];

  const fakeSetTimeout = (fn, ms) => {
    const id = ++timerId;
    timers.set(id, { fn, at: now + (Number(ms) || 0) });
    return id;
  };
  const fakeClearTimeout = (id) => { timers.delete(id); };
  const fakeRaf = (fn) => {
    const id = ++rafId;
    rafs.set(id, fn);
    return id;
  };
  const fakeCancelRaf = (id) => { rafs.delete(id); };
  const queueMicrotaskShim = (fn) => { microtasks.push(fn); };
  const advance = (ms) => {
    now += ms;
    let guard = 0;
    while (true) {
      let dueId = 0;
      let due = null;
      for (const [id, entry] of timers) {
        if (entry.at <= now && (!due || entry.at < due.at)) { due = entry; dueId = id; }
      }
      if (!due) break;
      if (++guard > 300) throw new Error('定时器回调疑似死循环');
      timers.delete(dueId);
      due.fn();
    }
  };
  const flushFrames = () => {
    let count = 0;
    while (rafs.size) {
      if (++count > 30) throw new Error('requestAnimationFrame 回调疑似死循环');
      const batch = Array.from(rafs.values());
      rafs.clear();
      for (const fn of batch) fn(now);
    }
    return count;
  };
  const drainMicrotasks = () => {
    let count = 0;
    while (microtasks.length) {
      if (++count > 200) throw new Error('微任务疑似死循环');
      const batch = microtasks.splice(0);
      for (const fn of batch) fn();
    }
    return count;
  };

  class FakeEvent {
    constructor(type, opts = {}) {
      this.type = type;
      this.bubbles = Boolean(opts.bubbles);
      this.cancelable = Boolean(opts.cancelable);
      this.key = opts.key || '';
      this.target = null;
      this.currentTarget = null;
      this.defaultPrevented = false;
      this.propagationStopped = false;
    }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() { this.propagationStopped = true; }
  }

  function splitSelectorList(selector) {
    const parts = [];
    let depth = 0;
    let quote = '';
    let start = 0;
    for (let i = 0; i < selector.length; i++) {
      const ch = selector[i];
      if (quote) {
        if (ch === quote && selector[i - 1] !== '\\') quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth--;
      else if (ch === ',' && depth === 0) {
        parts.push(selector.slice(start, i).trim());
        start = i + 1;
      }
    }
    parts.push(selector.slice(start).trim());
    return parts.filter(Boolean);
  }

  function matchCompound(el, compound) {
    if (!el || el.nodeType !== 1) return false;
    let rest = compound.trim();
    if (!rest) return false;
    const tagMatch = rest.match(/^([a-zA-Z][\w-]*|\*)/);
    if (tagMatch) {
      if (tagMatch[1] !== '*' && el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length) {
      let match;
      if ((match = rest.match(/^#([\w-]+)/))) {
        if ((el.getAttribute('id') || '') !== match[1]) return false;
        rest = rest.slice(match[0].length);
      } else if ((match = rest.match(/^\.([\w-]+)/))) {
        if (!el.classList.contains(match[1])) return false;
        rest = rest.slice(match[0].length);
      } else if ((match = rest.match(/^\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\]/))) {
        const name = match[1];
        const value = match[2] != null ? match[2] : (match[3] != null ? match[3] : match[4]);
        if (value == null) {
          if (!el.hasAttribute(name)) return false;
        } else if (String(el.getAttribute(name)) !== value) return false;
        rest = rest.slice(match[0].length);
      } else if ((match = rest.match(/^:not\(([^()]*)\)/))) {
        if (matchSelector(el, match[1])) return false;
        rest = rest.slice(match[0].length);
      } else if ((match = rest.match(/^:[\w-]+(?:\([^)]*\))?/))) {
        // 行为测试不依赖动态伪类，遇到未知伪类直接视为不匹配。
        return false;
      } else {
        return false;
      }
    }
    return true;
  }

  function matchSelector(el, selector) {
    if (!selector) return false;
    for (const part of splitSelectorList(selector)) {
      if (matchCompound(el, part)) return true;
    }
    return false;
  }

  class Element {
    constructor(tag, ownerDocument) {
      this.nodeType = 1;
      this.tagName = String(tag).toUpperCase();
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.children = [];
      this.attributes = new Map();
      this._classes = new Set();
      this._listeners = new Map();
      this.style = {};
      this.dataset = {};
      this._text = '';
      this._selected = false;
      this._selectedIndex = null;
      this._rect = { left: 100, top: 200, right: 300, bottom: 238, width: 200, height: 38 };
      this.classList = {
        add: (...names) => names.forEach((name) => { if (name) this._classes.add(name); }),
        remove: (...names) => names.forEach((name) => this._classes.delete(name)),
        contains: (name) => this._classes.has(name),
        toggle: (name, force) => {
          const on = force === undefined ? !this._classes.has(name) : Boolean(force);
          if (on) this._classes.add(name); else this._classes.delete(name);
          return on;
        },
      };
    }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    get firstChild() { return this.children[0] || null; }
    get childNodes() { return this.children; }
    get isConnected() {
      let node = this;
      while (node) {
        if (node === this.ownerDocument) return true;
        node = node.parentNode;
      }
      return false;
    }
    get id() { return this.getAttribute('id') || ''; }
    set id(value) { this.setAttribute('id', String(value)); }
    get className() { return Array.from(this._classes).join(' '); }
    set className(value) { this.setAttribute('class', String(value || '')); }
    get title() { return this.getAttribute('title') || ''; }
    set title(value) { this.setAttribute('title', String(value)); }
    get type() { return this.getAttribute('type') || (this.tagName === 'BUTTON' ? 'submit' : ''); }
    set type(value) { this.setAttribute('type', String(value)); }
    get hidden() { return this.hasAttribute('hidden'); }
    set hidden(value) { if (value) this.setAttribute('hidden', ''); else this.removeAttribute('hidden'); }
    get disabled() { return this.hasAttribute('disabled'); }
    set disabled(value) { if (value) this.setAttribute('disabled', ''); else this.removeAttribute('disabled'); }
    get multiple() { return this.hasAttribute('multiple'); }
    set multiple(value) { if (value) this.setAttribute('multiple', ''); else this.removeAttribute('multiple'); }
    get selected() { return this._selected || this.hasAttribute('selected'); }
    set selected(value) { this._selected = Boolean(value); }
    get textContent() {
      if (this.children.length) return this.children.map((child) => child.textContent).join('');
      return this._text;
    }
    set textContent(value) {
      const hadChildren = this.children.length > 0;
      const removed = this.children.splice(0);
      for (const child of removed) child.parentNode = null;
      this._text = String(value == null ? '' : value);
      if (hadChildren) queueMutation({ type: 'childList', target: this, addedNodes: [], removedNodes: removed });
    }
    get options() {
      if (this.tagName !== 'SELECT') return undefined;
      return this.children.filter((child) => child.tagName === 'OPTION');
    }
    get selectedIndex() {
      if (this.tagName !== 'SELECT') return undefined;
      const opts = this.options;
      if (!opts.length) return -1;
      if (this._selectedIndex != null) return Math.max(0, Math.min(opts.length - 1, this._selectedIndex));
      const found = opts.findIndex((opt) => opt.selected);
      if (found >= 0) return found;
      this._selectedIndex = 0;
      return 0;
    }
    set selectedIndex(value) {
      if (this.tagName !== 'SELECT') return;
      const opts = this.options;
      const index = Number(value);
      this._selectedIndex = opts.length ? Math.max(0, Math.min(opts.length - 1, index)) : -1;
      opts.forEach((opt, i) => { opt._selected = i === this._selectedIndex; });
    }
    get value() {
      if (this.tagName === 'SELECT') {
        const opt = this.options[this.selectedIndex];
        return opt ? opt.value : '';
      }
      if (this.tagName === 'OPTION') {
        return this.hasAttribute('value') ? this.getAttribute('value') : this.textContent;
      }
      return this._value == null ? '' : this._value;
    }
    set value(value) {
      if (this.tagName === 'SELECT') {
        const index = this.options.findIndex((opt) => opt.value === String(value));
        if (index >= 0) this.selectedIndex = index;
        return;
      }
      this._value = String(value);
    }
    get innerHTML() { return this._innerHTML || ''; }
    set innerHTML(value) {
      if (this.tagName !== 'SELECT') { this._innerHTML = String(value); return; }
      const removed = this.children.splice(0);
      for (const child of removed) child.parentNode = null;
      const added = [];
      const pattern = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
      let match;
      while ((match = pattern.exec(String(value)))) {
        const opt = this.ownerDocument.createElement('option');
        const attrs = match[1] || '';
        const valueMatch = attrs.match(/\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        if (valueMatch) opt.setAttribute('value', valueMatch[1] ?? valueMatch[2] ?? valueMatch[3] ?? '');
        if (/\bselected\b/i.test(attrs)) opt._selected = true;
        if (/\bdisabled\b/i.test(attrs)) opt.setAttribute('disabled', '');
        opt._text = match[2].trim();
        opt.parentNode = this;
        this.children.push(opt);
        added.push(opt);
      }
      this._selectedIndex = null;
      queueMutation({ type: 'childList', target: this, addedNodes: added, removedNodes: removed });
    }
    get offsetWidth() { return this._rect ? this._rect.width : 0; }
    getBoundingClientRect() {
      if (this._rect) return Object.assign({}, this._rect);
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
    getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()]; }
    getAttribute(name) {
      const key = String(name).toLowerCase();
      return this.attributes.has(key) ? this.attributes.get(key) : null;
    }
    setAttribute(name, value) {
      const key = String(name).toLowerCase();
      const stringValue = String(value);
      if (key === 'class') {
        this._classes = new Set(stringValue.split(/\s+/).filter(Boolean));
      }
      this.attributes.set(key, stringValue);
      queueMutation({ type: 'attributes', target: this, attributeName: key });
    }
    removeAttribute(name) {
      const key = String(name).toLowerCase();
      if (key === 'class') this._classes.clear();
      this.attributes.delete(key);
      queueMutation({ type: 'attributes', target: this, attributeName: key });
    }
    hasAttribute(name) { return this.attributes.has(String(name).toLowerCase()); }
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      queueMutation({ type: 'childList', target: this, addedNodes: [child], removedNodes: [] });
      return child;
    }
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index < 0) return child;
      this.children.splice(index, 1);
      child.parentNode = null;
      queueMutation({ type: 'childList', target: this, addedNodes: [], removedNodes: [child] });
      return child;
    }
    insertBefore(child, reference) {
      if (!reference) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const index = this.children.indexOf(reference);
      child.parentNode = this;
      if (index < 0) this.children.push(child);
      else this.children.splice(index, 0, child);
      queueMutation({ type: 'childList', target: this, addedNodes: [child], removedNodes: [] });
      return child;
    }
    before(node) {
      if (this.parentNode) this.parentNode.insertBefore(node, this);
    }
    replaceWith(node) {
      if (!this.parentNode) return;
      const parent = this.parentNode;
      const index = parent.children.indexOf(this);
      if (index >= 0) {
        parent.children[index] = node;
        node.parentNode = parent;
        this.parentNode = null;
        queueMutation({ type: 'childList', target: parent, addedNodes: [node], removedNodes: [this] });
      }
    }
    contains(node) {
      let current = node;
      while (current) {
        if (current === this) return true;
        current = current.parentNode;
      }
      return false;
    }
    matches(selector) { return matchSelector(this, selector); }
    closest(selector) {
      let node = this;
      while (node && node.nodeType === 1) {
        if (matchSelector(node, selector)) return node;
        node = node.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) {
      const result = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (matchSelector(child, selector)) result.push(child);
          walk(child);
        }
      };
      walk(this);
      return result;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    addEventListener(type, fn, opts) {
      if (typeof fn !== 'function') return;
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      const list = this._listeners.get(type) || [];
      list.push({ fn, capture });
      this._listeners.set(type, list);
    }
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      const list = this._listeners.get(type) || [];
      this._listeners.set(type, list.filter((item) => item.fn !== fn || item.capture !== capture));
    }
    dispatchEvent(event) {
      event.target = this;
      const path = [];
      let node = this;
      while (node) {
        path.unshift(node);
        node = node.parentNode;
      }
      const doc = this.ownerDocument;
      if (doc && path[0] !== doc) path.unshift(doc);
      for (const current of path) {
        if (event.propagationStopped) break;
        event.currentTarget = current;
        const list = current._listeners ? current._listeners.get(event.type) || [] : [];
        for (const item of list) {
          if (item.capture) item.fn.call(current, event);
        }
      }
      if (!event.propagationStopped) {
        for (let i = path.length - 1; i >= 0; i--) {
          const current = path[i];
          event.currentTarget = current;
          const list = current._listeners ? current._listeners.get(event.type) || [] : [];
          for (const item of list) {
            if (!item.capture) item.fn.call(current, event);
          }
          if (!event.bubbles && i !== path.length - 1) break;
        }
      }
      return !event.defaultPrevented;
    }
    focus() { this.ownerDocument.activeElement = this; }
    scrollIntoView() {}
  }

  function regMatches(reg, record) {
    const opts = reg.opts || {};
    if (record.type === 'childList') {
      if (!opts.childList) return false;
      if (record.target === reg.target) return true;
      return Boolean(opts.subtree && reg.target.contains(record.target));
    }
    if (record.type === 'attributes') {
      if (!opts.attributes) return false;
      if (opts.attributeFilter && !opts.attributeFilter.includes(record.attributeName)) return false;
      if (record.target === reg.target) return true;
      return Boolean(opts.subtree && reg.target.contains(record.target));
    }
    return false;
  }

  function queueMutation(record) {
    for (const observer of observers) {
      let hit = false;
      for (const reg of observer._regs) {
        if (regMatches(reg, record)) { hit = true; break; }
      }
      if (!hit) continue;
      observer._pending.push(record);
      if (!observer._queued) {
        observer._queued = true;
        observerQueue.push(observer);
      }
    }
  }

  class FakeMutationObserver {
    constructor(callback) {
      this._cb = callback;
      this._regs = [];
      this._pending = [];
      this._queued = false;
      observers.add(this);
    }
    observe(target, opts = {}) { this._regs.push({ target, opts }); }
    disconnect() { this._regs = []; observers.delete(this); }
  }

  const document = {
    nodeType: 9,
    readyState: 'complete',
    hidden: false,
    activeElement: null,
    _listeners: new Map(),
    createElement(tag) { return new Element(tag, document); },
    createTextNode(text) { return { nodeType: 3, textContent: String(text), parentNode: null }; },
    getElementById(id) {
      const found = document.documentElement ? document.documentElement.querySelector('#' + id) : null;
      return found;
    },
    querySelectorAll(selector) {
      if (!document.documentElement) return [];
      const result = [];
      if (matchSelector(document.documentElement, selector)) result.push(document.documentElement);
      return result.concat(document.documentElement.querySelectorAll(selector));
    },
    querySelector(selector) { return document.querySelectorAll(selector)[0] || null; },
    addEventListener(type, fn, opts) {
      if (typeof fn !== 'function') return;
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      const list = document._listeners.get(type) || [];
      list.push({ fn, capture });
      document._listeners.set(type, list);
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      const list = document._listeners.get(type) || [];
      document._listeners.set(type, list.filter((item) => item.fn !== fn || item.capture !== capture));
    },
    dispatchEvent(event) {
      event.target = document;
      event.currentTarget = document;
      const list = document._listeners.get(event.type) || [];
      for (const item of list) {
        if (item.capture) item.fn.call(document, event);
      }
      if (!event.propagationStopped) {
        for (const item of list) {
          if (!item.capture) item.fn.call(document, event);
        }
      }
      return !event.defaultPrevented;
    },
  };

  document.documentElement = new Element('html', document);
  document.documentElement.parentNode = document;
  document.head = new Element('head', document);
  document.body = new Element('body', document);
  document.documentElement.appendChild(document.head);
  document.documentElement.appendChild(document.body);

  const windowListeners = new Map();
  const windowObj = {
    document,
    innerWidth: 1024,
    innerHeight: 768,
    PointerEvent: undefined,
    ResizeObserver: undefined,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    requestAnimationFrame: fakeRaf,
    cancelAnimationFrame: fakeCancelRaf,
    requestIdleCallback: (fn) => { idleCallbacks.push(fn); return idleCallbacks.length; },
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    getComputedStyle: () => ({ position: 'static', display: 'block', visibility: 'visible', overflowY: 'visible', overflowX: 'visible' }),
    getSelection: () => ({ rangeCount: 0 }),
    addEventListener(type, fn, opts) {
      if (typeof fn !== 'function') return;
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      const list = windowListeners.get(type) || [];
      list.push({ fn, capture });
      windowListeners.set(type, list);
    },
    removeEventListener() {},
  };
  windowObj.MutationObserver = FakeMutationObserver;

  const sandbox = {
    window: windowObj,
    document,
    Element,
    Event: FakeEvent,
    MutationObserver: FakeMutationObserver,
    performance: { now: () => now },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    requestAnimationFrame: fakeRaf,
    cancelAnimationFrame: fakeCancelRaf,
    queueMicrotask: queueMicrotaskShim,
    console,
    navigator: {},
  };
  sandbox.globalThis = sandbox;

  const flushMutations = (maxRounds = 100) => {
    let rounds = 0;
    while (observerQueue.length) {
      if (++rounds > maxRounds) throw new Error('MutationObserver 回调疑似死循环');
      const batch = observerQueue.splice(0);
      for (const observer of batch) {
        observer._queued = false;
        const records = observer._pending.splice(0);
        if (records.length) observer._cb(records, observer);
      }
    }
    return rounds;
  };

  return { sandbox, document, window: windowObj, Event: FakeEvent, advance, flushFrames, flushMutations, drainMicrotasks };
}

console.log('[2] 自定义下拉框 VM 行为');
const env = createEnv();
const doc = env.document;

// 预先放入 label 包裹的普通 select、多选 select 与隐藏 select
const label = doc.createElement('label');
const select = doc.createElement('select');
select.id = 'csTestSelect';
select.innerHTML = '<option value="a">甲选项</option><option value="b" selected>乙选项</option><option value="c" disabled>丙选项</option>';
label.appendChild(select);
doc.body.appendChild(label);

const multiSelect = doc.createElement('select');
multiSelect.setAttribute('multiple', '');
multiSelect.innerHTML = '<option value="m1">多选一</option>';
doc.body.appendChild(multiSelect);

const hiddenSelect = doc.createElement('select');
hiddenSelect.hidden = true;
hiddenSelect.innerHTML = '<option value="h">隐藏项</option>';
doc.body.appendChild(hiddenSelect);

vm.runInNewContext(motionCode + '\ninitMotionCraft();', env.sandbox);

ok('启动后暴露 syncCustomSelects 且单例浮层挂到 body', () => {
  assert.equal(typeof env.window.TailMotion.syncCustomSelects, 'function');
  const popover = doc.getElementById('csPopover');
  assert.ok(popover, '缺少 #csPopover');
  assert.equal(popover.parentNode, doc.body);
  assert.equal(popover.hidden, true);
  assert.equal(popover.getAttribute('role'), 'listbox');
  assert.equal(doc.querySelectorAll('#csPopover').length, 1);
});

const trigger = label.children[0];
ok('select.before(trigger) 顺序与原生 select 原地兼容属性', () => {
  assert.equal(label.children[0], trigger);
  assert.equal(label.children[1], select);
  assert.equal(trigger.tagName, 'BUTTON');
  assert.equal(trigger.className, 'cs-trigger');
  assert.equal(trigger.getAttribute('type'), 'button');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'listbox');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger.querySelector('.cs-trigger-label').textContent, '乙选项');
  assert.equal(trigger.title, '乙选项');
  assert.equal(select.classList.contains('cs-native-select'), true);
  assert.equal(select.getAttribute('tabindex'), '-1');
  assert.equal(select.getAttribute('aria-hidden'), 'true');
  assert.equal(select.getAttribute('data-cs-ready'), '1');
  // 多选 select 被跳过，隐藏 select 同步隐藏 trigger
  assert.equal(doc.querySelectorAll('.cs-trigger').length, 2);
  assert.equal(multiSelect.getAttribute('data-cs-ready'), null);
  const hiddenIndex = hiddenSelect.parentNode.children.indexOf(hiddenSelect);
  const hiddenTrigger = hiddenSelect.parentNode.children[hiddenIndex - 1];
  assert.equal(hiddenTrigger.className, 'cs-trigger');
  assert.equal(hiddenTrigger.hidden, true);
});

const events = [];
select.addEventListener('input', (event) => events.push(['input', event.bubbles, select.value]));
select.addEventListener('change', (event) => events.push(['change', event.bubbles, select.value]));

ok('点击 trigger 打开单例浮层并渲染选项与定位', () => {
  trigger._rect = { left: 100, top: 200, right: 300, bottom: 238, width: 200, height: 38 };
  trigger.dispatchEvent(new env.Event('click', { bubbles: true }));
  const popover = doc.getElementById('csPopover');
  assert.equal(popover.hidden, false);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  const options = popover.querySelectorAll('.cs-option');
  assert.equal(options.length, 3);
  assert.equal(options[0].querySelector('.cs-opt-text').textContent, '甲选项');
  assert.equal(options[1].classList.contains('is-selected'), true);
  assert.equal(options[1].getAttribute('aria-selected'), 'true');
  assert.equal(options[2].disabled, true);
  assert.equal(options[0].querySelector('.cs-opt-check').textContent, '✓');
  assert.equal(popover.style.width, '200px');
  assert.equal(popover.style.left, '100px');
  assert.equal(popover.style.top, '243px');
  assert.equal(popover.style.transformOrigin, 'top center');
  assert.equal(popover.style.maxHeight, '268px');
  env.flushFrames();
  assert.equal(popover.classList.contains('is-open'), true);
});

ok('点选选项同步 select.value、触发 input+change、关闭并归还焦点', () => {
  const popover = doc.getElementById('csPopover');
  const first = popover.querySelectorAll('.cs-option')[0];
  first.dispatchEvent(new env.Event('click', { bubbles: true }));
  assert.equal(select.selectedIndex, 0);
  assert.equal(select.value, 'a');
  assert.equal(trigger.querySelector('.cs-trigger-label').textContent, '甲选项');
  assert.deepEqual(events, [['input', true, 'a'], ['change', true, 'a']]);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(popover.classList.contains('is-closing'), true);
  assert.equal(popover.hidden, false, '退场首帧仍保留节点但由 is-closing 禁用点击');
  assert.equal(doc.activeElement, trigger);
  env.advance(150);
  assert.equal(popover.hidden, true);
  assert.equal(popover.classList.contains('is-closing'), false);
});

ok('视口不足时向上展开且 Escape 收起并归还焦点', () => {
  trigger._rect = { left: 900, top: 700, right: 1100, bottom: 738, width: 200, height: 38 };
  trigger.dispatchEvent(new env.Event('click', { bubbles: true }));
  const popover = doc.getElementById('csPopover');
  assert.equal(popover.style.transformOrigin, 'bottom center');
  assert.equal(popover.style.top, 'auto');
  assert.equal(popover.style.bottom, '73px');
  assert.equal(popover.style.left, '816px');
  const esc = new env.Event('keydown', { bubbles: true, key: 'Escape' });
  doc.dispatchEvent(esc);
  assert.equal(esc.defaultPrevented, true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(popover.classList.contains('is-closing'), true);
  assert.equal(doc.activeElement, trigger);
  env.advance(150);
  assert.equal(popover.hidden, true);
});

ok('键盘 ArrowDown 移动高亮、Enter 确认选中', () => {
  trigger._rect = { left: 100, top: 200, right: 300, bottom: 238, width: 200, height: 38 };
  trigger.dispatchEvent(new env.Event('click', { bubbles: true }));
  const popover = doc.getElementById('csPopover');
  const options = popover.querySelectorAll('.cs-option');
  assert.equal(options[0].classList.contains('is-active'), true);
  doc.dispatchEvent(new env.Event('keydown', { bubbles: true, key: 'ArrowDown' }));
  assert.equal(options[1].classList.contains('is-active'), true);
  doc.dispatchEvent(new env.Event('keydown', { bubbles: true, key: 'Enter' }));
  assert.equal(select.value, 'b');
  assert.equal(trigger.querySelector('.cs-trigger-label').textContent, '乙选项');
  assert.deepEqual(events.slice(-2), [['input', true, 'b'], ['change', true, 'b']]);
  assert.equal(popover.classList.contains('is-closing'), true);
  env.advance(150);
});

ok('外部点击与滚动立即收起浮层', () => {
  trigger.dispatchEvent(new env.Event('click', { bubbles: true }));
  const popover = doc.getElementById('csPopover');
  assert.equal(popover.hidden, false);
  doc.body.dispatchEvent(new env.Event('click', { bubbles: true }));
  assert.equal(popover.classList.contains('is-closing'), true);
  env.advance(150);
  trigger.dispatchEvent(new env.Event('click', { bubbles: true }));
  doc.dispatchEvent(new env.Event('scroll', { bubbles: true }));
  assert.equal(popover.classList.contains('is-closing'), true);
  env.advance(150);
});

ok('动态修改 innerHTML / disabled / hidden 判重同步且零死循环', () => {
  const roundsBefore = env.flushMutations();
  env.drainMicrotasks();
  assert.ok(roundsBefore <= 10, '启动后不应产生过量变更循环');
  select.innerHTML = '<option value="x">动态甲</option><option value="y" selected>动态乙</option>';
  const r1 = env.flushMutations();
  const m1 = env.drainMicrotasks();
  assert.equal(trigger.querySelector('.cs-trigger-label').textContent, '动态乙');
  assert.ok(r1 <= 10 && m1 <= 10, 'innerHTML 变更回调应快速收敛');
  assert.equal(env.flushMutations(), 0, '判重后不应产生多余变更');
  select.disabled = true;
  const r2 = env.flushMutations();
  env.drainMicrotasks();
  assert.equal(trigger.disabled, true);
  assert.ok(r2 <= 10, 'disabled 同步应快速收敛');
  select.disabled = false;
  env.flushMutations();
  env.drainMicrotasks();
  assert.equal(trigger.disabled, false);
  select.hidden = true;
  env.flushMutations();
  env.drainMicrotasks();
  assert.equal(trigger.hidden, true);
  select.hidden = false;
  env.flushMutations();
  env.drainMicrotasks();
  assert.equal(trigger.hidden, false);
  select.value = 'x';
  select.dispatchEvent(new env.Event('change', { bubbles: true }));
  assert.equal(trigger.querySelector('.cs-trigger-label').textContent, '动态甲');
});

ok('新增 select 自动增强且 syncCustomSelects 可按需扫描', () => {
  const late = doc.createElement('select');
  late.innerHTML = '<option value="1">后加项</option>';
  doc.body.appendChild(late);
  const r = env.flushMutations();
  env.drainMicrotasks();
  assert.ok(r <= 10);
  assert.equal(late.getAttribute('data-cs-ready'), '1');
  const lateIndex = late.parentNode.children.indexOf(late);
  assert.equal(late.parentNode.children[lateIndex - 1].className, 'cs-trigger');
  assert.equal(late.parentNode.children[lateIndex], late);

  const manual = doc.createElement('select');
  manual.innerHTML = '<option value="2">手动扫描</option>';
  doc.body.appendChild(manual);
  env.window.TailMotion.syncCustomSelects();
  assert.equal(manual.getAttribute('data-cs-ready'), '1');
  const manualIndex = manual.parentNode.children.indexOf(manual);
  assert.equal(manual.parentNode.children[manualIndex - 1].className, 'cs-trigger');
});

console.log(`\n全部通过：${passed} 项专项断言`);
