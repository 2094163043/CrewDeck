'use strict';

// 阶段四：全局命令面板（Cmd/Ctrl + K）零延迟、IME 防拦截与模糊搜索回归测试。
// 纯 Node 源码 + 轻量 DOM 沙箱，不依赖浏览器或构建产物。

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const TARGET = path.join(ROOT, 'static/src/84_ux_palette_undo.js');
const source = fs.readFileSync(TARGET, 'utf8');

// ---------- 1. 静态契约：零动画与 IME 守卫 ----------
assert(!/uxPaletteIn/.test(source), '.ux-palette 不应再包含 uxPaletteIn 入场动画');
const paletteRule = /\.ux-palette\s*\{([^}]*)\}/.exec(source);
assert(paletteRule, '缺少 .ux-palette 样式规则');
assert(!/\banimation\s*:/.test(paletteRule[1]), '.ux-palette 不应声明 animation');
assert(!/\btransition\s*:/.test(paletteRule[1]), '.ux-palette 不应声明 transition');
assert(!/void\s+box\.offsetWidth/.test(source), 'openPalette 不应再强制 reflow 重放动画');
assert(!/style\.animation\s*=/.test(source), 'openPalette 不应再操作 animation 样式');
assert(!/composing\(\{\s*isComposing:\s*false\s*\}\)/.test(source), '不应保留无效的 composing({isComposing:false}) 调用');
assert(/compositionstart/.test(source) && /compositionend/.test(source), '输入框应监听 compositionstart/compositionend');
assert(/composingActive/.test(source), '应维护独立 composingActive 标记');
assert(/composingActive\s*\|\|\s*composing\(e\)/.test(source), 'input/keydown 应同时检查 composingActive 与 composing(e)');

// ---------- 2. 轻量 DOM 沙箱 ----------
class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...names) { names.forEach(name => this.set.add(name)); }
  remove(...names) { names.forEach(name => this.set.delete(name)); }
  toggle(name, force) {
    const next = force === undefined ? !this.set.has(name) : Boolean(force);
    if (next) this.set.add(name); else this.set.delete(name);
    return next;
  }
  contains(name) { return this.set.has(name); }
}

function matchesSelector(el, selector) {
  const s = String(selector || '').trim();
  if (!s) return false;
  if (s.includes(' ') || s.includes(',') || s.includes('>')) return false;
  if (s.startsWith('.')) return String(el.className || '').split(/\s+/).includes(s.slice(1));
  if (s.startsWith('#')) return el.id === s.slice(1);
  const attr = /^\[([^\]=]+)(?:=["']?([^"'\]]+)["']?)?\]$/.exec(s);
  if (attr) {
    const value = el.getAttribute(attr[1]);
    return attr[2] === undefined ? value != null : value === attr[2];
  }
  return String(el.tagName || '').toLowerCase() === s.toLowerCase();
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.className = '';
    this.classList = new FakeClassList();
    this.dataset = {};
    this.attrs = {};
    this.listeners = {};
    this.style = {};
    this.hidden = false;
    this.value = '';
    this.id = '';
    this.textContent = '';
    this._innerHTML = '';
  }
  set innerHTML(value) {
    this._innerHTML = String(value);
    if (this._innerHTML === '') this.children = [];
  }
  get innerHTML() { return this._innerHTML; }
  appendChild(child) {
    if (!child) return child;
    if (child.__isFragment) {
      for (const item of child.children.slice()) this.appendChild(item);
      child.children = [];
      return child;
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) this.children.splice(idx, 1);
    if (child) child.parentNode = null;
    return child;
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = String(value);
  }
  getAttribute(name) {
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }
  hasAttribute(name) { return this.getAttribute(name) != null; }
  addEventListener(type, fn) {
    (this.listeners[type] || (this.listeners[type] = [])).push(fn);
  }
  dispatchEvent(type, raw) {
    const event = Object.assign({
      type,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
    }, raw || {});
    for (const fn of this.listeners[type] || []) fn.call(this, event);
    return event;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (matchesSelector(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) {
    let node = this;
    while (node) {
      if (matchesSelector(node, selector)) return node;
      node = node.parentNode;
    }
    return null;
  }
  focus() { document.activeElement = this; }
  click() { this.dispatchEvent('click', { target: this }); }
  scrollIntoView() {}
  getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }; }
  get offsetWidth() { return 0; }
}

