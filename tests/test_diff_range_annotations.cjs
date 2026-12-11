'use strict';

/**
 * tests/test_diff_range_annotations.cjs
 * 85_diff_annotations.js 多行范围批注与「本轮改动」筛选条的验收测试。
 * 使用 node:vm 加载源码，并内置一个只实现本模块所需能力的最小 DOM，覆盖：
 * - 源码语法（node --check）与禁用 backdrop-filter 的约束；
 * - 单行 / 多行范围（含倒序 L56->L42 归一化）批注汇总文本格式；
 * - Shift+点击与拖选圈选交互、lineRangeText / selectedLines 字段；
 * - mountTurnFilterBar 幂等渲染、计数显示与模式切换回调。
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SRC = path.join(__dirname, '../static/src/85_diff_annotations.js');
const SOURCE = fs.readFileSync(SRC, 'utf8');

// ---------- 极小 DOM 实现 ----------

class FakeClassList {
  constructor(owner) {
    this.owner = owner;
    this.set = new Set();
  }

  add() {
    for (const name of arguments) if (name) this.set.add(name);
    this.sync();
  }

  remove() {
    for (const name of arguments) this.set.delete(name);
    this.sync();
  }

  contains(name) {
    return this.set.has(name);
  }

  toggle(name, force) {
    const on = force === undefined ? !this.set.has(name) : Boolean(force);
    if (on) this.set.add(name);
    else this.set.delete(name);
    this.sync();
    return on;
  }

  sync() {
    this.owner._className = Array.from(this.set).join(' ');
  }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.nodeType = 1;
    this.parentNode = null;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.id = '';
    this._className = '';
    this._text = '';
    this._listeners = new Map();
    this.classList = new FakeClassList(this);
  }

  get className() {
    return this._className;
  }

  set className(value) {
    this._className = String(value || '');
    this.classList.set = new Set(this._className.split(/\s+/).filter(Boolean));
  }

  get textContent() {
    if (this.children.length) return this._text + this.children.map(child => child.textContent).join('');
    return this._text;
  }

  set textContent(value) {
    this.children = [];
    this._text = String(value == null ? '' : value);
  }

  get firstChild() {
    return this.children[0] || null;
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const list = this.parentNode.children;
    const index = list.indexOf(this);
    return index >= 0 ? list[index + 1] || null : null;
  }

  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  append() {
    for (const node of arguments) this.appendChild(node);
  }

  insertBefore(node, ref) {
    if (!ref) return this.appendChild(node);
    if (node.parentNode) node.parentNode.removeChild(node);
    const index = this.children.indexOf(ref);
    node.parentNode = this;
    this.children.splice(index < 0 ? this.children.length : index, 0, node);
    return node;
  }

  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) {
      this.children.splice(index, 1);
      node.parentNode = null;
    }
    return node;
  }

  replaceChildren() {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this._text = '';
    for (const node of arguments) this.appendChild(node);
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  setAttribute(name, value) {
    this[name] = value;
    if (name === 'id') this.id = value;
  }

  getAttribute(name) {
    return this[name];
  }

  matches(selector) {
    return String(selector || '').split(',').some(raw => {
      const part = raw.trim();
      if (!part) return false;
      if (part.charAt(0) === '.') {
        return part.slice(1).split('.').every(name => this.classList.contains(name));
      }
      if (part.charAt(0) === '#') return this.id === part.slice(1);
      return this.tagName === part.toUpperCase();
    });
  }

  closest(selector) {
    let node = this;
    while (node && node.nodeType === 1) {
      if (node.matches(selector)) return node;
      node = node.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const found = [];
    const walk = node => {
      for (const child of node.children) {
        if (child.matches(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  addEventListener(type, listener) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(listener);
  }

  dispatchEvent(event) {
    event.target = event.target || this;
    let node = this;
    while (node) {
      event.currentTarget = node;
      const listeners = node._listeners.get(event.type) || [];
      for (const listener of listeners.slice()) listener.call(node, event);
      if (event.cancelBubble) break;
      node = node.parentNode;
    }
    return !event.defaultPrevented;
  }

  click() {
    return this.dispatchEvent(makeEvent('click'));
  }

  focus() {
    this.focused = true;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
}

function makeEvent(type, props) {
  return Object.assign({
    type,
    target: null,
    currentTarget: null,
    defaultPrevented: false,
    cancelBubble: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.cancelBubble = true; },
    stopImmediatePropagation() { this.cancelBubble = true; }
  }, props || {});
}

class FakeDocument {
  constructor() {
    this.documentElement = new FakeElement('html');
    this.head = new FakeElement('head');
    this.body = new FakeElement('body');
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = null;
  }

  createElement(tag) {
    const node = new FakeElement(tag);
    node.ownerDocument = this;
    return node;
  }

  getElementById(id) {
    return this.documentElement.querySelector('#' + id);
  }

  querySelectorAll(selector) {
    return this.documentElement.querySelectorAll(selector);
  }

  querySelector(selector) {
    return this.documentElement.querySelector(selector);
  }
}

// ---------- 加载模块 ----------

function boot() {
  const document = new FakeDocument();
  const window = {
    document,
    innerWidth: 390,
    innerHeight: 844,
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout
  };
  window.window = window;
  const sandbox = {
    window,
    document,
    console: window.console,
    setTimeout,
    clearTimeout,
    Date,
    Map,
    WeakMap,
    Set,
    JSON,
    Math,
    String,
    Number,
    Boolean,
    Array,
    Object,
    RegExp,
    Error
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: '85_diff_annotations.js' });
  return { window, document, sandbox, D: window.DiffAnnotations };
}

function line(text, cls) {
  return { text, cls: cls || '' };
}

function buildPane(document, lines, file) {
  const pane = document.createElement('section');
  pane.id = 'diffPane';
  const card = document.createElement('details');
  card.className = 'diff-file-card';
  card.dataset.diffFile = file || 'static/src/demo.js';
  const summary = document.createElement('summary');
  summary.textContent = (file || 'static/src/demo.js') + ' +4 -2';
  card.appendChild(summary);
  const pre = document.createElement('pre');
  pre.className = 'wb-diff';
  for (const item of lines) {
    const code = document.createElement('code');
    code.className = item.cls;
    code.textContent = item.text;
    pre.appendChild(code);
  }
  card.appendChild(pre);
  pane.appendChild(card);
  return { pane, card, pre };
}

function rowsOf(pre) {
  return pre.children.filter(node => node.tagName === 'CODE' && node.dataset.daKey);
}

function fire(node, type, props) {
  const event = makeEvent(type, props);
  node.dispatchEvent(event);
  return event;
}

function actionButton(root, action) {
  return root.querySelectorAll('.da-action').find(button => button.dataset.daAct === action) || null;
}

// ---------- 语法与约束 ----------

test('源码通过 node --check，且不使用 backdrop-filter，导出面完整', () => {
  const check = spawnSync(process.execPath, ['--check', SRC], { encoding: 'utf8' });
  assert.equal(check.status, 0, 'node --check 失败：' + (check.stderr || ''));

  // 严禁 backdrop-filter（大小写均不允许）。
  assert.doesNotMatch(SOURCE, /backdrop-filter/i);

  const { D } = boot();
  // 既有公开方法保持不变。
  assert.equal(typeof D.enhanceDiffPane, 'function');
  assert.equal(typeof D.formatAnnotationsMarkdown, 'function');
  assert.equal(typeof D.getAnnotations, 'function');
  assert.equal(typeof D.clearAnnotations, 'function');
  // 新增导出。
  assert.equal(typeof D.normalizeLineRange, 'function');
  assert.equal(typeof D.buildLineRangeText, 'function');
  assert.equal(typeof D.mountTurnFilterBar, 'function');
});

// ---------- 范围规范化 ----------

test('normalizeLineRange / buildLineRangeText：倒序 Shift+点击自动归一化', () => {
  const { D } = boot();
  const forward = D.normalizeLineRange(42, 56);
  assert.equal(forward.start, 42);
  assert.equal(forward.end, 56);
  // 倒序：从 L56 Shift+点击回 L42，归一化为 L42-L56。
  const reversed = D.normalizeLineRange(56, 42);
  assert.equal(reversed.start, 42);
  assert.equal(reversed.end, 56);
  const padded = D.normalizeLineRange('7', '9');
  assert.equal(padded.start, 7);
  assert.equal(padded.end, 9);
  // 缺省末行退化为单行。
  const degenerate = D.normalizeLineRange(42, 0);
  assert.equal(degenerate.start, 42);
  assert.equal(degenerate.end, 42);
  assert.equal(D.normalizeLineRange(0, 42), null);
  assert.equal(D.normalizeLineRange(-3, 5), null);

  assert.equal(D.buildLineRangeText(42, 56), 'L42-L56');
  assert.equal(D.buildLineRangeText(56, 42), 'L42-L56');
  assert.equal(D.buildLineRangeText(42, 42), 'L42');
  assert.equal(D.buildLineRangeText(42, 0), 'L42');
  assert.equal(D.buildLineRangeText(0, 42), '');
});

// ---------- 汇总文本格式 ----------

test('formatAnnotationsMarkdown：单行 file:L42、范围 file:Lstart-Lend、倒序归一化与多行摘录', () => {
  const { D } = boot();
  assert.equal(D.formatAnnotationsMarkdown([]), '');

  const markdown = D.formatAnnotationsMarkdown([
    { file: 'src/b.py', startLine: 56, endLine: 42, side: 'new', comment: '循环拆开', selectedLines: 'for x in y:\n    foo()\n    bar()' },
    { file: 'src/a.py', line: 12, newLine: 12, side: 'new', code: '+const a = 1;', comment: '改用 let' }
  ]);

  // 旧标题格式保持兼容。
  assert.match(markdown, /代码批注汇总（2 条）/);
  assert.match(markdown, /第 12 行（新行）/);
  assert.match(markdown, /第 42-56 行/);

  // 单行定位 file:L42。
  assert.match(markdown, /src\/a\.py:L12/);
  // 倒序输入（startLine 56 → endLine 42）归一化为 file:L42-L56。
  assert.match(markdown, /src\/b\.py:L42-L56/);
  assert.match(markdown, /（共 15 行）/);
  // 多行代码摘录与修改意见。
  assert.match(markdown, /for x in y:\n    foo\(\)\n    bar\(\)/);
  assert.match(markdown, /\*\*批注意见：\*\* 循环拆开/);
  assert.match(markdown, /改用 let/);
  // 多条批注按文件与行号有序汇总。
  assert.ok(markdown.indexOf('src/a.py:L12') < markdown.indexOf('src/b.py:L42-L56'), '应按文件有序');
});

// ---------- 拖选圈选 ----------

test('拖选圈选多行：pointerdown/pointerover/pointerup 弹出范围编辑器并保存', () => {
  const { document, D } = boot();
  const fixture = buildPane(document, [
    line('@@ -42,4 +42,6 @@', 'wb-hunk'),
    line(' context one'),
    line('-const old = 2;', 'wb-del'),
    line('+const new = 3;', 'wb-add'),
    line('+const extra = 4;', 'wb-add')
  ], 'src/app.py');
  D.enhanceDiffPane(fixture.pane, { scopeKey: 'range-drag' });
  const rows = rowsOf(fixture.pre);
  assert.equal(rows.length, 4);

  // 从第 2 行「+」按下，拖到第 4 行松开。
  const plus = rows[1].querySelector('.da-plus');
  fire(plus, 'pointerdown', { pointerType: 'mouse', button: 0, pointerId: 1, buttons: 1 });
  fire(rows[3], 'pointerover', { buttons: 1 });
  assert.ok(rows[1].classList.contains('is-range-selected'), '拖选过程应有临时选区态');
  assert.ok(rows[2].classList.contains('is-range-selected'));
  assert.ok(rows[3].classList.contains('is-range-selected'));
  assert.equal(rows[0].classList.contains('is-range-selected'), false);

  fire(rows[3], 'pointerup');
  const editor = fixture.pane.querySelector('.da-editor');
  assert.ok(editor, '松开后应在末行下方弹出范围批注编辑器');
  assert.equal(editor.dataset.daEditorRange, '1');
  assert.equal(editor.dataset.daEditorAnchor, rows[1].dataset.daKey);
  assert.equal(editor.dataset.daEditorEnd, rows[3].dataset.daKey);
  assert.match(editor.querySelector('.da-editor-title').textContent, /批注 L43–L44（共 3 行）/);

  editor.querySelector('.da-input').value = '这三行合并成一个函数';
  fire(editor.querySelector('.da-input'), 'keydown', { key: 'Enter', ctrlKey: true });

  const items = D.getAnnotations('range-drag');
  assert.equal(items.length, 1);
  const item = items[0];
  assert.equal(item.lineRangeText, 'L43-L44');
  assert.equal(item.startLine, 43);
  assert.equal(item.endLine, 44);
  assert.equal(item.endNewLine, 44);
  assert.equal(item.lineCount, 3);
  assert.equal(item.selectedLines, ['-const old = 2;', '+const new = 3;', '+const extra = 4;'].join('\n'));
  assert.equal(item.comment, '这三行合并成一个函数');

  // 保存后编辑器关闭、临时选区态清除、气泡与徽标出现。
  assert.equal(fixture.pane.querySelector('.da-editor'), null);
  assert.equal(fixture.pane.querySelector('.da-row.is-range-selected'), null);
  const bubble = fixture.pane.querySelector('.da-bubble');
  assert.ok(bubble);
  assert.match(bubble.querySelector('.da-range-badge').textContent, /L43-L44/);
  assert.match(bubble.querySelector('.da-bubble-title').textContent, /L43-L44 · 范围批注/);
});

// ---------- Shift+点击圈选 ----------

test('Shift+点击倒序圈选：先点 L23 再 Shift+点 L20，归一化为 L20-L23', () => {
  const { document, D } = boot();
  const fixture = buildPane(document, [
    line('@@ -10,2 +20,4 @@', 'wb-hunk'),
    line(' ctx a'),
    line(' ctx b'),
    line('+add c', 'wb-add'),
    line('+add d', 'wb-add')
  ], 'src/order.js');
  D.enhanceDiffPane(fixture.pane, { scopeKey: 'range-shift' });
  const rows = rowsOf(fixture.pre);
  assert.deepEqual(rows.map(row => Number(row.dataset.daNew)), [20, 21, 22, 23]);

  const ln0 = rows[0].querySelector('.da-ln');
  const ln3 = rows[3].querySelector('.da-ln');

  // 第一次点击行号：记录锚点（并按既有行为打开单行编辑器）。
  fire(ln3, 'click');
  assert.ok(fixture.pane.querySelector('.da-editor'), '行号普通点击仍应打开单行编辑器');

  // 倒序 Shift+点击：应关闭单行编辑器并弹出归一化后的范围编辑器。
  fire(ln0, 'click', { shiftKey: true });
  const editor = fixture.pane.querySelector('.da-editor');
  assert.ok(editor);
  assert.equal(editor.dataset.daEditorRange, '1');
  assert.match(editor.querySelector('.da-editor-title').textContent, /批注 L20–L23（共 4 行）/);
  assert.ok(rows.every(row => row.classList.contains('is-range-selected')), '编辑期间区间应保持高亮');

  editor.querySelector('.da-input').value = '整体重构这四行';
  fire(editor.querySelector('.da-input'), 'keydown', { key: 'Enter', ctrlKey: true });

  const item = D.getAnnotations('range-shift')[0];
  assert.equal(item.lineRangeText, 'L20-L23');
  assert.equal(item.startLine, 20);
  assert.equal(item.endLine, 23);
  assert.deepEqual(item.selectedLines.split('\n'), [' ctx a', ' ctx b', '+add c', '+add d']);

  // 保存后高亮清除。
  assert.equal(fixture.pane.querySelector('.da-row.is-range-selected'), null);

  // 气泡「编辑」还原范围编辑器并保留意见；「删除」可移除整条范围批注。
  const bubble = fixture.pane.querySelector('.da-bubble');
  fire(actionButton(bubble, 'edit'), 'click');
  const editor2 = fixture.pane.querySelector('.da-editor');
  assert.ok(editor2);
  assert.equal(editor2.dataset.daEditorRange, '1');
  assert.equal(editor2.querySelector('.da-input').value, '整体重构这四行');
  fire(actionButton(editor2, 'remove'), 'click');
  assert.equal(D.getAnnotations('range-shift').length, 0);
  assert.equal(fixture.pane.querySelector('.da-bubble'), null);
});

// ---------- 摘录截断 ----------

test('范围摘录最多保留前 16 行，lineCount 仍记录真实行数', () => {
  const { document, D } = boot();
  const lines = [line('@@ -1,0 +1,18 @@', 'wb-hunk')];
  for (let i = 1; i <= 18; i++) lines.push(line('+line ' + i, 'wb-add'));
  const fixture = buildPane(document, lines, 'src/big.js');
  D.enhanceDiffPane(fixture.pane, { scopeKey: 'range-truncate' });
  const rows = rowsOf(fixture.pre);
  assert.equal(rows.length, 18);

  fire(rows[0].querySelector('.da-plus'), 'pointerdown', { pointerType: 'mouse', button: 0, pointerId: 1, buttons: 1 });
  fire(rows[17], 'pointerover', { buttons: 1 });
  fire(rows[17], 'pointerup');
  const editor = fixture.pane.querySelector('.da-editor');
  assert.ok(editor);
  editor.querySelector('.da-input').value = '范围太大，重点看开头';
  fire(editor.querySelector('.da-input'), 'keydown', { key: 'Enter', ctrlKey: true });

  const item = D.getAnnotations('range-truncate')[0];
  assert.equal(item.lineRangeText, 'L1-L18');
  assert.equal(item.lineCount, 18);
  assert.equal(item.endLine, 18);
  const excerptLines = item.selectedLines.split('\n');
  assert.equal(excerptLines.length, 16, '摘录应截断为前 16 行');
  assert.equal(excerptLines[0], '+line 1');
  assert.equal(excerptLines[15], '+line 16');
});

// ---------- 单行回归 ----------

test('单行批注既有能力保持：点击「+」保存后 endLine 为 0，无范围字段', () => {
  const { document, D } = boot();
  const fixture = buildPane(document, [
    line('@@ -10,2 +10,3 @@', 'wb-hunk'),
    line(' const a = 1;'),
    line('+const b = 3;', 'wb-add')
  ], 'src/single.js');
  D.enhanceDiffPane(fixture.pane, { scopeKey: 'single-regress' });
  const rows = rowsOf(fixture.pre);

  fire(rows[1].querySelector('.da-plus'), 'click');
  const editor = fixture.pane.querySelector('.da-editor');
  assert.ok(editor);
  editor.querySelector('.da-input').value = '单行意见';
  fire(editor.querySelector('.da-input'), 'keydown', { key: 'Enter', ctrlKey: true });

  const items = D.getAnnotations('single-regress');
  assert.equal(items.length, 1);
  assert.equal(items[0].endLine, 0);
  assert.ok(!items[0].lineRangeText, '单行批注不应携带范围标签');
  assert.ok(!items[0].selectedLines, '单行批注不应携带多行摘录');
  assert.equal(items[0].comment, '单行意见');

  const markdown = D.formatAnnotationsMarkdown(items);
  assert.match(markdown, /src\/single\.js:L11/);
  assert.match(markdown, /第 11 行（新行）/);
});

// ---------- 筛选条 ----------

test('mountTurnFilterBar：幂等渲染、计数显示、切换回调与空状态提示', () => {
  const { document, D } = boot();
  const calls = [];
  const container = document.createElement('div');

  const bar = D.mountTurnFilterBar(container, {
    mode: 'all',
    turnFilesCount: 3,
    allFilesCount: 9,
    hasTurnData: true,
    onChange(next) { calls.push(next); }
  });
  assert.ok(bar);
  assert.equal(container.querySelectorAll('.da-turn-filter').length, 1, '首次挂载只插入一个筛选条');
  let tabs = bar.querySelectorAll('.da-turn-tab');
  assert.equal(tabs.length, 2);
  assert.match(tabs[0].textContent, /全部未提交 \(9\)/);
  assert.match(tabs[1].textContent, /仅看本轮改动 \(3\)/);
  assert.equal(tabs[0].classList.contains('is-on'), true);
  assert.equal(tabs[1].classList.contains('is-on'), false);

  // 幂等：重复挂载不新增节点，只原地更新模式与激活态。
  D.mountTurnFilterBar(container, {
    mode: 'turn',
    turnFilesCount: 3,
    allFilesCount: 9,
    hasTurnData: true,
    onChange(next) { calls.push(next); }
  });
  assert.equal(container.querySelectorAll('.da-turn-filter').length, 1, '重复挂载不得重复渲染');
  tabs = container.querySelector('.da-turn-filter').querySelectorAll('.da-turn-tab');
  assert.equal(tabs[0].classList.contains('is-on'), false);
  assert.equal(tabs[1].classList.contains('is-on'), true);
  assert.match(tabs[1].textContent, /仅看本轮改动 \(3\)/);

  // 点击「全部未提交」触发回调；重复点击当前模式不再触发。
  tabs[0].click();
  assert.deepEqual(calls, ['all']);
  tabs[0].click();
  assert.deepEqual(calls, ['all']);
  tabs[1].click();
  assert.deepEqual(calls, ['all', 'turn']);

  // 空状态：无本轮数据时保留计数并给出温和提示。
  D.mountTurnFilterBar(container, {
    mode: 'turn',
    turnFilesCount: 0,
    allFilesCount: 4,
    hasTurnData: false,
    onChange() {}
  });
  const note = container.querySelector('.da-turn-note');
  assert.ok(note, '空状态应展示提示');
  assert.ok(note.textContent.trim().length >= 8);
  tabs = container.querySelector('.da-turn-filter').querySelectorAll('.da-turn-tab');
  assert.match(tabs[0].textContent, /全部未提交 \(4\)/);
  assert.match(tabs[1].textContent, /仅看本轮改动/);

  // 恢复有数据状态后提示移除。
  D.mountTurnFilterBar(container, {
    mode: 'all',
    turnFilesCount: 2,
    allFilesCount: 4,
    hasTurnData: true,
    onChange() {}
  });
  assert.equal(container.querySelector('.da-turn-note'), null, '有数据后提示应移除');
  assert.equal(container.querySelectorAll('.da-turn-filter').length, 1);
});
