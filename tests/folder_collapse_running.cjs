'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const app = fs.readFileSync(require.resolve('../static/app.js'), 'utf8');
const nodes = new Map(), storage = new Map();
function node(id) {
  if (!nodes.has(id)) nodes.set(id, {
    dataset: {}, style: { setProperty() {} }, innerHTML: '', listeners: new Map(),
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {}, getAttribute: () => null,
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
  });
  return nodes.get(id);
}

const list = node('threadList');
// 折叠目录没有会话子行，模拟增量渲染会读取和替换的目录头。
function collapsedGroup(html) {
  const match = html.match(/^\s*<div class="([^"]*\bis-collapsed\b[^"]*)">\s*(<div class="folder-head[^"]*" data-toggle-folder="([^"]+)"[\s\S]*?<\/div>)\s*(<div class="folder-children">\s*<\/div>)\s*<\/div>\s*$/);
  if (!match) return null;
  const [, className, header, key, children] = match;
  const group = {
    className,
    lastElementChild: { children: [] },
    nextElementSibling: null,
    matches() { return this.className.split(/\s+/).includes('has-active'); },
    querySelectorAll: () => [],
    get outerHTML() { return `<div class="${this.className}">${this.firstElementChild.outerHTML}${children}</div>`; },
  };
  group.firstElementChild = {
    dataset: { toggleFolder: key },
    outerHTML: header,
    parentElement: group,
    replaceWith(next) {
      next.parentElement = this.parentElement;
      this.parentElement.firstElementChild = next;
    },
  };
  return group;
}
let listMarkup = '', listGroup = null;
Object.defineProperties(list, {
  innerHTML: {
    get() { return listGroup?.outerHTML ?? listMarkup; },
    set(html) { listMarkup = html; listGroup = collapsedGroup(html); },
  },
  children: { get: () => listGroup ? [listGroup] : [] },
  firstElementChild: { get: () => listGroup },
});
list.querySelectorAll = selector => selector === ':scope > .folder-group > .folder-head' && listGroup
  ? [listGroup.firstElementChild] : [];
node('modelPopover').hidden = true;
const document = Object.assign(node('document'), {
  getElementById: node, body: node('body'), documentElement: node('html'), visibilityState: 'visible',
  createElement(tag) {
    assert.equal(tag, 'template');
    return {
      content: { firstElementChild: null },
      set innerHTML(html) {
        this.content.firstElementChild = collapsedGroup(html);
        assert.ok(this.content.firstElementChild, '增量模板应包含折叠目录');
      },
    };
  },
});
let pcSessions, pendingSave, remotePrefs;
const ctx = {
  MutationObserver: class { observe() {} },
  document, navigator: {}, innerHeight: 800, window: { innerWidth: 1280, addEventListener() {} },
  requestAnimationFrame: () => 1,
  localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
  CSS: { escape: String }, setInterval: () => 1, clearInterval() {},
  setTimeout(fn) { pendingSave = fn; return 1; }, clearTimeout() {},
  async request(url, options) {
    if (url === '/api/ui-prefs') remotePrefs = JSON.parse(options.body);
    else if (url === '/api/pc/sessions?limit=150') return { sessions: pcSessions.map(item => ({ ...item })) };
    else throw Error('意外的接口请求 ' + url);
    return {};
  },
};
vm.runInNewContext(app.replace('  init();', `
  apiFetch = request;
  paintInbox = refreshInbox = refreshOverview = syncPcStatusUI = syncControlsUI = notifyInbox = renderStream = () => {};
  bindEvents();
  Object.assign(globalThis, {state, renderThreads, applyThreadEvent, refreshPcSessions});
`), ctx);
const { state } = ctx;
state.uiPrefs.sidebar_mode = 'folders';

// 每个场景只渲染一个目录，从实际组头读取点击目标，检查子行是否被移除。
function folder(key, collapsed, active = true) {
  const match = list.innerHTML.match(/<div class="(folder-group[^"]*)">\s*<div class="folder-head[^"]*" data-toggle-folder="([^"]+)"[^>]*aria-expanded="(true|false)"[^>]*>([\s\S]*?)<\/div>/);
  assert.ok(match, '应渲染文件夹头');
  const [, classes, renderedKey, expanded, head] = match;
  assert.equal(renderedKey, key);
  assert.equal(expanded, String(!collapsed), key + ' 的展开状态');
  const flags = new Set(classes.split(/\s+/));
  assert.equal(flags.has('is-collapsed'), collapsed);
  assert.equal(flags.has('has-active'), collapsed && active);
  assert.equal(/data-(tid|pcsid)="/.test(list.innerHTML), !collapsed);
  return { flags, head, key: renderedKey };
}