function findById(root, id) {
  if (!root) return null;
  if (root.id === id) return root;
  for (const child of root.children || []) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

const document = {
  documentElement: new FakeElement('html'),
  head: new FakeElement('head'),
  body: new FakeElement('body'),
  hidden: false,
  activeElement: null,
  listeners: {},
  createElement(tag) { return new FakeElement(tag); },
  createDocumentFragment() {
    const frag = new FakeElement('#fragment');
    frag.__isFragment = true;
    return frag;
  },
  getElementById(id) { return findById(this.documentElement, id); },
  querySelector(selector) { return this.documentElement.querySelector(selector); },
  querySelectorAll(selector) { return this.documentElement.querySelectorAll(selector); },
  addEventListener(type, fn) { (this.listeners[type] || (this.listeners[type] = [])).push(fn); },
  dispatchEvent(type, raw) {
    const event = Object.assign({ type, target: this, preventDefault() {} }, raw || {});
    for (const fn of this.listeners[type] || []) fn.call(this, event);
    return event;
  },
};
document.documentElement.appendChild(document.head);
document.documentElement.appendChild(document.body);

const windowListeners = {};
let ptyCalls = 0;
const state = {
  threads: [
    { id: 't1', title: '修复登录 Bug 的会话', workspace_dir: '/data/apps/crewdeck-hub' },
    { id: 't2', title: '部署脚本', workspace_dir: '/data/ops/deploy' },
  ],
  workspaces: [
    { name: 'CrewDeck Hub', path: '/data/apps/crewdeck-hub' },
    { name: 'Paper Lab', path: '/data/labs/paper' },
  ],
  engines: [
    { id: 'codex', name: 'Codex CLI', logged_in: true, default_model: 'gpt-5', preset_models: [{ id: 'gpt-5' }] },
    { id: 'claude', name: 'Claude Code', logged_in: true, default_model: 'sonnet', preset_models: [{ id: 'sonnet' }] },
  ],
  engineAccounts: {
    codex: {
      active: 'acc-main',
      items: [{ id: 'acc-main', name: '主账号' }, { id: 'acc-backup', name: '备用账号' }],
    },
    claude: {
      active: 'acc-claude',
      items: [{ id: 'acc-claude', name: 'Claude 主号' }],
    },
  },
  selectedEngine: 'codex',
  selectedModel: 'gpt-5',
  workspaceDir: '/data/apps/crewdeck-hub',
  uiPrefs: { theme_preset: 'default', engine_models: {} },
};
const window = {
  innerWidth: 1280,
  document,
  location: { reload() {} },
  matchMedia() { return { matches: false }; },
  addEventListener(type, fn) { (windowListeners[type] || (windowListeners[type] = [])).push(fn); },
  dispatchEvent(type, raw) {
    const event = Object.assign({ type, target: window, preventDefault() {} }, raw || {});
    for (const fn of windowListeners[type] || []) fn.call(window, event);
    return event;
  },
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
  open() {},
  TailWorkbenchActions: {},
};
window.window = window;

const sandbox = {
  console,
  document,
  window,
  state,
  setTimeout,
  clearTimeout,
  openPtyDrawer: () => { ptyCalls += 1; },
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: '84_ux_palette_undo.js' });
assert.strictEqual(typeof sandbox.initUxEnhancements, 'function', '应导出 initUxEnhancements');
sandbox.initUxEnhancements();

const api = window.TailAIUxPaletteTest;
assert(api, '应暴露 TailAIUxPaletteTest 供测试使用');

const flatten = (entries) => entries.flatMap(group => group.items || []);
const findEntries = (query) => flatten(api.paletteEntries(query));
const hasLabel = (query, fragment) => findEntries(query).some(item => String(item.label || '').includes(fragment));

