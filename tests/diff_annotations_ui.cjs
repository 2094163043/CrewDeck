'use strict';

/**
 * 85_diff_annotations.js 的轻量行为测试。
 * 使用 node:vm 加载源码，并内置一个只实现本模块所需能力的最小 DOM，
 * 覆盖行号解析、Markdown 组装、行内批注编辑 / 删除、汇总栏回调与 IME 保护。
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE = fs.readFileSync(path.join(__dirname, '../static/src/85_diff_annotations.js'), 'utf8');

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

  get previousSibling() {
    if (!this.parentNode) return null;
    const list = this.parentNode.children;
    const index = list.indexOf(this);
    return index > 0 ? list[index - 1] : null;
  }

  after(node) {
    if (!this.parentNode) return;
    const list = this.parentNode.children;
    const index = list.indexOf(this);
    if (index < 0) return;
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this.parentNode;
    list.splice(index + 1, 0, node);
  }

  replaceWith(node) {
    if (!this.parentNode) return;
    const parent = this.parentNode;
    const list = parent.children;
    const index = list.indexOf(this);
    if (index < 0) return;
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = parent;
    list[index] = node;
    this.parentNode = null;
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

  prepend(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.children.unshift(node);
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
        if (child.nodeType === 1 && child.matches(selector)) found.push(child);
        if (child.nodeType === 1) walk(child);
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

  createTextNode(text) {
    return {
      nodeType: 3,
      data: String(text == null ? '' : text),
      parentNode: null,
      get textContent() { return this.data; },
      set textContent(value) { this.data = String(value == null ? '' : value); }
    };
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

// ---------- 测试 ----------

test('formatAnnotationsMarkdown 输出路径、单行/范围、代码摘录与意见', () => {
  const { D } = boot();
  assert.equal(D.formatAnnotationsMarkdown([]), '');

  const markdown = D.formatAnnotationsMarkdown([
    { file: 'static/src/a.js', line: 12, newLine: 12, side: 'new', code: '+const a = 1;', comment: '改用 let' },
    { file: 'static/src/b.js', startLine: 20, endLine: 22, oldLine: 22, side: 'old', code: '-old();', comment: '删除前确认调用方' }
  ]);

  assert.match(markdown, /代码批注汇总（2 条）/);
  assert.match(markdown, /static\/src\/a\.js/);
  assert.match(markdown, /第 12 行（新行）/);
  assert.match(markdown, /static\/src\/b\.js/);
  assert.match(markdown, /第 20-22 行（旧行）/);
  assert.match(markdown, /```diff\n\+const a = 1;\n```/);
  assert.match(markdown, /\*\*批注意见：\*\* 改用 let/);
  assert.match(markdown, /删除前确认调用方/);
});

test('解析多 hunk 的新旧行号：上下文、新增、删除与无 hunk 兜底', () => {
  const { document, D } = boot();
  const fixture = buildPane(document, [
    line('@@ -10,4 +10,5 @@', 'wb-hunk'),
    line(' context a'),
    line('-old one', 'wb-del'),
    line('+new one', 'wb-add'),
    line('+new two', 'wb-add'),
    line(' context b'),
    line('@@ -40,2 +41,2 @@', 'wb-hunk'),
    line(' context c'),
    line('-old two', 'wb-del'),
    line('+new three', 'wb-add')
  ], 'static/src/demo.js');

  D.enhanceDiffPane(fixture.pane, { scopeKey: 'hunk-test' });
  const rows = rowsOf(fixture.pre);
  assert.equal(rows.length, 8);
  assert.deepEqual(rows.map(row => [row.dataset.daOld, row.dataset.daNew]), [
    ['10', '10'],
    ['11', ''],
    ['', '11'],
    ['', '12'],
    ['12', '13'],
    ['40', '41'],
    ['41', ''],
    ['', '42']
  ]);
  assert.equal(rows[0].classList.contains('wb-hunk'), false);
  assert.equal(fixture.pre.querySelectorAll('.da-meta').length, 2);

  const fallback = buildPane(document, [
    line('--- a/file.js'),
    line('+++ b/file.js'),
    line('+alpha', 'wb-add'),
    line('-beta', 'wb-del'),
    line(' gamma')
  ], 'static/src/fallback.js');
  D.enhanceDiffPane(fallback.pane, { scopeKey: 'fallback-test' });
  const fallbackRows = rowsOf(fallback.pre);
  assert.equal(fallbackRows.length, 3);
  assert.deepEqual(fallbackRows.map(row => [row.dataset.daOld, row.dataset.daNew]), [
    ['', '1'],
    ['1', ''],
    ['2', '2']
  ]);
  assert.ok(fallbackRows.every(row => row.dataset.daApprox === '1'));
});

test('点击行内展开编辑器，IME 组合回车不提交，保存后汇总栏与气泡同步', () => {
  const { document, D } = boot();
  const fixture = buildPane(document, [
    line('@@ -10,2 +10,3 @@', 'wb-hunk'),
    line(' const a = 1;'),
    line('-const b = 2;', 'wb-del'),
    line('+const b = 3;', 'wb-add'),
    line('+const c = 4;', 'wb-add')
  ], 'static/src/demo.js');

  D.enhanceDiffPane(fixture.pane, { scopeKey: 'review-1' });

  const style = document.getElementById('diff-annotations-style');
  assert.ok(style);
  assert.match(style.textContent, /\.da-input\{[^}]*font-size:13px/);
  assert.match(style.textContent, /@media \(pointer: coarse\)\{:root:not\(\.is-apple-touch\) \.da-input\{font-size:13\.5px\}\}/);
  assert.match(style.textContent, /:root\.is-apple-touch \.da-input\{font-size:16px !important\}/);
  for (const variable of ['--bg', '--surface', '--text', '--border', '--accent']) {
    assert.ok(style.textContent.includes('var(' + variable), variable);
  }
  assert.match(style.textContent, /\.da-summary\{[^}]*flex-wrap:wrap/);
  assert.match(style.textContent, /@media \(max-width:640px\)/);

  const summary = fixture.pane.querySelector('.da-summary');
  assert.ok(summary);
  assert.match(summary.querySelector('.da-summary-count').textContent, /点击代码行/);
  assert.equal(actionButton(summary, 'attach').disabled, true);
  assert.equal(actionButton(summary, 'clear').disabled, true);

  const rows = rowsOf(fixture.pre);
  const target = rows[2];
  assert.equal(target.dataset.daKind, 'add');
  assert.equal(target.dataset.daNew, '11');

  // 点击行号 / 代码区域即可打开编辑器。
  fire(target, 'click');
  let editor = fixture.pane.querySelector('.da-editor');
  assert.ok(editor);
  const input = editor.querySelector('.da-input');
  assert.ok(input);
  assert.equal(input.focused, true);

  input.value = '建议改成 let';
  fire(input, 'compositionstart');
  const ime1 = fire(input, 'keydown', { key: 'Enter', ctrlKey: true, isComposing: true });
  assert.equal(ime1.defaultPrevented, false);
  assert.ok(fixture.pane.querySelector('.da-editor'));
  const ime2 = fire(input, 'keydown', { key: 'Enter', ctrlKey: true, keyCode: 229 });
  assert.equal(ime2.defaultPrevented, false);
  assert.ok(fixture.pane.querySelector('.da-editor'));

  // 普通回车用于换行，同样不能被拦截。
  fire(input, 'compositionend');
  const plainEnter = fire(input, 'keydown', { key: 'Enter' });
  assert.equal(plainEnter.defaultPrevented, false);
  assert.ok(fixture.pane.querySelector('.da-editor'));

  const saved = fire(input, 'keydown', { key: 'Enter', metaKey: true });
  assert.equal(saved.defaultPrevented, true);
  assert.equal(fixture.pane.querySelector('.da-editor'), null);

  assert.equal(D.getAnnotations('review-1').length, 1);
  const item = D.getAnnotations('review-1')[0];
  assert.equal(item.file, 'static/src/demo.js');
  assert.equal(item.newLine, 11);
  assert.equal(item.comment, '建议改成 let');
  assert.equal(item.code, '+const b = 3;');

  assert.match(summary.querySelector('.da-summary-count').textContent, /已添 1 条代码批注/);
  assert.equal(actionButton(summary, 'attach').disabled, false);
  assert.equal(fixture.pane.querySelectorAll('.da-bubble').length, 1);
  assert.match(fixture.pane.querySelector('.da-bubble-title').textContent, /第 11 行/);

  // 编辑已保存的批注。
  fire(actionButton(fixture.pane.querySelector('.da-bubble'), 'edit'), 'click');
  editor = fixture.pane.querySelector('.da-editor');
  assert.ok(editor);
  const editInput = editor.querySelector('.da-input');
  assert.equal(editInput.value, '建议改成 let');
  editInput.value = '建议改成 const';
  fire(editInput, 'keydown', { key: 'Enter', ctrlKey: true });
  assert.equal(D.getAnnotations('review-1')[0].comment, '建议改成 const');
  assert.match(fixture.pane.querySelector('.da-bubble-text').textContent, /const/);

  // Esc 取消不会写入，也不会误删已保存内容。
  fire(rows[3], 'click');
  const cancelInput = fixture.pane.querySelector('.da-input');
  cancelInput.value = '不应该保存';
  fire(cancelInput, 'keydown', { key: 'Escape' });
  assert.equal(fixture.pane.querySelector('.da-editor'), null);
  assert.equal(D.getAnnotations('review-1').length, 1);

  // 再添加一条，验证多文件/多行连续批注与删除按钮。
  fire(target, 'click');
  fire(fixture.pane.querySelector('.da-input'), 'compositionstart');
  fire(fixture.pane.querySelector('.da-input'), 'compositionend');
  fixture.pane.querySelector('.da-input').value = '这里可以合并常量';
  fire(fixture.pane.querySelector('.da-input'), 'keydown', { key: 'Enter', metaKey: true });
  assert.equal(D.getAnnotations('review-1').length, 1, '同一行再次保存应更新而不是重复添加');

  fire(rows[3], 'click');
  fixture.pane.querySelector('.da-input').value = '补一个分号';
  fire(fixture.pane.querySelector('.da-input'), 'keydown', { key: 'Enter', ctrlKey: true });
  assert.equal(D.getAnnotations('review-1').length, 2);
  assert.match(summary.querySelector('.da-summary-count').textContent, /已添 2 条代码批注/);

  const bubbles = fixture.pane.querySelectorAll('.da-bubble');
  assert.equal(bubbles.length, 2);
  fire(actionButton(bubbles[0], 'delete'), 'click');
  assert.equal(D.getAnnotations('review-1').length, 1);
  assert.equal(fixture.pane.querySelectorAll('.da-bubble').length, 1);
});

test('汇总栏触发 onAttach / onSend，清空批注并同步其它同作用域面板', () => {
  const { document, D } = boot();
  const lines = [
    line('@@ -5,2 +5,3 @@', 'wb-hunk'),
    line(' const keep = true;'),
    line('+const added = 1;', 'wb-add'),
    line('+const another = 2;', 'wb-add')
  ];
  const fixture = buildPane(document, lines, 'static/src/attach.js');
  const attached = [];
  const sent = [];
  D.enhanceDiffPane(fixture.pane, {
    scopeKey: 'review-attach',
    onAttach(payload) { attached.push(payload); },
    onSend(text, payload) { sent.push({ text, payload }); }
  });

  const rows = rowsOf(fixture.pre);
  fire(rows[0], 'click');
  fixture.pane.querySelector('.da-input').value = '第一处意见';
  fire(fixture.pane.querySelector('.da-input'), 'keydown', { key: 'Enter', ctrlKey: true });
  fire(rows[1], 'click');
  fixture.pane.querySelector('.da-input').value = '第二处意见';
  fire(fixture.pane.querySelector('.da-input'), 'keydown', { key: 'Enter', ctrlKey: true });

  const summary = fixture.pane.querySelector('.da-summary');
  fire(actionButton(summary, 'attach'), 'click');
  assert.equal(attached.length, 1);
  assert.match(attached[0].markdown, /static\/src\/attach\.js/);
  assert.match(attached[0].markdown, /第 6 行/);
  assert.match(attached[0].markdown, /\+const added = 1;/);
  assert.match(attached[0].markdown, /第一处意见/);
  assert.equal(attached[0].items.length, 2);

  fire(actionButton(summary, 'send'), 'click');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, attached[0].markdown);

  // 同一作用域重新挂载（切换文件或重绘）后仍能恢复批注气泡。
  const second = buildPane(document, lines, 'static/src/attach.js');
  D.enhanceDiffPane(second.pane, { scopeKey: 'review-attach' });
  assert.match(second.pane.querySelector('.da-summary-count').textContent, /已添 2 条/);
  assert.equal(second.pane.querySelectorAll('.da-bubble').length, 2);

  // 汇总栏清空只影响当前作用域。
  D.enhanceDiffPane(fixture.pane, { scopeKey: 'other-scope' });
  D.clearAnnotations('review-attach');
  assert.equal(D.getAnnotations('review-attach').length, 0);
  assert.equal(fixture.pane.querySelectorAll('.da-bubble').length, 0);
  assert.equal(second.pane.querySelectorAll('.da-bubble').length, 0);
  assert.match(second.pane.querySelector('.da-summary-count').textContent, /点击代码行/);

  // 清空按钮等价于 clearAnnotations。
  fire(rows[0], 'click');
  fixture.pane.querySelector('.da-input').value = '临时意见';
  fire(fixture.pane.querySelector('.da-input'), 'keydown', { key: 'Enter', metaKey: true });
  assert.equal(D.getAnnotations('other-scope').length, 1);
  fire(actionButton(fixture.pane.querySelector('.da-summary'), 'clear'), 'click');
  assert.equal(D.getAnnotations('other-scope').length, 0);
});

test('点击 hunk 头不展开编辑器，汇总栏按钮空态禁用', () => {
  const { document, D } = boot();
  const fixture = buildPane(document, [
    line('@@ -1,1 +1,1 @@', 'wb-hunk'),
    line('+only line', 'wb-add')
  ], 'static/src/meta.js');
  D.enhanceDiffPane(fixture.pane, { scopeKey: 'meta-test' });

  fire(fixture.pre.children[0], 'click');
  assert.equal(fixture.pane.querySelector('.da-editor'), null);

  const summary = fixture.pane.querySelector('.da-summary');
  assert.equal(actionButton(summary, 'attach').disabled, true);
  assert.equal(actionButton(summary, 'send').disabled, true);
  assert.equal(actionButton(summary, 'clear').disabled, true);
});
