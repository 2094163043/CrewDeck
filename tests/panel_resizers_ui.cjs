'use strict';
// 统一面板拖拽缩放模块（static/src/98_panel_resizers.js）自动化测试。
// 纯 Node 环境模拟 DOM / localStorage / PointerEvent / KeyboardEvent / MutationObserver，
// 覆盖 6 大区域拖拽、上下限夹紧、居中 2x 缩放、持久化恢复、双击复位、键盘操作、
// 视口 resize 夹紧、MutationObserver 幂等防重与 xterm refit 联动。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'static/src/98_panel_resizers.js'), 'utf8');

class FakeEvent {
  constructor(type, init) {
    this.type = type;
    this.bubbles = false;
    this.cancelable = false;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.target = null;
    this.currentTarget = null;
    if (init && typeof init === 'object') {
      Object.keys(init).forEach(key => { this[key] = init[key]; });
    }
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
}

function createStyle() {
  const props = new Map();
  return {
    _props: props,
    setProperty(name, value) { props.set(String(name), String(value)); },
    removeProperty(name) { props.delete(String(name)); },
    getPropertyValue(name) { return props.has(String(name)) ? props.get(String(name)) : ''; },
  };
}

function createClassList(getSet) {
  return {
    add(...names) {
      const set = getSet();
      names.forEach(name => { if (name) set.add(String(name)); });
    },
    remove(...names) {
      const set = getSet();
      names.forEach(name => set.delete(String(name)));
    },
    toggle(name, force) {
      const set = getSet();
      const on = force === undefined ? !set.has(name) : Boolean(force);
      if (on) set.add(name); else set.delete(name);
      return on;
    },
    contains(name) { return getSet().has(String(name)); },
    toString() { return Array.from(getSet()).join(' '); },
  };
}

function matchesSimple(el, part) {
  if (!el || el.nodeType !== 1) return false;
  if (part === '*') return true;
  const re = /([#.]?)([^#.]+)/g;
  let m;
  let any = false;
  while ((m = re.exec(part))) {
    any = true;
    const kind = m[1];
    const val = m[2];
    if (kind === '#') {
      if (el.id !== val) return false;
    } else if (kind === '.') {
      if (!el.classList.contains(val)) return false;
    } else if (el.tagName.toLowerCase() !== val.toLowerCase()) {
      return false;
    }
  }
  return any;
}

function matchesSelector(el, selector) {
  const tokens = String(selector).trim().replace(/\s*>\s*/g, ' > ').split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  function matchAt(node, idx) {
    if (!node || node.nodeType !== 1 || idx < 0) return false;
    if (!matchesSimple(node, tokens[idx])) return false;
    if (idx === 0) return true;
    if (tokens[idx - 1] === '>') return matchAt(node.parentNode, idx - 2);
    let ancestor = node.parentNode;
    while (ancestor && ancestor.nodeType === 1) {
      if (matchAt(ancestor, idx - 1)) return true;
      ancestor = ancestor.parentNode;
    }
    return false;
  }
  return matchAt(el, tokens.length - 1);
}

function addListener(target, type, fn, options) {
  if (typeof fn !== 'function') return;
  const list = target._listeners[type] || (target._listeners[type] = []);
  if (list.some(item => item.fn === fn)) return;
  list.push({ fn, once: !!(options && options.once) });
}

function removeListener(target, type, fn) {
  const list = target._listeners[type];
  if (!list) return;
  const idx = list.findIndex(item => item.fn === fn);
  if (idx >= 0) list.splice(idx, 1);
}

function dispatchToTarget(target, event) {
  if (!event) return true;
  if (!event.target) event.target = target;
  event.currentTarget = target;
  const list = (target._listeners[event.type] || []).slice();
  for (const entry of list) {
    if (entry.once) removeListener(target, event.type, entry.fn);
    entry.fn.call(target, event);
  }
  return !event.defaultPrevented;
}

function createBoot(options = {}) {
  const storageMap = new Map(Object.entries(options.storage || {}));
  const localStorage = {
    _map: storageMap,
    getItem(key) { return storageMap.has(String(key)) ? storageMap.get(String(key)) : null; },
    setItem(key, value) { storageMap.set(String(key), String(value)); },
    removeItem(key) { storageMap.delete(String(key)); },
    clear() { storageMap.clear(); },
  };

  const observers = [];

  function isInside(node, ancestor) {
    let current = node;
    while (current) {
      if (current === ancestor) return true;
      current = current.parentNode;
    }
    return false;
  }

  function notifyMutation(target, record) {
    for (const entry of observers) {
      if (!entry.target) continue;
      const opts = entry.options || {};
      if (entry.target !== target && !(opts.subtree && isInside(target, entry.target))) continue;
      entry.records.push(record);
      if (entry.scheduled) continue;
      entry.scheduled = true;
      queueMicrotask(() => {
        entry.scheduled = false;
        const records = entry.records.splice(0);
        if (!records.length) return;
        entry.callbackCount++;
        if (entry.callbackCount > 20) {
          entry.loopDetected = true;
          return;
        }
        try {
          entry.callback(records, entry.observer);
        } catch (err) {
          entry.error = err;
        }
      });
    }
  }

  class FakeMutationObserver {
    constructor(callback) {
      this._entry = {
        callback,
        target: null,
        options: null,
        records: [],
        scheduled: false,
        callbackCount: 0,
        loopDetected: false,
        error: null,
        observer: this,
      };
      observers.push(this._entry);
    }
    observe(target, opts) {
      this._entry.target = target;
      this._entry.options = opts || {};
    }
    disconnect() {
      this._entry.target = null;
      this._entry.records.length = 0;
    }
    takeRecords() { return this._entry.records.splice(0); }
  }

  let doc;

  class FakeElement {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = doc || null;
      this.id = '';
      this.title = '';
      this.textContent = '';
      this.hidden = false;
      this.dataset = {};
      this.attrs = {};
      this.children = [];
      this.parentNode = null;
      this._classes = new Set();
      this._listeners = {};
      this.style = createStyle();
      this._rect = { width: 0, height: 0 };
      this._captured = new Set();
      this.pointerCaptureCalls = [];
      this.pointerReleaseCalls = [];
      const self = this;
      this.classList = createClassList(() => self._classes);
    }
    get className() { return Array.from(this._classes).join(' '); }
    set className(value) {
      this._classes = new Set(String(value || '').split(/\s+/).filter(Boolean));
    }
    get firstChild() { return this.children[0] || null; }
    get childNodes() { return this.children; }
    get clientWidth() { return Math.round(this._rect.width); }
    get offsetWidth() { return Math.round(this._rect.width); }
    get clientHeight() { return Math.round(this._rect.height); }
    get offsetHeight() { return Math.round(this._rect.height); }
    getBoundingClientRect() {
      return {
        width: this._rect.width,
        height: this._rect.height,
        left: 0,
        top: 0,
        right: this._rect.width,
        bottom: this._rect.height,
      };
    }
    setAttribute(name, value) { this.attrs[String(name)] = String(value); }
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    }
    removeAttribute(name) { delete this.attrs[name]; }
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode && child.parentNode !== this) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      notifyMutation(this, { type: 'childList', target: this, addedNodes: [child], removedNodes: [] });
      return child;
    }
    insertBefore(child, ref) {
      if (!child) return child;
      if (child.parentNode && child.parentNode !== this) child.parentNode.removeChild(child);
      child.parentNode = this;
      if (!ref) {
        this.children.push(child);
      } else {
        const idx = this.children.indexOf(ref);
        if (idx < 0) this.children.push(child);
        else this.children.splice(idx, 0, child);
      }
      notifyMutation(this, { type: 'childList', target: this, addedNodes: [child], removedNodes: [] });
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      if (child) child.parentNode = null;
      notifyMutation(this, { type: 'childList', target: this, addedNodes: [], removedNodes: [child] });
      return child;
    }
    replaceChildren(...nodes) {
      const removed = this.children.slice();
      removed.forEach(child => { child.parentNode = null; });
      this.children = [];
      if (removed.length) {
        notifyMutation(this, { type: 'childList', target: this, addedNodes: [], removedNodes: removed });
      }
      nodes.forEach(node => this.appendChild(node));
    }
    prepend(child) { return this.insertBefore(child, this.children[0] || null); }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    closest(selector) {
      let node = this;
      while (node && node.nodeType === 1) {
        if (matchesSelector(node, selector)) return node;
        node = node.parentNode;
      }
      return null;
    }
    querySelector(selector) {
      const found = this.querySelectorAll(selector);
      return found[0] || null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          if (matchesSelector(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    addEventListener(type, fn, opts) { addListener(this, type, fn, opts); }
    removeEventListener(type, fn) { removeListener(this, type, fn); }
    dispatchEvent(event) { return dispatchToTarget(this, event); }
    setPointerCapture(id) {
      this._captured.add(id);
      this.pointerCaptureCalls.push(id);
    }
    hasPointerCapture(id) { return this._captured.has(id); }
    releasePointerCapture(id) {
      this._captured.delete(id);
      this.pointerReleaseCalls.push(id);
    }
  }

  function createElement(tag) {
    const el = new FakeElement(tag);
    el.ownerDocument = doc;
    return el;
  }

  function setRect(el, width, height) {
    el._rect = { width, height };
  }

  const docListeners = {};
  doc = {
    readyState: options.readyState || 'complete',
    _listeners: docListeners,
    documentElement: null,
    body: null,
    head: null,
    createElement,
    addEventListener(type, fn, opts) { addListener(doc, type, fn, opts); },
    removeEventListener(type, fn) { removeListener(doc, type, fn); },
    dispatchEvent(event) { return dispatchToTarget(doc, event); },
    getElementById(id) {
      const target = String(id);
      let found = null;
      const walk = node => {
        if (found) return;
        if (node.id === target) { found = node; return; }
        for (const child of node.children) {
          walk(child);
          if (found) return;
        }
      };
      if (doc.documentElement) walk(doc.documentElement);
      return found;
    },
    querySelector(selector) {
      if (doc.documentElement && matchesSelector(doc.documentElement, selector)) return doc.documentElement;
      return doc.documentElement ? doc.documentElement.querySelector(selector) : null;
    },
    querySelectorAll(selector) {
      const out = [];
      if (doc.documentElement) {
        if (matchesSelector(doc.documentElement, selector)) out.push(doc.documentElement);
        out.push(...doc.documentElement.querySelectorAll(selector));
      }
      return out;
    },
  };

  doc.documentElement = createElement('html');
  doc.documentElement.nodeType = 1;
  setRect(doc.documentElement, options.innerWidth || 1280, options.innerHeight || 800);
  doc.body = createElement('body');
  doc.head = createElement('head');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  // ===== 构建 6 类面板所需的 DOM 夹具 =====
  const sidebar = createElement('aside');
  sidebar.id = 'sidebar';
  sidebar.className = 'sidebar';
  setRect(sidebar, 280, 800);
  doc.body.appendChild(sidebar);

  const subagentPane = createElement('aside');
  subagentPane.id = 'subagentPane';
  subagentPane.hidden = true;
  setRect(subagentPane, 420, 600);
  doc.body.appendChild(subagentPane);

  const overviewDrawer = createElement('aside');
  overviewDrawer.id = 'overviewDrawer';
  overviewDrawer.className = 'overview-drawer';
  overviewDrawer.hidden = true;
  setRect(overviewDrawer, 316, 600);
  doc.body.appendChild(overviewDrawer);

  const rightDockTabs = createElement('div');
  rightDockTabs.id = 'rightDockTabs';
  setRect(rightDockTabs, 400, 40);
  doc.body.appendChild(rightDockTabs);

  const composerIsland = createElement('div');
  composerIsland.className = 'composer-island';
  // 真实几何：外层含附件栏与底栏约 148px，内部文本框默认单行为 34px。
  setRect(composerIsland, 600, 148);
  doc.body.appendChild(composerIsland);

  const promptInput = createElement('textarea');
  promptInput.id = 'promptInput';
  promptInput.className = 'composer-textarea';
  setRect(promptInput, 560, 34);
  composerIsland.appendChild(promptInput);

  const sheetOverlay = createElement('div');
  sheetOverlay.id = 'sheetOverlay';
  sheetOverlay.className = 'sheet-overlay';
  sheetOverlay.hidden = true;
  setRect(sheetOverlay, 1000, 700);
  doc.body.appendChild(sheetOverlay);

  const sheetPanel = createElement('div');
  sheetPanel.id = 'sheetPanel';
  sheetPanel.className = 'sheet-panel';
  setRect(sheetPanel, 1000, 700);
  sheetOverlay.appendChild(sheetPanel);

  const sheetBody = createElement('div');
  sheetBody.id = 'sheetBody';
  sheetBody.className = 'sheet-body';
  setRect(sheetBody, 1000, 660);
  sheetPanel.appendChild(sheetBody);

  function buildPreview(boardWidth, leftWidth) {
    const board = createElement('div');
    board.className = 'preview-board';
    setRect(board, boardWidth, 500);
    const left = createElement('div');
    left.className = 'preview-left';
    setRect(left, leftWidth, 480);
    board.appendChild(left);
    return { board, left };
  }

  let preview = buildPreview(1000, 220);
  sheetBody.appendChild(preview.board);

  function rebuildPreview(boardWidth, leftWidth) {
    const next = buildPreview(boardWidth, leftWidth);
    sheetBody.replaceChildren(next.board);
    preview = next;
    return next;
  }

  const ptyOverlay = createElement('div');
  ptyOverlay.id = 'ptyOverlay';
  ptyOverlay.className = 'pty-overlay';
  ptyOverlay.hidden = true;
  setRect(ptyOverlay, options.innerWidth || 1280, options.innerHeight || 800);
  doc.body.appendChild(ptyOverlay);

  const ptyDrawer = createElement('div');
  ptyDrawer.className = 'pty-drawer';
  setRect(ptyDrawer, 800, 600);
  ptyOverlay.appendChild(ptyDrawer);

  if (options.dock) {
    doc.body.classList.add('is-right-dock-pinned');
    sheetOverlay.classList.add('is-dock-surface');
  }

  const win = {
    innerWidth: options.innerWidth || 1280,
    innerHeight: options.innerHeight || 800,
    _listeners: {},
    _dispatched: [],
    refitPtyCalls: 0,
    addEventListener(type, fn, opts) { addListener(win, type, fn, opts); },
    removeEventListener(type, fn) { removeListener(win, type, fn); },
    dispatchEvent(event) {
      win._dispatched.push(event && event.type);
      return dispatchToTarget(win, event);
    },
    refitPty() { win.refitPtyCalls++; },
  };

  const ctx = {
    window: win,
    document: doc,
    localStorage,
    MutationObserver: FakeMutationObserver,
    Event: FakeEvent,
    getComputedStyle: () => ({ width: '0px', height: '0px' }),
    setTimeout,
    clearTimeout,
    console,
    queueMicrotask,
  };
  vm.runInNewContext(source, ctx, { filename: '98_panel_resizers.js' });

  function getVar(name) { return doc.documentElement.style.getPropertyValue(name); }
  function dispatchResize() {
    win.dispatchEvent(new FakeEvent('resize'));
  }
  function pointerDown(handle, x, y, extra) {
    return handle.dispatchEvent(new FakeEvent('pointerdown', Object.assign({
      button: 0, pointerId: 1, clientX: x, clientY: y, isPrimary: true,
    }, extra || {})));
  }
  function pointerMove(handle, x, y, extra) {
    return handle.dispatchEvent(new FakeEvent('pointermove', Object.assign({
      pointerId: 1, clientX: x, clientY: y,
    }, extra || {})));
  }
  function pointerUp(handle, x, y, type, extra) {
    return handle.dispatchEvent(new FakeEvent(type || 'pointerup', Object.assign({
      pointerId: 1, clientX: x, clientY: y,
    }, extra || {})));
  }
  function pressKey(handle, key, extra) {
    return handle.dispatchEvent(new FakeEvent('keydown', Object.assign({
      key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false,
    }, extra || {})));
  }
  function dblclick(handle) {
    return handle.dispatchEvent(new FakeEvent('dblclick', {}));
  }
  async function flushMutations(rounds = 10) {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  }
  function resizeEvents() {
    return win._dispatched.filter(type => type === 'resize').length;
  }

  return {
    api: win.TailAIPanelResizers,
    doc,
    win,
    localStorage,
    els: {
      sidebar, subagentPane, overviewDrawer, rightDockTabs, composerIsland,
      promptInput, sheetOverlay, sheetPanel, sheetBody, ptyOverlay, ptyDrawer,
    },
    observers,
    getVar,
    dispatchResize,
    pointerDown,
    pointerMove,
    pointerUp,
    pressKey,
    dblclick,
    flushMutations,
    resizeEvents,
    rebuildPreview,
    getPreview: () => preview,
  };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function testStructureAndIdempotency() {
  const env = createBoot();
  const { api, doc, els } = env;
  assert.equal(typeof api.init, 'function');
  assert.equal(typeof api.resetAll, 'function');
  assert.equal(typeof api.clampAll, 'function');

  const sidebarHandle = doc.getElementById('sidebarResizer');
  const subagentHandle = doc.getElementById('subagentResizer');
  const overviewHandle = doc.getElementById('overviewResizer');
  const rightDockHandle = doc.getElementById('rightDockResizer');
  const composerHandle = doc.getElementById('composerResizer');
  const ptyR = doc.getElementById('ptyResizerR');
  const ptyB = doc.getElementById('ptyResizerB');
  const ptyBR = doc.getElementById('ptyResizerBR');

  assert.ok(sidebarHandle && subagentHandle && overviewHandle && rightDockHandle && composerHandle);
  assert.ok(ptyR && ptyB && ptyBR);

  assert.equal(sidebarHandle.getAttribute('role'), 'separator');
  assert.equal(sidebarHandle.getAttribute('tabindex'), '0');
  assert.equal(sidebarHandle.getAttribute('aria-orientation'), 'vertical');
  assert.ok(sidebarHandle.getAttribute('aria-label'));
  assert.ok(sidebarHandle.title.includes('双击恢复默认'));

  assert.ok(sidebarHandle.classList.contains('panel-resizer'));
  assert.ok(sidebarHandle.classList.contains('panel-resizer-r'));
  assert.ok(sidebarHandle.classList.contains('sidebar-resizer'));
  assert.ok(subagentHandle.classList.contains('panel-resizer-l'));
  assert.ok(subagentHandle.classList.contains('subagent-resizer'));
  assert.ok(overviewHandle.classList.contains('panel-resizer-l'));
  assert.ok(overviewHandle.classList.contains('overview-resizer'));
  assert.ok(rightDockHandle.classList.contains('panel-resizer-l'));
  assert.ok(rightDockHandle.classList.contains('right-dock-resizer'));
  assert.ok(composerHandle.classList.contains('panel-resizer-t'));
  assert.ok(composerHandle.classList.contains('composer-resizer'));
  assert.equal(composerHandle.getAttribute('aria-orientation'), 'horizontal');

  assert.equal(els.sidebar.children[els.sidebar.children.length - 1], sidebarHandle);
  assert.equal(els.subagentPane.children[0], subagentHandle);
  assert.equal(els.overviewDrawer.children[0], overviewHandle);
  assert.equal(rightDockHandle.parentNode, doc.body);
  assert.equal(els.composerIsland.children[0], composerHandle);

  const previewHandle = els.sheetBody.querySelector('.preview-tree-resizer');
  assert.ok(previewHandle);
  assert.ok(previewHandle.classList.contains('panel-resizer-r'));
  assert.equal(els.sheetBody.querySelectorAll('.preview-tree-resizer').length, 1);

  assert.ok(ptyR.classList.contains('pty-resizer-r'));
  assert.ok(ptyB.classList.contains('pty-resizer-b'));
  assert.ok(ptyBR.classList.contains('pty-resizer-br'));
  assert.equal(ptyR.getAttribute('aria-orientation'), 'vertical');
  assert.equal(ptyB.getAttribute('aria-orientation'), 'horizontal');
  assert.equal(ptyBR.getAttribute('aria-orientation'), 'vertical');

  const beforeIds = [
    'sidebarResizer', 'subagentResizer', 'overviewResizer', 'rightDockResizer',
    'composerResizer', 'ptyResizerR', 'ptyResizerB', 'ptyResizerBR',
  ].map(id => doc.getElementById(id));
  api.init();
  api.init();
  beforeIds.forEach(el => assert.equal(doc.getElementById(el.id), el));
  assert.equal(els.sheetBody.querySelectorAll('.preview-tree-resizer').length, 1);
  assert.equal(els.sidebar.querySelectorAll('#sidebarResizer').length, 1);
  assert.equal(els.ptyDrawer.querySelectorAll('.pty-resizer').length, 3);
}

function testSidebar() {
  const env = createBoot();
  const { api, doc, els, localStorage, getVar } = env;
  const handle = doc.getElementById('sidebarResizer');
  const root = doc.documentElement;

  // 拖拽：delta = clientX - startX，带状态类锁定与释放
  env.pointerDown(handle, 300, 10);
  assert.ok(root.classList.contains('is-panel-resizing'));
  assert.ok(root.classList.contains('is-panel-resizing-x'));
  assert.ok(handle.classList.contains('is-resizing'));
  assert.deepEqual(handle.pointerCaptureCalls, [1]);

  env.pointerMove(handle, 360, 10);
  assert.equal(getVar('--sidebar-w'), '340px');
  env.pointerMove(handle, 1000, 10);
  assert.equal(getVar('--sidebar-w'), '520px');
  env.pointerMove(handle, -1000, 10);
  assert.equal(getVar('--sidebar-w'), '220px');

  env.pointerUp(handle, -1000, 10);
  assert.equal(root.classList.contains('is-panel-resizing'), false);
  assert.equal(root.classList.contains('is-panel-resizing-x'), false);
  assert.equal(handle.classList.contains('is-resizing'), false);
  assert.equal(localStorage.getItem('tailai_sidebar_w'), '220');
  assert.deepEqual(handle.pointerReleaseCalls, [1]);

  // 键盘：16 / Shift 48 / Home 复位
  env.pressKey(handle, 'ArrowRight');
  assert.equal(getVar('--sidebar-w'), '236px');
  env.pressKey(handle, 'ArrowRight', { shiftKey: true });
  assert.equal(getVar('--sidebar-w'), '284px');
  env.pressKey(handle, 'ArrowLeft');
  assert.equal(getVar('--sidebar-w'), '268px');
  env.pressKey(handle, 'Home');
  assert.equal(getVar('--sidebar-w'), '');
  assert.equal(localStorage.getItem('tailai_sidebar_w'), null);

  // 双击复位
  env.pointerDown(handle, 300, 10);
  env.pointerMove(handle, 400, 10);
  env.pointerUp(handle, 400, 10);
  assert.equal(getVar('--sidebar-w'), '380px');
  assert.equal(localStorage.getItem('tailai_sidebar_w'), '380');
  env.dblclick(handle);
  assert.equal(getVar('--sidebar-w'), '');
  assert.equal(localStorage.getItem('tailai_sidebar_w'), null);

  // 持久化恢复与越界夹紧
  const restored = createBoot({ storage: { tailai_sidebar_w: '480' } });
  assert.equal(restored.getVar('--sidebar-w'), '480px');
  const clamped = createBoot({ storage: { tailai_sidebar_w: '9999' } });
  assert.equal(clamped.getVar('--sidebar-w'), '520px');

  // 非主按键不触发
  const before = getVar('--sidebar-w');
  handle.dispatchEvent(new FakeEvent('pointerdown', { button: 2, pointerId: 1, clientX: 100, clientY: 10 }));
  assert.equal(handle.classList.contains('is-resizing'), false);
  assert.equal(getVar('--sidebar-w'), before);
}

function testSubagentOverviewRightDock() {
  const env = createBoot();
  const { doc, localStorage, getVar, els, win } = env;
  const subagent = doc.getElementById('subagentResizer');
  const overview = doc.getElementById('overviewResizer');
  const rightDock = doc.getElementById('rightDockResizer');
  const root = doc.documentElement;

  // 子代理抽屉：delta = startX - clientX，范围 [360, 960]
  env.pointerDown(subagent, 600, 10);
  assert.ok(root.classList.contains('is-panel-resizing-x'));
  env.pointerMove(subagent, 500, 10);
  assert.equal(getVar('--subagent-pane-w'), '520px');
  env.pointerMove(subagent, 1000, 10);
  assert.equal(getVar('--subagent-pane-w'), '360px');
  env.pointerMove(subagent, -5000, 10);
  assert.equal(getVar('--subagent-pane-w'), '960px');
  env.pointerUp(subagent, -5000, 10);
  assert.equal(localStorage.getItem('tailai_subagent_w'), '960');
  assert.equal(root.classList.contains('is-panel-resizing'), false);
  env.dblclick(subagent);
  assert.equal(getVar('--subagent-pane-w'), '');
  assert.equal(localStorage.getItem('tailai_subagent_w'), null);

  // 钉住态下子代理抽屉不响应
  els.subagentPane.parentNode.classList.add('is-right-dock-pinned');
  env.pointerDown(subagent, 600, 10);
  assert.equal(subagent.classList.contains('is-resizing'), false);
  env.pressKey(subagent, 'ArrowLeft');
  assert.equal(getVar('--subagent-pane-w'), '');
  doc.body.classList.remove('is-right-dock-pinned');

  // 概览抽屉：非钉住态生效，delta = startX - clientX，范围 [280, 640]
  env.pointerDown(overview, 600, 10);
  env.pointerMove(overview, 500, 10);
  assert.equal(getVar('--overview-drawer-w'), '416px');
  env.pointerMove(overview, 1000, 10);
  assert.equal(getVar('--overview-drawer-w'), '280px');
  env.pointerMove(overview, -5000, 10);
  assert.equal(getVar('--overview-drawer-w'), '640px');
  env.pointerUp(overview, -5000, 10);
  assert.equal(localStorage.getItem('tailai_overview_w'), '640');
  env.dblclick(overview);
  assert.equal(getVar('--overview-drawer-w'), '');
  assert.equal(localStorage.getItem('tailai_overview_w'), null);

  doc.body.classList.add('is-right-dock-pinned');
  env.pointerDown(overview, 600, 10);
  assert.equal(overview.classList.contains('is-resizing'), false);
  env.pressKey(overview, 'ArrowLeft');
  assert.equal(getVar('--overview-drawer-w'), '');
  doc.body.classList.remove('is-right-dock-pinned');

  // 右侧停靠栏：delta = startX - clientX，范围 [300, 665]，结束后派发 resize
  const beforeResizeEvents = env.resizeEvents();
  env.pointerDown(rightDock, 600, 10);
  env.pointerMove(rightDock, 500, 10);
  assert.equal(getVar('--right-dock-width'), '500px');
  env.pointerMove(rightDock, 1000, 10);
  assert.equal(getVar('--right-dock-width'), '300px');
  env.pointerMove(rightDock, -5000, 10);
  assert.equal(getVar('--right-dock-width'), '665px');
  env.pointerUp(rightDock, -5000, 10);
  assert.equal(localStorage.getItem('tailai_right_dock_w'), '665');
  assert.ok(env.resizeEvents() > beforeResizeEvents);

  env.dblclick(rightDock);
  assert.equal(getVar('--right-dock-width'), '');
  assert.equal(localStorage.getItem('tailai_right_dock_w'), null);

  env.pressKey(rightDock, 'ArrowLeft');
  assert.equal(getVar('--right-dock-width'), '416px');
  env.pressKey(rightDock, 'ArrowLeft', { shiftKey: true });
  assert.equal(getVar('--right-dock-width'), '464px');
  env.pressKey(rightDock, 'ArrowRight');
  assert.equal(getVar('--right-dock-width'), '448px');
  env.pressKey(rightDock, 'Home');
  assert.equal(getVar('--right-dock-width'), '');
  assert.equal(localStorage.getItem('tailai_right_dock_w'), null);

  // 持久化恢复
  const restored = createBoot({ storage: { tailai_subagent_w: '700', tailai_overview_w: '500', tailai_right_dock_w: '550' } });
  assert.equal(restored.getVar('--subagent-pane-w'), '700px');
  assert.equal(restored.getVar('--overview-drawer-w'), '500px');
  assert.equal(restored.getVar('--right-dock-width'), '550px');
  assert.ok(win.innerWidth === 1280);
}

function testComposer() {
  const env = createBoot();
  const { doc, localStorage, getVar, els } = env;
  const handle = doc.getElementById('composerResizer');
  const island = els.composerIsland;
  const promptInput = els.promptInput;
  let inputEvents = 0;
  promptInput.addEventListener('input', () => { inputEvents++; });

  // 初始未手动设置高度：不得写入 #promptInput 行内样式，也不带 has-manual-height
  assert.equal(getVar('--composer-manual-h'), '');
  assert.equal(island.classList.contains('has-manual-height'), false);
  assert.equal(promptInput.style._props.size, 0);

  env.pointerDown(handle, 100, 500);
  assert.ok(doc.documentElement.classList.contains('is-panel-resizing-y'));
  env.pointerMove(handle, 100, 450);
  assert.equal(getVar('--composer-manual-h'), '84px');
  assert.ok(island.classList.contains('has-manual-height'));
  assert.equal(promptInput.style._props.size, 0);
  env.pointerMove(handle, 100, 10000);
  assert.equal(getVar('--composer-manual-h'), '34px');
  env.pointerMove(handle, 100, -10000);
  assert.equal(getVar('--composer-manual-h'), '352px');
  env.pointerUp(handle, 100, -10000);
  assert.equal(localStorage.getItem('tailai_composer_h'), '352');
  assert.equal(promptInput.style._props.size, 0);

  // 双击复位：移除变量与类、清 key，并派发 input 让自动增高重算
  env.dblclick(handle);
  assert.equal(getVar('--composer-manual-h'), '');
  assert.equal(island.classList.contains('has-manual-height'), false);
  assert.equal(localStorage.getItem('tailai_composer_h'), null);
  assert.equal(inputEvents, 1);
  assert.equal(promptInput.style._props.size, 0);

  // 键盘：ArrowUp 增高 16 / Shift 48，ArrowDown 降低，Home 复位（基准为单行 34px）
  env.pressKey(handle, 'ArrowUp');
  assert.equal(getVar('--composer-manual-h'), '50px');
  env.pressKey(handle, 'ArrowUp', { shiftKey: true });
  assert.equal(getVar('--composer-manual-h'), '98px');
  env.pressKey(handle, 'ArrowDown');
  assert.equal(getVar('--composer-manual-h'), '82px');
  env.pressKey(handle, 'Home');
  assert.equal(getVar('--composer-manual-h'), '');
  assert.equal(island.classList.contains('has-manual-height'), false);
  assert.equal(localStorage.getItem('tailai_composer_h'), null);
  assert.equal(inputEvents, 2);
  assert.equal(promptInput.style._props.size, 0);

  // 持久化恢复
  const restored = createBoot({ storage: { tailai_composer_h: '180' } });
  assert.equal(restored.getVar('--composer-manual-h'), '180px');
  assert.ok(restored.els.composerIsland.classList.contains('has-manual-height'));
  assert.equal(restored.els.promptInput.style._props.size, 0);
  const clamped = createBoot({ storage: { tailai_composer_h: '9999' } });
  assert.equal(clamped.getVar('--composer-manual-h'), '352px');

  // 真实几何回归：外层 .composer-island 高 148px、内部 #promptInput 高 34px。
  const geo = createBoot();
  const geoHandle = geo.doc.getElementById('composerResizer');
  const geoIsland = geo.els.composerIsland;
  const geoInput = geo.els.promptInput;
  geoIsland._rect = { width: 600, height: 148 };
  geoInput._rect = { width: 560, height: 34 };

  // 1) 纯点击（0px）不得写变量、加类或持久化
  geo.pointerDown(geoHandle, 100, 500);
  geo.pointerUp(geoHandle, 100, 500);
  assert.equal(geo.getVar('--composer-manual-h'), '');
  assert.equal(geoIsland.classList.contains('has-manual-height'), false);
  assert.equal(geo.localStorage.getItem('tailai_composer_h'), null);

  // 1b) 仅移动 1px 未达 2px 阈值同样不得生效
  geo.pointerDown(geoHandle, 100, 500);
  geo.pointerMove(geoHandle, 100, 499);
  assert.equal(geo.getVar('--composer-manual-h'), '');
  assert.equal(geoIsland.classList.contains('has-manual-height'), false);
  geo.pointerUp(geoHandle, 100, 499);
  assert.equal(geo.localStorage.getItem('tailai_composer_h'), null);

  // 2) 向上拖 4px：首帧应为 34 + 4 = 38px，绝不跳变为外层 148 + 4 = 152px
  geo.pointerDown(geoHandle, 100, 500);
  geo.pointerMove(geoHandle, 100, 496);
  assert.equal(geo.getVar('--composer-manual-h'), '38px');
  assert.notEqual(geo.getVar('--composer-manual-h'), '152px');
  assert.ok(geoIsland.classList.contains('has-manual-height'));
  geo.pointerUp(geoHandle, 100, 496);
  assert.equal(geo.localStorage.getItem('tailai_composer_h'), '38');
  geo.dblclick(geoHandle);
  assert.equal(geo.getVar('--composer-manual-h'), '');
  assert.equal(geo.localStorage.getItem('tailai_composer_h'), null);
}

async function testPreviewTree() {
  const env = createBoot();
  const { api, doc, localStorage, getVar, els } = env;
  const handle = () => els.sheetBody.querySelector('.preview-tree-resizer');

  assert.ok(handle());
  assert.equal(els.sheetBody.querySelectorAll('.preview-tree-resizer').length, 1);

  // 弹窗态：控制 --preview-tree-w / tailai_preview_tree_w，范围 [150, 460]
  env.pointerDown(handle(), 500, 100);
  env.pointerMove(handle(), 600, 100);
  assert.equal(getVar('--preview-tree-w'), '320px');
  env.pointerMove(handle(), 2000, 100);
  assert.equal(getVar('--preview-tree-w'), '460px');
  env.pointerMove(handle(), -2000, 100);
  assert.equal(getVar('--preview-tree-w'), '150px');
  env.pointerUp(handle(), -2000, 100);
  assert.equal(localStorage.getItem('tailai_preview_tree_w'), '150');
  assert.equal(getVar('--preview-tree-dock-w'), '');

  env.dblclick(handle());
  assert.equal(getVar('--preview-tree-w'), '');
  assert.equal(localStorage.getItem('tailai_preview_tree_w'), null);

  env.pressKey(handle(), 'ArrowRight');
  assert.equal(getVar('--preview-tree-w'), '236px');
  env.pressKey(handle(), 'ArrowRight', { shiftKey: true });
  assert.equal(getVar('--preview-tree-w'), '284px');
  env.pressKey(handle(), 'ArrowLeft');
  assert.equal(getVar('--preview-tree-w'), '268px');
  env.pressKey(handle(), 'Home');
  assert.equal(getVar('--preview-tree-w'), '');
  assert.equal(localStorage.getItem('tailai_preview_tree_w'), null);

  // Dock 停靠态：控制 --preview-tree-dock-w / tailai_preview_tree_dock_w，范围 [96, 280]
  doc.body.classList.add('is-right-dock-pinned');
  els.sheetOverlay.classList.add('is-dock-surface');
  env.pointerDown(handle(), 500, 100);
  env.pointerMove(handle(), 540, 100);
  assert.equal(getVar('--preview-tree-dock-w'), '260px');
  env.pointerMove(handle(), 2000, 100);
  assert.equal(getVar('--preview-tree-dock-w'), '280px');
  env.pointerMove(handle(), -2000, 100);
  assert.equal(getVar('--preview-tree-dock-w'), '96px');
  env.pointerUp(handle(), -2000, 100);
  assert.equal(localStorage.getItem('tailai_preview_tree_dock_w'), '96');
  assert.equal(getVar('--preview-tree-w'), '');
  env.dblclick(handle());
  assert.equal(getVar('--preview-tree-dock-w'), '');
  assert.equal(localStorage.getItem('tailai_preview_tree_dock_w'), null);
  doc.body.classList.remove('is-right-dock-pinned');
  els.sheetOverlay.classList.remove('is-dock-surface');

  // MutationObserver：重绘后自动挂载，严格判重不重复插入、不死循环
  const observerEntry = env.observers[0];
  assert.ok(observerEntry, '应创建 MutationObserver 监听 #sheetBody');
  const nextPreview = env.rebuildPreview(800, 200);
  await env.flushMutations(30);
  assert.equal(nextPreview.left.querySelectorAll('.preview-tree-resizer').length, 1);
  assert.equal(els.sheetBody.querySelectorAll('.preview-tree-resizer').length, 1);
  assert.equal(observerEntry.loopDetected, false);
  assert.equal(observerEntry.error, null);
  assert.ok(observerEntry.callbackCount >= 1 && observerEntry.callbackCount <= 4);

  const countAfterFirstRender = observerEntry.callbackCount;
  const leftChildrenBefore = nextPreview.left.children.length;
  // 已挂载手柄时，再触发其他 DOM 变化不应写入任何新手柄
  const dummy = doc.createElement('span');
  nextPreview.left.appendChild(dummy);
  await env.flushMutations(20);
  assert.equal(nextPreview.left.querySelectorAll('.preview-tree-resizer').length, 1);
  assert.equal(nextPreview.left.children.length, leftChildrenBefore + 1);
  assert.ok(observerEntry.callbackCount > countAfterFirstRender);
  assert.equal(observerEntry.loopDetected, false);

  // 再次整体重绘，应只插入一个新柄，重复 init 也不重复
  const nextPreview2 = env.rebuildPreview(1000, 220);
  await env.flushMutations(30);
  assert.equal(nextPreview2.left.querySelectorAll('.preview-tree-resizer').length, 1);
  api.init();
  assert.equal(nextPreview2.left.querySelectorAll('.preview-tree-resizer').length, 1);
  assert.equal(observerEntry.loopDetected, false);
  assert.equal(observerEntry.error, null);

  // 持久化恢复：弹窗态与 Dock 态分别使用各自 key
  const restoredModal = createBoot({ storage: { tailai_preview_tree_w: '300' } });
  assert.equal(restoredModal.getVar('--preview-tree-w'), '300px');
  const restoredDock = createBoot({
    dock: true,
    storage: { tailai_preview_tree_dock_w: '200' },
  });
  assert.equal(restoredDock.getVar('--preview-tree-dock-w'), '200px');
}

async function testPty() {
  const env = createBoot();
  const { doc, localStorage, getVar, els, win } = env;
  const ptyR = doc.getElementById('ptyResizerR');
  const ptyB = doc.getElementById('ptyResizerB');
  const ptyBR = doc.getElementById('ptyResizerBR');
  const root = doc.documentElement;

  assert.equal(getVar('--pty-drawer-w'), '');
  assert.equal(getVar('--pty-drawer-h'), '');

  // 右侧手柄：居中 2x 缩放 + 60ms 节流 + refit/resize 联动
  env.pointerDown(ptyR, 800, 300);
  assert.ok(root.classList.contains('is-panel-resizing'));
  assert.ok(root.classList.contains('is-panel-resizing-x'));
  assert.ok(ptyR.classList.contains('is-resizing'));
  env.pointerMove(ptyR, 850, 300);
  assert.equal(getVar('--pty-drawer-w'), '900px');
  const refitAfterFirstMove = win.refitPtyCalls;
  const resizeAfterFirstMove = env.resizeEvents();
  assert.ok(refitAfterFirstMove >= 1);
  assert.ok(resizeAfterFirstMove >= 1);

  // 同一节流窗口内第二次移动：立即读取仍保持旧值
  env.pointerMove(ptyR, 900, 300);
  assert.equal(getVar('--pty-drawer-w'), '900px');
  await sleep(90);
  assert.equal(getVar('--pty-drawer-w'), '1000px');
  assert.ok(win.refitPtyCalls > refitAfterFirstMove);

  const refitBeforeUp = win.refitPtyCalls;
  const resizeBeforeUp = env.resizeEvents();
  env.pointerUp(ptyR, 900, 300);
  assert.equal(root.classList.contains('is-panel-resizing'), false);
  assert.equal(root.classList.contains('is-panel-resizing-x'), false);
  assert.equal(ptyR.classList.contains('is-resizing'), false);
  assert.deepEqual(JSON.parse(localStorage.getItem('tailai_pty_size')), { w: 1000, h: 600 });
  assert.ok(win.refitPtyCalls > refitBeforeUp);
  assert.ok(env.resizeEvents() > resizeBeforeUp);

  // 双击复位：清理宽高变量与 key，并触发 refit/resize
  env.dblclick(ptyR);
  assert.equal(getVar('--pty-drawer-w'), '');
  assert.equal(getVar('--pty-drawer-h'), '');
  assert.equal(localStorage.getItem('tailai_pty_size'), null);

  // 宽度上下限夹紧
  env.pointerDown(ptyR, 800, 300);
  env.pointerMove(ptyR, 2000, 300);
  assert.equal(getVar('--pty-drawer-w'), '1248px');
  env.pointerUp(ptyR, 2000, 300);
  env.dblclick(ptyR);

  env.pointerDown(ptyR, 800, 300);
  env.pointerMove(ptyR, -2000, 300);
  assert.equal(getVar('--pty-drawer-w'), '520px');
  env.pointerUp(ptyR, -2000, 300);
  env.dblclick(ptyR);

  // 底部手柄：纵向 2x 缩放与夹紧 [320, 768]
  env.pointerDown(ptyB, 300, 600);
  assert.ok(root.classList.contains('is-panel-resizing-y'));
  env.pointerMove(ptyB, 300, 650);
  assert.equal(getVar('--pty-drawer-h'), '700px');
  await sleep(90);
  env.pointerMove(ptyB, 300, 2000);
  assert.equal(getVar('--pty-drawer-h'), '768px');
  await sleep(90);
  env.pointerMove(ptyB, 300, -2000);
  assert.equal(getVar('--pty-drawer-h'), '320px');
  env.pointerUp(ptyB, 300, -2000);
  assert.deepEqual(JSON.parse(localStorage.getItem('tailai_pty_size')), { w: 800, h: 320 });
  env.dblclick(ptyB);

  // 右下角柄：双向 2x 缩放 + nwse 状态类
  env.pointerDown(ptyBR, 800, 600);
  assert.ok(root.classList.contains('is-panel-resizing-nwse'));
  env.pointerMove(ptyBR, 820, 590);
  assert.equal(getVar('--pty-drawer-w'), '840px');
  assert.equal(getVar('--pty-drawer-h'), '580px');
  env.pointerUp(ptyBR, 820, 590);
  assert.equal(root.classList.contains('is-panel-resizing-nwse'), false);
  assert.deepEqual(JSON.parse(localStorage.getItem('tailai_pty_size')), { w: 840, h: 580 });
  env.dblclick(ptyBR);
  assert.equal(getVar('--pty-drawer-w'), '');
  assert.equal(getVar('--pty-drawer-h'), '');
  assert.equal(localStorage.getItem('tailai_pty_size'), null);

  // 键盘微调
  env.pressKey(ptyR, 'ArrowRight');
  assert.equal(getVar('--pty-drawer-w'), '816px');
  env.pressKey(ptyR, 'ArrowRight', { shiftKey: true });
  assert.equal(getVar('--pty-drawer-w'), '864px');
  env.pressKey(ptyB, 'ArrowDown');
  assert.equal(getVar('--pty-drawer-h'), '616px');
  env.pressKey(ptyB, 'ArrowUp');
  assert.equal(getVar('--pty-drawer-h'), '600px');
  env.pressKey(ptyBR, 'ArrowRight');
  assert.equal(getVar('--pty-drawer-w'), '880px');
  env.pressKey(ptyBR, 'ArrowUp');
  assert.equal(getVar('--pty-drawer-h'), '584px');
  const refitBeforeHome = win.refitPtyCalls;
  env.pressKey(ptyR, 'Home');
  assert.equal(getVar('--pty-drawer-w'), '');
  assert.equal(getVar('--pty-drawer-h'), '');
  assert.equal(localStorage.getItem('tailai_pty_size'), null);
  assert.ok(win.refitPtyCalls > refitBeforeHome);

  // 持久化恢复与越界夹紧
  const restored = createBoot({ storage: { tailai_pty_size: JSON.stringify({ w: 900, h: 500 }) } });
  assert.equal(restored.getVar('--pty-drawer-w'), '900px');
  assert.equal(restored.getVar('--pty-drawer-h'), '500px');
  const clamped = createBoot({ storage: { tailai_pty_size: JSON.stringify({ w: 9999, h: 100 }) } });
  assert.equal(clamped.getVar('--pty-drawer-w'), '1248px');
  assert.equal(clamped.getVar('--pty-drawer-h'), '320px');

  // 指针捕获释放（确保 lostpointercapture / pointercancel 也会清理状态）
  env.pointerDown(ptyR, 800, 300);
  env.pointerMove(ptyR, 810, 300);
  env.pointerUp(ptyR, 810, 300, 'pointercancel');
  assert.equal(ptyR.classList.contains('is-resizing'), false);
  assert.equal(root.classList.contains('is-panel-resizing'), false);
  assert.ok(localStorage.getItem('tailai_pty_size'));
  void els;
}

function testResizeClampAll() {
  const env = createBoot({
    storage: {
      tailai_sidebar_w: '500',
      tailai_subagent_w: '900',
      tailai_overview_w: '620',
      tailai_right_dock_w: '600',
      tailai_composer_h: '340',
      tailai_preview_tree_w: '450',
      tailai_pty_size: JSON.stringify({ w: 1200, h: 740 }),
    },
  });
  const { win, getVar, localStorage } = env;
  assert.equal(getVar('--sidebar-w'), '500px');
  assert.equal(getVar('--subagent-pane-w'), '900px');
  assert.equal(getVar('--overview-drawer-w'), '620px');
  assert.equal(getVar('--right-dock-width'), '600px');
  assert.equal(getVar('--composer-manual-h'), '340px');
  assert.equal(getVar('--preview-tree-w'), '450px');
  assert.equal(getVar('--pty-drawer-w'), '1200px');
  assert.equal(getVar('--pty-drawer-h'), '740px');

  // 缩小视口 + 缩小预览面板，触发 resize 自动重新夹紧
  win.innerWidth = 700;
  win.innerHeight = 500;
  env.getPreview().board._rect.width = 400;
  env.dispatchResize();

  assert.equal(getVar('--sidebar-w'), '280px');       // max = max(260, min(520, 308, 280))
  assert.equal(getVar('--subagent-pane-w'), '580px'); // max = 700 - 120
  assert.equal(getVar('--overview-drawer-w'), '580px');
  assert.equal(getVar('--right-dock-width'), '340px'); // max = max(340, min(760, 364, 280))
  assert.equal(getVar('--composer-manual-h'), '220px'); // floor(500 * 0.44)
  assert.equal(getVar('--preview-tree-w'), '208px');    // floor(400 * 0.52)
  assert.equal(getVar('--pty-drawer-w'), '668px');      // 700 - 32
  assert.equal(getVar('--pty-drawer-h'), '468px');      // 500 - 32

  // 未手动改写的原始偏好仍保留在 storage，视口恢复后重新生效
  assert.equal(localStorage.getItem('tailai_sidebar_w'), '500');
  assert.equal(localStorage.getItem('tailai_pty_size'), JSON.stringify({ w: 1200, h: 740 }));

  win.innerWidth = 1280;
  win.innerHeight = 800;
  env.getPreview().board._rect.width = 1000;
  env.dispatchResize();
  assert.equal(getVar('--sidebar-w'), '500px');
  assert.equal(getVar('--subagent-pane-w'), '900px');
  assert.equal(getVar('--overview-drawer-w'), '620px');
  assert.equal(getVar('--right-dock-width'), '600px');
  assert.equal(getVar('--composer-manual-h'), '340px');
  assert.equal(getVar('--preview-tree-w'), '450px');
  assert.equal(getVar('--pty-drawer-w'), '1200px');
  assert.equal(getVar('--pty-drawer-h'), '740px');
  assert.equal(env.els.promptInput.style._props.size, 0);
  assert.ok(env.els.composerIsland.classList.contains('has-manual-height'));
}

function testResetAll() {
  const env = createBoot({
    storage: {
      tailai_sidebar_w: '480',
      tailai_subagent_w: '700',
      tailai_overview_w: '500',
      tailai_right_dock_w: '550',
      tailai_composer_h: '200',
      tailai_preview_tree_w: '300',
      tailai_preview_tree_dock_w: '180',
      tailai_pty_size: JSON.stringify({ w: 900, h: 500 }),
    },
  });
  const { api, doc, localStorage, getVar, els, win } = env;
  let inputEvents = 0;
  els.promptInput.addEventListener('input', () => { inputEvents++; });
  const refitBefore = win.refitPtyCalls;
  const resizeBefore = env.resizeEvents();
  const handleCountBefore = doc.querySelectorAll('.panel-resizer').length;

  api.resetAll();

  Object.values({
    sidebar: '--sidebar-w',
    subagent: '--subagent-pane-w',
    overview: '--overview-drawer-w',
    rightDock: '--right-dock-width',
    composer: '--composer-manual-h',
    preview: '--preview-tree-w',
    previewDock: '--preview-tree-dock-w',
    ptyW: '--pty-drawer-w',
    ptyH: '--pty-drawer-h',
  }).forEach(name => assert.equal(getVar(name), '', name));

  [
    'tailai_sidebar_w', 'tailai_subagent_w', 'tailai_overview_w', 'tailai_right_dock_w',
    'tailai_composer_h', 'tailai_preview_tree_w', 'tailai_preview_tree_dock_w', 'tailai_pty_size',
  ].forEach(key => assert.equal(localStorage.getItem(key), null, key));

  assert.equal(els.composerIsland.classList.contains('has-manual-height'), false);
  assert.equal(els.promptInput.style._props.size, 0);
  assert.ok(inputEvents >= 1);
  assert.ok(win.refitPtyCalls > refitBefore);
  assert.ok(env.resizeEvents() > resizeBefore);
  assert.equal(doc.querySelectorAll('.panel-resizer').length, handleCountBefore);
}

function testSsrAndAutoInit() {
  // 无 document 的 SSR / 纯 VM 环境：静默退出不抛错
  const ssrCtx = { window: {}, console };
  assert.doesNotThrow(() => {
    vm.runInNewContext(source, ssrCtx, { filename: '98_panel_resizers.js' });
  });
  assert.equal(typeof ssrCtx.window.TailAIPanelResizers.init, 'function');
  assert.equal(typeof ssrCtx.window.TailAIPanelResizers.resetAll, 'function');
  assert.equal(typeof ssrCtx.window.TailAIPanelResizers.clampAll, 'function');

  // readyState = loading 时等待 DOMContentLoaded 再幂等初始化
  const env = createBoot({ readyState: 'loading' });
  assert.equal(env.doc.getElementById('sidebarResizer'), null);
  env.doc.dispatchEvent(new FakeEvent('DOMContentLoaded'));
  assert.ok(env.doc.getElementById('sidebarResizer'));
  assert.ok(env.doc.getElementById('ptyResizerBR'));
  const sidebarHandle = env.doc.getElementById('sidebarResizer');
  env.doc.dispatchEvent(new FakeEvent('DOMContentLoaded'));
  env.api.init();
  assert.equal(env.doc.getElementById('sidebarResizer'), sidebarHandle);
  assert.equal(env.els.sidebar.querySelectorAll('#sidebarResizer').length, 1);
}

async function main() {
  testStructureAndIdempotency();
  testSidebar();
  testSubagentOverviewRightDock();
  testComposer();
  await testPreviewTree();
  await testPty();
  testResizeClampAll();
  testResetAll();
  testSsrAndAutoInit();
  console.log('panel_resizers_ui: 全部 6 类面板缩放、持久化、键盘、MutationObserver 与 refit 测试通过');
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