// ---------- 3. 模糊匹配打分 ----------
const { fuzzyScore } = api;
assert(fuzzyScore('', '任意文本') > 0, '空查询应视为匹配');
assert.strictEqual(fuzzyScore('不存在的关键字zzz', 'CrewDeck Hub'), 0, '未命中应返回 0');
assert(fuzzyScore('登录', '修复登录 Bug') > 0, '中文子串应命中');
assert(fuzzyScore('修复 登录', '修复登录 Bug') > 0, '多词分词应全部命中');
assert(fuzzyScore('cdh', 'CrewDeck Hub') > 0, '英文首字母缩写应命中');
assert(fuzzyScore('static/src', '/data/apps/crewdeck-hub/static/src/84.js') > 0, '路径应命中');
assert(fuzzyScore('终端', '打开终端（PTY 终端抽屉）') > fuzzyScore('终端', '打 开 终 端'), '直接命中应排在子序列命中之前');

// 各类动作模糊命中
assert(hasLabel('登录', '修复登录 Bug'), '应能模糊搜索到会话');
assert(hasLabel('会话', '修复登录 Bug'), '会话类关键词应命中会话');
assert(hasLabel('CrewDeck', '切换工作区：CrewDeck Hub'), '应能模糊搜索到工作区');
assert(hasLabel('cdh', '切换工作区：CrewDeck Hub'), '工作区首字母缩写应命中');
assert(hasLabel('codex', '切换引擎：Codex CLI'), '应能模糊搜索到引擎');
assert(hasLabel('备用账号', '备用账号'), '应能模糊搜索到已登录账号');
assert(hasLabel('worktree', 'Worktree'), '应能模糊搜索到新建 Worktree');
assert(hasLabel('paper', 'Paper 预设'), '应能模糊搜索到 Paper 主题预设');
assert(hasLabel('linear', 'Linear 预设'), '应能模糊搜索到 Linear 主题预设');
assert(hasLabel('default', 'Default 预设'), '应能模糊搜索到 Default 主题预设');
assert(hasLabel('主题预设', '主题预设'), '主题预设分组应命中');
assert(hasLabel('Light', 'Light'), '明暗 Light 切换应命中');
assert(hasLabel('Dark', 'Dark'), '明暗 Dark 切换应命中');
assert(hasLabel('打开终端', '打开终端'), '应能模糊搜索到打开终端');
assert(hasLabel('pty', 'PTY'), 'pty 关键词应命中打开终端');
assert.strictEqual(api.paletteEntries('完全不存在zzz').length, 0, '无匹配时应返回空结果供干净空态展示');

// ---------- 4. IME 组合态回车守卫与零延迟显隐 ----------
api.openPalette();
const palette = api.getPalette();
assert(palette && palette.input && palette.mask, '打开后应创建命令面板 DOM');
assert.strictEqual(palette.open, true, 'openPalette 后应处于打开状态');
assert.strictEqual(palette.mask.hidden, false, 'openPalette 后应即时显示');
assert.strictEqual(palette.input.style.animation, undefined, '打开时不应设置 animation 样式');

const input = palette.input;
input.value = '打开终端';
input.dispatchEvent('input', { isComposing: false });
assert(palette.items.length > 0 && String(palette.items[0].label).includes('终端'), '输入后应即时过滤并选中打开终端');

input.dispatchEvent('compositionstart', {});
assert.strictEqual(api.isComposingActive(), true, 'compositionstart 后 composingActive 应为 true');
const compositionEnter = input.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 });
assert.strictEqual(ptyCalls, 0, '组合态下回车不得触发 runPaletteItem');
assert.strictEqual(palette.open, true, '组合态下回车不得关闭面板');
assert.strictEqual(compositionEnter.defaultPrevented, false, '组合态下回车不得被 preventDefault 吞掉');

input.dispatchEvent('compositionend', {});
assert.strictEqual(api.isComposingActive(), false, 'compositionend 后 composingActive 应复位为 false');
assert(palette.items.length > 0 && String(palette.items[0].label).includes('终端'), 'compositionend 后应重绘并保持匹配结果');

input.dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229 });
assert.strictEqual(ptyCalls, 0, 'isComposing / keyCode 229 的回车不得触发动作');

input.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 });
assert.strictEqual(ptyCalls, 1, '组合结束后正常回车应触发选中动作');
assert.strictEqual(palette.open, false, '执行动作后应关闭面板');
assert.strictEqual(palette.mask.hidden, true, '关闭面板应即时隐藏，无延迟');

console.log('test_ux_palette_stage4: all assertions passed');