async function click(header, expectedKeys) {
  const target = {
    dataset: { toggleFolder: header.key },
    getAttribute: name => name === 'data-toggle-folder' ? header.key : null,
    closest(selector) { return selector === '[data-toggle-folder]' ? this : null; },
  };
  for (const listener of list.listeners.get('click')) await listener({ target });
  assert.deepEqual(JSON.parse(storage.get('tailai_ui_prefs_v1')).collapsed_folders, expectedKeys);
  pendingSave();
  assert.deepEqual(remotePrefs.collapsed_folders, expectedKeys);
}

function activity(group, label, title) {
  assert.equal(group.flags.has('has-running'), Boolean(label));
  const badge = group.head.match(/<span class="folder-run-badge" title="([^"]+)"><i class="spin-ring"[^>]*><\/i>([^<]+)<\/span>/);
  if (label) {
    assert.ok(badge, '组头应同时显示转圈和文字');
    assert.equal(badge[2], label);
    assert.equal(badge[1], title);
  } else assert.doesNotMatch(group.head, /folder-run-badge|spin-ring/);
}

async function main() {
  const key = '/work';
  state.threads = ['a', 'b', 'c'].map(id => ({ id, title: id, workspace_dir: key + '/' }));
  state.activeThreadId = 'a';
  state.threads[2].unread_done = 1;
  ctx.renderThreads();
  await click(folder(key, false), [key]);
  const closed = () => folder(key, true);
  const update = (id, changes) => {
    const group = list.firstElementChild;
    assert.ok(group, '状态事件前应保留折叠目录');
    ctx.applyThreadEvent({ type: 'thread_state', thread: { id, ...changes } });
    assert.equal(list.firstElementChild, group, '状态事件应复用原有目录节点');
  };
  update('a', { running: true });
  activity(closed(), '运行中', '1 个对话正在运行');
  update('b', { running: true });
  activity(closed(), '运行中 2', '2 个对话正在运行');
  update('b', { running: true, compacting: true });
  activity(closed(), '运行中 2', '1 个对话正在运行，1 个对话正在压缩');
  update('a', { running: false });
  activity(closed(), '压缩中', '1 个对话正在压缩');
  state.compactingThreads.set('a', {});
  ctx.renderThreads();
  activity(closed(), '压缩中 2', '2 个对话正在压缩');
  update('a', { running: false, compacting: false });
  update('b', { running: false, compacting: false });
  activity(closed());
  assert.match(closed().head, /class="folder-unread-badge mono">✓ 1</);
  await click(closed(), []);
  folder(key, false);

  state.sideScope = 'pc';
  state.activeThreadId = null;
  state.activePcSessionId = 'local';
  for (const [path, pcKey] of [['C:\\work\\', 'pc:C:/work'], ['/', 'pc:/']]) {
    pcSessions = [{ id: 'local', title: '本机会话', workspace_dir: path, running: true, compacting: true }];
    state.compactingThreads.set('local', {});
    await ctx.refreshPcSessions();
    // 同名云端目录独立保存，新旧两种本机根目录键都应能一次展开。
    state.uiPrefs.collapsed_folders = path === '/' ? ['/', 'pc:', 'pc:/'] : ['/'];
    ctx.renderThreads();
    if (path === '/') await click(folder(pcKey, true), ['/']);
    await click(folder(pcKey, false), ['/', pcKey]);
    activity(folder(pcKey, true), '运行中', '1 个对话正在运行');
    pcSessions[0].running = false;
    await ctx.refreshPcSessions();
    activity(folder(pcKey, true));
    await click(folder(pcKey, true), ['/']);
    folder(pcKey, false);
  }
  console.log('云端、本机及根目录折叠、偏好持久化、运行与压缩徽章回归通过');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
