'use strict';
// 点击反馈重构专项测试（Node，无浏览器依赖）：
// 1. VM 加载 88_motion_craft.js，验证分级类名、尺寸安全阀、表单豁免、触屏意图延迟/位移与滚动取消、快速轻点补闪与清理；
// 2. 静态校验 app.css 大卡片/宽行零缩放与精确指针门控、monitor.css 及 91/89/85 插件 hover 媒体查询隔离。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const motionSrc = read('static/src/88_motion_craft.js');
const appCss = read('static/app.css');
const monitorCss = read('static/monitor.css');

// ---------- 轻量 CSS 工具 ----------
function insideMedia(css, index, mediaNeedle) {
  const last = css.lastIndexOf(mediaNeedle, index);
  if (last < 0) return false;
  let depth = 0;
  for (let i = last; i < index; i++) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') depth -= 1;
  }
  return depth > 0;
}

function assertAllHoverIsolated(css, label) {
  const pattern = /:hover\b/g;
  let match;
  while ((match = pattern.exec(css))) {
    assert.ok(
      insideMedia(css, match.index, '@media (hover: hover) and (pointer: fine)'),
      `${label} 存在未包裹精确指针媒体查询的 :hover（偏移 ${match.index}）`
    );
  }
}

// 解析普通规则及其外层 @media 链，供全量扫描 :active 门控。
function parseCssRules(css) {
  const rules = [];
  const stack = [];
  let prelude = '';
  let quote = '';
  let comment = false;
  const collecting = () => stack.length === 0 || stack[stack.length - 1].prelude.startsWith('@');
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    const next = css[i + 1];
    if (comment) {
      if (ch === '*' && next === '/') { comment = false; i += 1; }
      continue;
    }
    if (quote) {
      if (collecting()) prelude += ch;
      if (ch === '\\') { if (collecting()) prelude += next || ''; i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '/' && next === '*') { comment = true; i += 1; continue; }
    if (ch === '"' || ch === "'") { quote = ch; if (collecting()) prelude += ch; continue; }
    if (ch === '{') {
      stack.push({ prelude: prelude.trim(), bodyStart: i + 1 });
      prelude = '';
      continue;
    }
    if (ch === '}') {
      const top = stack.pop();
      if (top && top.prelude && !top.prelude.startsWith('@')) {
        rules.push({
          selector: top.prelude.replace(/\s+/g, ' ').trim(),
          body: css.slice(top.bodyStart, i),
          media: stack.map(frame => frame.prelude).filter(p => p.startsWith('@media')),
        });
      }
      prelude = '';
      continue;
    }
    if (collecting()) {
      if (ch === ';') prelude = '';
      else prelude += ch;
    }
  }
  return rules;
}

const SURFACE_CLASS_TOKENS = [
  '.thread-row', '.side-thread', '.thread-item', '.session-item', '.folder-head', '.folder-row',
  '.subagent-card', '.inbox-item', '.inbox-card', '.cowork-entry-card', '.bcard', '.top-more-item',
  '.pty-side-dock', '.mcs-card', '.mcs-action-row',
];
function isSurfaceActiveSelector(selector) {
  if (SURFACE_CLASS_TOKENS.some(token => selector.includes(token))) return true;
  if (selector.includes('[role="button"]') || selector.includes('[data-run]')) return true;
  return /(^|[,\s:(])summary(?=[:\s,.)\]]|$)/.test(selector);
}
function isFinePointerMedia(mediaList) {
  return mediaList.some(media => media.includes('(hover: hover) and (pointer: fine)'));
}

// ---------- 可控时钟 ----------
function createClock() {
  let now = 100000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      timers.set(id, { fn, due: now + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      now += ms;
      for (;;) {
        const entry = [...timers.entries()]
          .filter(([, timer]) => timer.due <= now)
          .sort((a, b) => a[1].due - b[1].due)[0];
        if (!entry) break;
        timers.delete(entry[0]);
        entry[1].fn();
      }
    },
    pending: () => timers.size,
  };
}

// ---------- 轻量 DOM 垫片 ----------
function splitSelectorList(selector) {
  const out = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[' || ch === '(') depth += 1;
    else if (ch === ']' || ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      out.push(selector.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(selector.slice(start).trim());
  return out.filter(Boolean);
}

function matchSimple(el, part) {
  let rest = part.trim();
  if (!rest || rest === '*') return true;
  // 忽略简单伪类（当前点击选择器与表单豁免选择器不含需要求值的伪类）。
  if (rest.includes(':not(') || rest.includes(':is(')) return false;
  const tagMatch = rest.match(/^([a-zA-Z][\w-]*)/);
  if (tagMatch) {
    if (el._tag !== tagMatch[1].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const tokenPattern = /(#[\w-]+)|(\.[\w-]+)|(\[[^\]]+\])/g;
  let consumed = 0;
  let match;
  while ((match = tokenPattern.exec(rest))) {
    consumed += match[0].length;
    if (match[1]) {
      if (el.id !== match[1].slice(1)) return false;
    } else if (match[2]) {
      if (!el.classList.contains(match[2].slice(1))) return false;
    } else if (match[3]) {
      const inner = match[3].slice(1, -1);
      const eq = inner.indexOf('=');
      if (eq < 0) {
        if (inner === 'hidden') {
          if (!el.hidden && !el.attrs.has('hidden')) return false;
        } else if (!el.attrs.has(inner)) {
          return false;
        }
      } else {
        const name = inner.slice(0, eq).trim();
        let value = inner.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1);
        }
        if (String(el.getAttribute(name) ?? '') !== value) return false;
      }
    }
  }
  return consumed === rest.length;
}

function matchSelector(el, selector) {
  for (const group of splitSelectorList(selector)) {
    const parts = group.split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    if (!matchSimple(el, parts[parts.length - 1])) continue;
    let node = el.parentElement;
    let index = parts.length - 2;
    while (index >= 0 && node) {
      if (matchSimple(node, parts[index])) index -= 1;
      node = node.parentElement;
    }
    if (index < 0) return true;
  }
  return false;
}

class FakeElement {
  constructor(tag = 'div') {
    this.nodeType = 1;
    this._tag = String(tag).toLowerCase();
    this.tagName = this._tag.toUpperCase();
    this._classes = new Set();
    this.id = '';
    this.attrs = new Map();
    this.children = [];
    this.parentElement = null;
    this.parentNode = null;
    this.style = {};
    this.rect = { width: 100, height: 40, top: 0, bottom: 40, left: 0, right: 100 };
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
    this.innerHTML = '';
    this.scrollHeight = 0;
    this.clientHeight = 0;
    this.scrollWidth = 0;
    this.clientWidth = 0;
    this.offsetLeft = 0;
    this.offsetTop = 0;
    this.offsetWidth = 100;
    this.offsetHeight = 40;
    this.offsetParent = null;
    this.listeners = new Map();
    this.classList = {
      add: (...names) => {
        for (const name of names) if (name) this._classes.add(name);
        this._syncClassName();
      },
      remove: (...names) => {
        for (const name of names) this._classes.delete(name);
        this._syncClassName();
      },
      contains: name => this._classes.has(name),
      toggle: (name, force) => {
        const next = force === undefined ? !this._classes.has(name) : Boolean(force);
        if (next) this._classes.add(name);
        else this._classes.delete(name);
        this._syncClassName();
        return next;
      },
    };
  }
  _syncClassName() { this._className = Array.from(this._classes).join(' '); }
  get className() { return this._className || ''; }
  set className(value) {
    this._classes = new Set(String(value || '').split(/\s+/).filter(Boolean));
    this._syncClassName();
  }
  setAttribute(name, value) {
    const key = String(name);
    const text = String(value);
    if (key === 'id') this.id = text;
    else if (key === 'class') this.className = text;
    else if (key === 'hidden') this.hidden = true;
    else if (key === 'disabled') this.disabled = true;
    this.attrs.set(key, text);
  }
  getAttribute(name) {
    const key = String(name);
    if (key === 'id') return this.id || null;
    if (key === 'class') return this.className || null;
    return this.attrs.has(key) ? this.attrs.get(key) : null;
  }
  hasAttribute(name) { return this.attrs.has(String(name)) || (name === 'id' && Boolean(this.id)); }
  removeAttribute(name) {
    const key = String(name);
    if (key === 'id') this.id = '';
    if (key === 'hidden') this.hidden = false;
    if (key === 'disabled') this.disabled = false;
    this.attrs.delete(key);
  }
  appendChild(child) {
    if (child.parentElement) {
      const idx = child.parentElement.children.indexOf(child);
      if (idx >= 0) child.parentElement.children.splice(idx, 1);
    }
    child.parentElement = this;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  replaceChildren(...nodes) {
    this.children = [];
    for (const node of nodes) this.appendChild(node);
  }
  matches(selector) { return matchSelector(this, selector); }
  closest(selector) {
    let node = this;
    while (node) {
      if (node.matches && node.matches(selector)) return node;
      node = node.parentElement;
    }
    return null;
  }
  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentElement;
    }
    return false;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = node => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  getBoundingClientRect() { return { ...this.rect }; }
  getClientRects() { return this.rect.width > 0 && this.rect.height > 0 ? [this.getBoundingClientRect()] : []; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type) || [];
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  focus() {}
  blur() {}
}

function createEnv() {
  const clock = createClock();
  const docListeners = new Map();
  const winListeners = new Map();
  const byId = new Map();
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const html = new FakeElement('html');
  html.appendChild(head);
  html.appendChild(body);
  const registerTree = node => {
    if (node.id) byId.set(node.id, node);
    for (const child of node.children || []) registerTree(child);
  };
  const origHeadAppend = head.appendChild.bind(head);
  head.appendChild = child => {
    const result = origHeadAppend(child);
    registerTree(child);
    return result;
  };
  const origBodyAppend = body.appendChild.bind(body);
  body.appendChild = child => {
    const result = origBodyAppend(child);
    registerTree(child);
    return result;
  };
  const document = {
    readyState: 'complete',
    hidden: false,
    documentElement: html,
    head,
    body,
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push({ fn, capture });
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type) || [];
      const idx = list.findIndex(entry => entry.fn === fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    createElement(tag) { return new FakeElement(tag); },
    getElementById(id) { return byId.get(id) || null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getSelection() { return null; },
  };
  const window = {
    innerWidth: 1280,
    innerHeight: 800,
    document,
    PointerEvent: function PointerEvent() {},
    matchMedia() { return { matches: false, media: '', addEventListener() {}, removeEventListener() {} }; },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    getComputedStyle(el) {
      return {
        position: el.style.position || '',
        overflowY: el.style.overflowY || '',
        overflowX: el.style.overflowX || '',
        display: 'block',
        visibility: 'visible',
        borderRadius: '0px',
      };
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type) || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
  window.window = window;
  window.Element = FakeElement;
  const context = {
    window,
    document,
    Element: FakeElement,
    console,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    performance: { now: () => clock.now() },
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(motionSrc + '\n;globalThis.__initMotionCraft = initMotionCraft;', context, { filename: '88_motion_craft.js' });
  context.__initMotionCraft();
  const dispatchDoc = (type, event = {}) => {
    const ev = {
      type,
      target: null,
      button: 0,
      isPrimary: true,
      pointerId: 1,
      pointerType: 'mouse',
      clientX: 0,
      clientY: 0,
      ...event,
    };
    for (const entry of docListeners.get(type) || []) entry.fn(ev);
    return ev;
  };
  const dispatchWin = (type, event = {}) => {
    const ev = { type, ...event };
    for (const fn of winListeners.get(type) || []) fn(ev);
    return ev;
  };
  const make = (tag, opts = {}) => {
    const el = new FakeElement(tag);
    if (opts.className) el.className = opts.className;
    if (opts.id) el.id = opts.id;
    if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) el.setAttribute(k, v);
    if (opts.rect) el.rect = { ...el.rect, ...opts.rect };
    if (opts.style) Object.assign(el.style, opts.style);
    if (opts.scrollHeight != null) el.scrollHeight = opts.scrollHeight;
    if (opts.clientHeight != null) el.clientHeight = opts.clientHeight;
    if (opts.parent) opts.parent.appendChild(el);
    registerTree(el);
    return el;
  };
  return { clock, document, window, context, dispatchDoc, dispatchWin, make };
}

function tapClasses(el) {
  return ['mc-tap-control', 'mc-tap-compact', 'mc-tap-surface', 'mc-tap-active'].filter(name => el.classList.contains(name));
}

// ================= 1. 样式表契约 =================
{
  const env = createEnv();
  const style = env.document.getElementById('mcTapFeedbackStyle');
  assert.ok(style, '88_motion_craft.js 应注入 #mcTapFeedbackStyle');
  const css = style.textContent;
  assert.match(css, /\.mc-tap-control\{[^}]*transform:scale\(\.97\)!important/, '小控件须 scale(.97)');
  assert.match(css, /\.mc-tap-control\{[^}]*transition:transform 80ms ease-out,background-color 80ms ease-out!important/, '小控件过渡应为 80ms');
  assert.match(css, /\.mc-tap-control\.mc-tap-compact\{[^}]*transform:scale\(\.96\)!important/, '紧凑小按钮须 scale(.96)');
  assert.match(css, /\.mc-tap-surface\{[^}]*transform:none!important[^}]*filter:none!important/, '表面须零缩放零滤镜');
  assert.match(css, /\.mc-tap-surface\{[^}]*background-color:color-mix\(in srgb,var\(--accent\) 7%/, '表面须温和底色高亮');
  assert.doesNotMatch(css, /\.mc-tap-control\{[^}]*filter\s*:/, '小控件不得再使用 filter');
  assert.doesNotMatch(css, /\.mc-tap-control\{[^}]*border-color/, '小控件不得再使用粗暴亮蓝框');
  assert.doesNotMatch(css, /brightness\(/, '点击反馈样式不得残留 brightness 压暗');
  assert.doesNotMatch(css, /\.mc-tap-active/, '旧 .mc-tap-active 规则须清理');
  assert.match(css, /prefers-reduced-motion:reduce\)\{[^}]*\.mc-tap-control[^}]*transform:none!important/, '减弱动效下须零缩放');
  assert.match(css, /\.usage-refresh-btn\.is-busy::before/, '既有 busy 转圈样式不得破坏');
  assert.match(css, /\.is-feedback-ok/, '既有完成态样式不得破坏');
  assert.match(css, /\.mc-feedback-spin/, '既有旋转动画不得破坏');
}

// ================= 2. 桌面分级与释放时序 =================
{
  const env = createEnv();
  const list = env.make('div', { style: { overflowY: 'auto' }, scrollHeight: 1200, clientHeight: 400, parent: env.document.body });
  const btn = env.make('button', { parent: list, rect: { width: 100, height: 40 } });
  env.dispatchDoc('pointerdown', { target: btn, pointerType: 'mouse', pointerId: 1 });
  assert.deepEqual(tapClasses(btn), ['mc-tap-control'], '桌面鼠标点击小按钮须立即加 .mc-tap-control');
  env.clock.advance(20);
  env.dispatchDoc('pointerup', { target: btn, pointerType: 'mouse', pointerId: 1 });
  assert.deepEqual(tapClasses(btn), ['mc-tap-control'], '松手后应短暂保留反馈');
  env.clock.advance(44);
  assert.deepEqual(tapClasses(btn), ['mc-tap-control'], '45ms 前不应提前移除');
  env.clock.advance(2);
  assert.deepEqual(tapClasses(btn), [], '松手 45ms 后须移除反馈');
}
{
  const env = createEnv();
  const compact = env.make('button', { rect: { width: 32, height: 32 }, parent: env.document.body });
  env.dispatchDoc('pointerdown', { target: compact, pointerType: 'mouse', pointerId: 2 });
  assert.deepEqual(tapClasses(compact), ['mc-tap-control', 'mc-tap-compact'], '<=44px 小图标须附加 .mc-tap-compact');
  env.dispatchDoc('pointercancel', { target: compact, pointerId: 2 });
  assert.deepEqual(tapClasses(compact), [], 'pointercancel 须立即清除');
}
{
  const env = createEnv();
  const row = env.make('div', { className: 'thread-row', rect: { width: 520, height: 64 }, parent: env.document.body });
  env.dispatchDoc('pointerdown', { target: row, pointerType: 'mouse', pointerId: 3 });
  assert.deepEqual(tapClasses(row), ['mc-tap-surface'], '宽行须加 .mc-tap-surface');
  env.dispatchDoc('pointerup', { target: row, pointerType: 'mouse', pointerId: 3 });
  env.clock.advance(45);
  assert.deepEqual(tapClasses(row), [], '表面反馈须按时清除');
}
{
  const env = createEnv();
  const card = env.make('div', { className: 'subagent-card', rect: { width: 420, height: 170 }, parent: env.document.body });
  const inbox = env.make('div', { className: 'inbox-card', rect: { width: 420, height: 170 }, parent: env.document.body });
  for (const el of [card, inbox]) {
    env.dispatchDoc('pointerdown', { target: el, pointerType: 'mouse', pointerId: 4 });
    assert.deepEqual(tapClasses(el), ['mc-tap-surface'], el.className + ' 须按表面处理');
    env.dispatchDoc('pointercancel', { target: el, pointerId: 4 });
  }
  // 内层独立小按钮仍按小控件处理
  const innerBtn = env.make('button', { parent: card, rect: { width: 80, height: 36 } });
  env.dispatchDoc('pointerdown', { target: innerBtn, pointerType: 'mouse', pointerId: 5 });
  assert.deepEqual(tapClasses(innerBtn), ['mc-tap-control'], '大卡片内独立小按钮须按小控件处理');
  env.dispatchDoc('pointercancel', { target: innerBtn, pointerId: 5 });
}
{
  const env = createEnv();
  const wide = env.make('button', { rect: { width: 300, height: 48 }, parent: env.document.body });
  const tall = env.make('button', { rect: { width: 200, height: 130 }, parent: env.document.body });
  for (const el of [wide, tall]) {
    env.dispatchDoc('pointerdown', { target: el, pointerType: 'mouse', pointerId: 6 });
    assert.deepEqual(tapClasses(el), ['mc-tap-surface'], '超过 260x120 的按钮须强制降级为表面');
    env.dispatchDoc('pointercancel', { target: el, pointerId: 6 });
  }
}

// ================= 3. 表单豁免 =================
{
  const env = createEnv();
  const form = env.make('label', { parent: env.document.body });
  const input = env.make('input', { parent: form, rect: { width: 220, height: 36 } });
  const textarea = env.make('textarea', { parent: env.document.body, rect: { width: 220, height: 80 } });
  const select = env.make('select', { parent: env.document.body, rect: { width: 160, height: 36 } });
  const editable = env.make('div', { attrs: { contenteditable: 'true' }, rect: { width: 220, height: 60 }, parent: env.document.body });
  const innerSpan = env.make('span', { parent: editable, rect: { width: 60, height: 20 } });
  for (const el of [input, textarea, select, editable, innerSpan]) {
    env.dispatchDoc('pointerdown', { target: el, pointerType: 'mouse', pointerId: 7 });
    assert.deepEqual(tapClasses(el), [], '表单/可编辑区域点击不得触发按压反馈');
    env.dispatchDoc('pointerup', { target: el, pointerType: 'mouse', pointerId: 7 });
  }
  // label 内真实按钮仍可反馈
  const labelWithBtn = env.make('label', { parent: env.document.body });
  const btn = env.make('button', { parent: labelWithBtn, rect: { width: 70, height: 32 } });
  env.dispatchDoc('pointerdown', { target: btn, pointerType: 'mouse', pointerId: 8 });
  assert.deepEqual(tapClasses(btn), ['mc-tap-control'], 'label 内真实按钮不应被表单豁免吞掉');
  env.dispatchDoc('pointercancel', { target: btn, pointerId: 8 });
}

// ================= 4. 触屏滚动区意图延迟 / 防误触 =================
{
  const env = createEnv();
  const list = env.make('div', { style: { overflowY: 'auto' }, scrollHeight: 1600, clientHeight: 400, parent: env.document.body });
  const btn = env.make('button', { parent: list, rect: { width: 90, height: 36 } });
  // pointerdown 后 65ms 内不闪
  env.dispatchDoc('pointerdown', { target: btn, pointerType: 'touch', pointerId: 10, clientX: 100, clientY: 100 });
  assert.deepEqual(tapClasses(btn), [], '触屏 pointerdown 不得立即加类（滑屏零闪烁）');
  env.clock.advance(64);
  assert.deepEqual(tapClasses(btn), [], '65ms 前仍不得激活');
  env.clock.advance(2);
  assert.deepEqual(tapClasses(btn), ['mc-tap-control'], '65ms 意图确认后激活小控件反馈');
  env.dispatchDoc('pointerup', { target: btn, pointerType: 'touch', pointerId: 10, clientX: 100, clientY: 100 });
  env.clock.advance(44);
  assert.deepEqual(tapClasses(btn), ['mc-tap-control'], '已激活抬手 45ms 前保留');
  env.clock.advance(2);
  assert.deepEqual(tapClasses(btn), [], '已激活抬手 45ms 后移除');
}
{
  const env = createEnv();
  const list = env.make('div', { style: { overflowY: 'auto' }, scrollHeight: 1600, clientHeight: 400, parent: env.document.body });
  const row = env.make('div', { className: 'thread-row', parent: list, rect: { width: 480, height: 64 } });
  // 位移 > 8px 立即取消且全程不闪
  env.dispatchDoc('pointerdown', { target: row, pointerType: 'touch', pointerId: 11, clientX: 200, clientY: 200 });
  env.clock.advance(30);
  env.dispatchDoc('pointermove', { target: row, pointerType: 'touch', pointerId: 11, clientX: 209, clientY: 200 });
  assert.deepEqual(tapClasses(row), [], '位移 >8px 须取消且不出现反馈');
  env.clock.advance(100);
  assert.deepEqual(tapClasses(row), [], '位移取消后定时器不得再激活');
  env.dispatchDoc('pointerup', { target: row, pointerType: 'touch', pointerId: 11, clientX: 209, clientY: 200 });
  assert.deepEqual(tapClasses(row), [], '取消后抬手不得补闪');
  // scroll 捕获阶段立即取消（激活前）
  env.dispatchDoc('pointerdown', { target: row, pointerType: 'touch', pointerId: 12, clientX: 200, clientY: 200 });
  env.dispatchDoc('scroll', { target: list });
  env.clock.advance(100);
  assert.deepEqual(tapClasses(row), [], 'scroll 须立即取消未激活按压');
  env.dispatchDoc('pointerup', { target: row, pointerType: 'touch', pointerId: 12, clientX: 200, clientY: 200 });
  // scroll 捕获阶段立即取消（已激活后）
  env.dispatchDoc('pointerdown', { target: row, pointerType: 'touch', pointerId: 13, clientX: 200, clientY: 200 });
  env.clock.advance(70);
  assert.deepEqual(tapClasses(row), ['mc-tap-surface'], '宽行激活后为表面类');
  env.dispatchDoc('scroll', { target: list });
  assert.deepEqual(tapClasses(row), [], '已激活后滚动须立即清除反馈');
  env.dispatchDoc('pointerup', { target: row, pointerType: 'touch', pointerId: 13, clientX: 200, clientY: 200 });
  env.clock.advance(50);
  assert.deepEqual(tapClasses(row), [], '滚动取消后不得残留');
}
{
  const env = createEnv();
  const list = env.make('div', { style: { overflowY: 'auto' }, scrollHeight: 1600, clientHeight: 400, parent: env.document.body });
  const btn = env.make('button', { parent: list, rect: { width: 90, height: 36 } });
  // 快速轻点（<65ms）：pointerup 时补闪 75ms 后移除
  env.dispatchDoc('pointerdown', { target: btn, pointerType: 'touch', pointerId: 14, clientX: 100, clientY: 100 });
  env.clock.advance(20);
  env.dispatchDoc('pointerup', { target: btn, pointerType: 'touch', pointerId: 14, clientX: 100, clientY: 100 });
  assert.deepEqual(tapClasses(btn), ['mc-tap-control'], '快速轻点抬手时须补闪瞬态类');
  env.clock.advance(74);
  assert.deepEqual(tapClasses(btn), ['mc-tap-control'], '75ms 前保留补闪');
  env.clock.advance(2);
  assert.deepEqual(tapClasses(btn), [], '75ms 后移除补闪');
  // blur / visibilitychange 立即清除
  env.dispatchDoc('pointerdown', { target: btn, pointerType: 'touch', pointerId: 15, clientX: 100, clientY: 100 });
  env.clock.advance(70);
  assert.deepEqual(tapClasses(btn), ['mc-tap-control']);
  env.dispatchWin('blur');
  assert.deepEqual(tapClasses(btn), [], 'window blur 须立即清除');
  env.dispatchDoc('pointerdown', { target: btn, pointerType: 'touch', pointerId: 16, clientX: 100, clientY: 100 });
  env.clock.advance(70);
  env.document.hidden = true;
  env.dispatchDoc('visibilitychange');
  assert.deepEqual(tapClasses(btn), [], '页面隐藏须立即清除');
  env.document.hidden = false;
}

// ================= 5. 固定栏/输入区小按钮零延迟 =================
{
  const env = createEnv();
  const bar = env.make('div', { className: 'composer-island', style: { position: 'fixed' }, rect: { width: 900, height: 80, top: 720, bottom: 800 }, parent: env.document.body });
  const send = env.make('button', { parent: bar, rect: { width: 40, height: 40 } });
  env.dispatchDoc('pointerdown', { target: send, pointerType: 'touch', pointerId: 20, clientX: 500, clientY: 760 });
  assert.deepEqual(tapClasses(send), ['mc-tap-control', 'mc-tap-compact'], '输入发送区紧凑按钮须零延迟激活');
  env.dispatchDoc('pointerup', { target: send, pointerType: 'touch', pointerId: 20, clientX: 500, clientY: 760 });
  env.clock.advance(45);
  assert.deepEqual(tapClasses(send), [], '固定栏按钮松手 45ms 移除');
}

// ================= 5b. 固定侧栏/弹窗内部滚动区不得跳过意图延迟 =================
{
  const env = createEnv();
  const sidebar = env.make('aside', { id: 'sidebar', style: { position: 'fixed' }, rect: { width: 320, height: 800, top: 0, bottom: 800 }, parent: env.document.body });
  const sideScroll = env.make('div', { style: { overflowY: 'auto' }, scrollHeight: 1400, clientHeight: 600, parent: sidebar });
  const row = env.make('div', { className: 'thread-row', rect: { width: 240, height: 56 }, parent: sideScroll });
  const sheet = env.make('div', { id: 'sheetOverlay', style: { position: 'fixed' }, rect: { width: 420, height: 720, top: 40, bottom: 760 }, parent: env.document.body });
  const sheetScroll = env.make('div', { style: { overflowY: 'auto' }, scrollHeight: 1200, clientHeight: 520, parent: sheet });
  const card = env.make('div', { className: 'subagent-card', rect: { width: 240, height: 160 }, parent: sheetScroll });
  const cases = [
    { el: row, pointerId: 30, label: '固定侧栏滚动区内 .thread-row' },
    { el: card, pointerId: 31, label: '固定弹窗滚动区内 .subagent-card' },
  ];
  for (const { el, pointerId, label } of cases) {
    env.dispatchDoc('pointerdown', { target: el, pointerType: 'touch', pointerId, clientX: 120, clientY: 240 });
    assert.deepEqual(tapClasses(el), [], `${label} 触屏 pointerdown 第 0ms 不得立即点亮 .mc-tap-surface`);
    env.dispatchDoc('pointermove', { target: el, pointerType: 'touch', pointerId, clientX: 129, clientY: 240 });
    env.clock.advance(100);
    assert.deepEqual(tapClasses(el), [], `${label} 位移 >8px 须零闪烁取消`);
    env.dispatchDoc('pointerup', { target: el, pointerType: 'touch', pointerId, clientX: 129, clientY: 240 });
    assert.deepEqual(tapClasses(el), [], `${label} 位移取消后抬手不得补闪`);
  }
}

// ================= 6. app.css 清理与媒体查询契约 =================
{
  // 大卡片/宽行不得存在 :active 缩放
  const forbidden = ['.quota-card', '.cowork-entry-card', '.subagent-card', '.thread-row', '.folder-head', '.inbox-item', '.inbox-card', '.mcs-card', '.mcs-action-row', '.top-more-item', '.pty-side-dock'];
  for (const match of appCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].trim();
    const body = match[2];
    if (!/:active\b/.test(selector) || !/transform\s*:\s*scale\(/.test(body)) continue;
    for (const token of forbidden) {
      assert.ok(!selector.includes(token), `app.css 仍存在大块/宽行 :active 缩放：${token} -> ${selector.replace(/\s+/g, ' ')}`);
    }
    assert.ok(!/(^|[\s,])summary(?=:active|[,\s]|$)/.test(selector), `app.css 仍存在 summary:active 缩放：${selector.replace(/\s+/g, ' ')}`);
  }
  assert.doesNotMatch(appCss, /\.inbox-card:active:not\(:has\(button:active\)\)\s*\{\s*transform:\s*scale/, 'inbox-card 不得再缩放');
  assert.doesNotMatch(appCss, /\.top-more-item:active\s*\{[^}]*scale\(/, 'top-more-item 不得再缩放');
  assert.doesNotMatch(appCss, /\.pty-side-dock:active\s*\{[^}]*scale\(/, 'pty-side-dock 不得再缩放');
  assert.doesNotMatch(appCss, /\.mcs-card:active[\s\S]{0,120}?\{[^}]*scale\(/, 'mcs-card 不得再缩放');
  // 旧 transition:none 残留规则已清理，且不误伤按钮过渡
  assert.doesNotMatch(appCss, /:is\(\.soft-btn, \.solid-btn, \.icon-btn, \.ghost-icon-btn, \.err-act, \.turn-act-btn, \.user-act-btn, \.send-btn, \.send-orb, \.copy-btn, \.side-folder-btn, \.top-usage-btn\):active\s*\{\s*transform:\s*none/, '旧按钮 :active transform:none 残留须清理');
  assert.doesNotMatch(appCss, /html :is\(button,\[role="button"\],\[role="tab"\],summary,\.thread-row[\s\S]{0,300}?\):active:not\(:disabled\):not\(\[aria-disabled="true"\]\),/, '旧通用按钮 transition:none/transform:none 残留须清理');
  assert.match(appCss, /\.inbox-card:active:not\(:has\(button:active\)\)\s*\{[^}]*background-color:/, 'inbox-card 须改为柔和底色反馈');
  assert.match(appCss, /\.top-more-item:active\s*\{[^}]*background:/, 'top-more-item 须改为底色反馈');
  assert.match(appCss, /\.pty-side-dock:active\s*\{[^}]*background-color:/, 'pty-side-dock 须改为底色反馈');
  assert.match(appCss, /\.mcs-card:active,\s*\.mobile-composer-sheet \.mcs-action-row:active|\.mobile-composer-sheet \.mcs-card:active,\s*\.mobile-composer-sheet \.mcs-action-row:active\s*\{[^}]*background:/, 'mcs 卡片/行须改为底色反馈');
  // 小按钮原生 :active 缩放须位于精确指针媒体查询内
  for (const snippet of [
    'transform:scale(var(--press-scale)) !important',
    'transform:scale(var(--press-scale-compact)) !important',
    'transform:scale(var(--press-scale-slider)) !important',
    'transform:scale(var(--press-scale-check)) !important',
  ]) {
    const index = appCss.indexOf(snippet);
    assert.ok(index >= 0, `app.css 缺少小按钮按压缩放规则：${snippet}`);
    assert.ok(insideMedia(appCss, index, '@media (hover: hover) and (pointer: fine)'), `小按钮 :active 缩放未限定精确指针：${snippet}`);
  }
  // 表面 active 规则存在纯底色高亮且零缩放
  assert.match(appCss, /:is\(summary,\[role="button"\],\.thread-row[\s\S]{0,400}?:active[^{]*\{[^}]*transform:none !important[^}]*background-color:color-mix\(in srgb,var\(--accent\) 7%/, '表面 :active 须零缩放 + 轻底色高亮');
  // 全量扫描：所有 :active 缩放规则与表面 :active 底色规则都必须位于精确指针媒体查询内，
  // 避免 coarse 触屏原生 :active 绕过 JS 的 65ms 意图延迟而提前闪缩/闪底色。
  const activeRules = parseCssRules(appCss).filter(rule => /:active\b/.test(rule.selector));
  assert.ok(activeRules.length > 0, '应解析到 app.css 中的 :active 规则');
  for (const rule of activeRules) {
    if (/transform\s*:\s*scale\(/.test(rule.body)) {
      assert.ok(
        isFinePointerMedia(rule.media),
        `app.css :active 缩放规则未限定精确指针媒体查询：${rule.selector}`
      );
    }
    if (isSurfaceActiveSelector(rule.selector) && /\bbackground(?:-color)?\s*:/.test(rule.body)) {
      assert.ok(
        isFinePointerMedia(rule.media),
        `app.css 表面 :active 底色规则未限定精确指针媒体查询：${rule.selector}`
      );
    }
  }
}

// ================= 7. monitor.css 与插件 hover 隔离 =================
{
  assertAllHoverIsolated(monitorCss, 'static/monitor.css');
  assert.match(monitorCss, /\.mon-lock-badge:active[\s\S]{0,300}?transform:\s*scale\(0\.96\)/, 'monitor 小按钮须补齐克制按压反馈');
  assert.match(monitorCss, /\.seg-btn:active[\s\S]{0,300}?transform:\s*scale\(0\.96\)/, 'monitor 分段按钮须补齐按压反馈');
  assert.doesNotMatch(monitorCss, /\.(job-card|mon-kpi|mon-panel|alert-item):active[^{]*\{[^}]*scale\(/, 'monitor 大卡片/宽行不得缩放');
}
{
  const pluginFiles = [
    'static/src/91_wait_relay.js',
    'static/src/89_composer_enhancements.js',
    'static/src/89_interactive_questions.js',
    'static/src/85_diff_annotations.js',
  ];
  for (const rel of pluginFiles) {
    const source = read(rel);
    for (const line of source.split('\n')) {
      if (!/:hover\b/.test(line)) continue;
      assert.ok(
        line.includes('@media (hover: hover) and (pointer: fine)'),
        `${rel} 存在未媒体查询隔离的 :hover：${line.trim().slice(0, 140)}`
      );
    }
  }
  const waitRelay = read('static/src/91_wait_relay.js');
  assert.doesNotMatch(waitRelay, /\.wr-cand:active:not\(:disabled\)\s*\{[^}]*transform\s*:\s*scale/, '.wr-cand 整卡按压不得再缩放');
  assert.match(waitRelay, /\.wr-cand:active:not\(:disabled\)\s*\{[^}]*background:/, '.wr-cand 按压须改为柔和底色高亮');
}

console.log('tap_feedback_refactor: all assertions passed');
