'use strict';
// 侧栏文件夹折叠契约：默认 10 条、必须保留项、脏偏好清理与展开/收起只走内存态。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PREFS_KEY = 'tailai_ui_prefs_v1';
const CLOUD_KEY = '/work';
const PC_KEY = 'pc:/work';

// 默认跑打包产物 app.js；USE_SRC_BUNDLE=1 时按文件名顺序拼接 static/src 全部分片。
function loadAppSource() {
  if (process.env.USE_SRC_BUNDLE === '1') {
    const dir = path.join(__dirname, '..', 'static', 'src');
    const parts = fs.readdirSync(dir)
      .filter(name => name.endsWith('.js'))
      .sort()
      .map(name => fs.readFileSync(path.join(dir, name), 'utf8'));
    return "(() => {\n  'use strict';\n" + parts.join('') + "})();\n";
  }
  return fs.readFileSync(path.join(__dirname, '..', 'static', 'app.js'), 'utf8');
}

const nodes = new Map(), storage = new Map();
function node(id) {
  if (!nodes.has(id)) nodes.set(id, {
    dataset: {}, style: { setProperty() {}, removeProperty() {} }, innerHTML: '', listeners: new Map(),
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
node('modelPopover').hidden = true;
const document = Object.assign(node('document'), {
  getElementById: node, body: node('body'), documentElement: node('html'), visibilityState: 'visible',
});
let requestCount = 0, pendingSave;
const ctx = {
  MutationObserver: class { observe() {} },
  document, navigator: {}, innerWidth: 1280, innerHeight: 800, window: { innerWidth: 1280, addEventListener() {} },
  requestAnimationFrame: () => 1,
  localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
  CSS: { escape: String }, setInterval: () => 1, clearInterval() {},
  setTimeout(fn) { pendingSave = fn; return 1; }, clearTimeout() {},
  async request() { requestCount += 1; return {}; },
};

// 预置旧版本残留：展开态曾被持久化，启动时应自动清空，而不是让文件夹默认全展开。
storage.set(PREFS_KEY, JSON.stringify({ sidebar_expanded_folders: [CLOUD_KEY, '/legacy'] }));

vm.runInNewContext(loadAppSource().replace('  init();', `
  apiFetch = request;
  paintInbox = refreshInbox = refreshOverview = syncPcStatusUI = syncControlsUI = notifyInbox = renderStream = () => {};
  bindEvents();
  Object.assign(globalThis, {state, renderThreads});
`), ctx);
const { state } = ctx;

const prefs = () => JSON.parse(storage.get(PREFS_KEY) || '{}');
const expandedPrefs = () => prefs().sidebar_expanded_folders;
const cloudIds = () => [...list.innerHTML.matchAll(/data-tid="([^"]+)"/g)].map(m => m[1]);
const pcIds = () => [...list.innerHTML.matchAll(/data-pcsid="([^"]+)"/g)].map(m => m[1]);
const escapeRe = text => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 只从真实渲染出来的 HTML 里找按钮，避免测试对着空气点击。
function findBtn(key) {
  const re = new RegExp(`<button\\b[^>]*\\bdata-expand-folder="${escapeRe(key)}"[^>]*>([\\s\\S]*?)</button>`);
  const matched = re.exec(list.innerHTML);
  if (!matched) return null;
  const raw = matched[0];
  return {
    raw,
    cls: (/\bclass="([^"]*)"/.exec(raw) || [])[1] || '',
    expanded: (/\baria-expanded="([^"]*)"/.exec(raw) || [])[1] || '',
    text: matched[1].trim(),
  };
}

async function clickExpand(key) {
  const btn = findBtn(key);
  assert.ok(btn, `点击前必须存在真实按钮：${key}`);
  assert.ok(btn.raw.includes(`data-expand-folder="${key}"`), '按钮必须带真实 data-expand-folder');
  const target = {
    dataset: { expandFolder: key },
    getAttribute: name => name === 'data-expand-folder' ? key : null,
    closest(selector) { return selector === '[data-expand-folder]' ? this : null; },
  };
  for (const listener of list.listeners.get('click') || []) await listener({ target, stopPropagation() {} });
}

const noCollapse = btn => !btn.cls.split(/\s+/).includes('is-collapse');
const makeThreads = count => Array.from({ length: count }, (_, i) => ({
  id: 't' + (count - 1 - i), title: '会话' + i, workspace_dir: CLOUD_KEY + '/', updated_at: 1000 - i,
}));

async function main() {
  // a) 首次渲染：旧残留脏数据被清空，14 条普通会话只露出最近 10 条。
  state.threads = makeThreads(14);
  state.activeThreadId = null;
  ctx.renderThreads();
  assert.equal(cloudIds().length, 10, '默认只渲染 10 条');
  assert.deepEqual(cloudIds().slice(0, 2), ['t13', 't12'], '最新会话排在最前');
  const firstBtn = findBtn(CLOUD_KEY);
  assert.ok(firstBtn, '超出部分应出现展开按钮');
  assert.equal(firstBtn.text, '还有 4 条 · 展开');
  assert.equal(firstBtn.expanded, 'false');
  assert.ok(noCollapse(firstBtn), '展开态按钮不带 is-collapse');
  assert.deepEqual(expandedPrefs(), [], '旧残留展开态已被自动清空');
  assert.equal(requestCount, 0, '首屏渲染不触发远端请求');

  // b) 运行中、未读、置顶、当前会话都必须保留可见。
  state.threads[13].running = true;   // t0：运行中
  state.threads[12].unread_done = 1;  // t1：未读
  state.threads[5].pinned = 1;        // t8：置顶
  state.activeThreadId = 't2';        // t2：当前会话
  ctx.renderThreads();
  for (const id of ['t0', 't1', 't8', 't2']) assert.ok(cloudIds().includes(id), `${id} 必须可见`);
  assert.equal(cloudIds().length, 13, '10 条 + 3 条必须保留项');
  assert.equal(findBtn(CLOUD_KEY).text, '还有 1 条 · 展开');

  state.activeThreadId = null;
  ctx.renderThreads();
  assert.equal(cloudIds().length, 12, '清空当前会话后只剩运行中与未读两条保留项');
  assert.equal(findBtn(CLOUD_KEY).text, '还有 2 条 · 展开');

  // c) 点真实按钮展开：全量渲染，按钮变成可点的收起态，仍不写偏好、不发请求。
  await clickExpand(CLOUD_KEY);
  assert.equal(cloudIds().length, 14, '展开后渲染全部会话');
  const collapseBtn = findBtn(CLOUD_KEY);
  assert.ok(collapseBtn, '展开后应出现真实收起按钮');
  assert.equal(collapseBtn.text, '收起其余 2 条');
  assert.equal(collapseBtn.expanded, 'true');
  assert.ok(collapseBtn.cls.split(/\s+/).includes('is-collapse'), '收起态按钮带 is-collapse');
  assert.deepEqual(expandedPrefs(), [], '展开态只存内存，不写本地偏好');
  assert.equal(requestCount, 0, '展开不触发远端请求');

  // d) 再点真实收起按钮：回到 12 条，按钮恢复展开文案。
  await clickExpand(CLOUD_KEY);
  assert.equal(cloudIds().length, 12, '再次点击收起');
  const backBtn = findBtn(CLOUD_KEY);
  assert.equal(backBtn.text, '还有 2 条 · 展开');
  assert.equal(backBtn.expanded, 'false');
  assert.ok(noCollapse(backBtn), '收起后按钮不再带 is-collapse');
  assert.equal(requestCount, 0, '收起不触发远端请求');

  // e) 边界：不超过 10 条时不截断、不出现按钮。
  state.threads = makeThreads(5);
  ctx.renderThreads();
  assert.equal(cloudIds().length, 5);
  assert.equal(findBtn(CLOUD_KEY), null, '5 条时没有展开按钮');

  // e) 边界：后两条全为运行中/未读时 collapsible 为 0，即便处于展开态也不出现按钮。
  state.threads = makeThreads(12);
  ctx.renderThreads();
  assert.equal(findBtn(CLOUD_KEY).text, '还有 2 条 · 展开');
  await clickExpand(CLOUD_KEY);
  assert.equal(findBtn(CLOUD_KEY).text, '收起其余 2 条');
  state.threads[10].unread_done = 1;  // t1
  state.threads[11].running = true;   // t0
  ctx.renderThreads();
  assert.equal(cloudIds().length, 12, '必须保留项覆盖全部超出项');
  assert.equal(findBtn(CLOUD_KEY), null, '没有可折叠内容时不出现按钮');
  // 还原标记后仍保持展开，证明确实是「展开态下也不出按钮」。
  state.threads[10].unread_done = 0;
  state.threads[11].running = false;
  ctx.renderThreads();
  assert.equal(findBtn(CLOUD_KEY).text, '收起其余 2 条', '展开态仍然保留');
  await clickExpand(CLOUD_KEY);

  // f) 本机会话作用域：同目录 13 条，同样默认 10 条 + 展开/收起。
  state.sideScope = 'pc';
  state.pcSessions = Array.from({ length: 13 }, (_, i) => ({
    id: 'p' + (12 - i), title: '本机会话' + i, workspace_dir: CLOUD_KEY + '/', updated_at: 2000 - i,
  }));
  ctx.renderThreads();
  assert.equal(pcIds().length, 10, '本机会话默认只渲染 10 条');
  assert.deepEqual(pcIds().slice(0, 2), ['p12', 'p11'], '最新的本机会话排在最前');
  assert.equal(findBtn(PC_KEY).text, '还有 3 条 · 展开');
  await clickExpand(PC_KEY);
  assert.equal(pcIds().length, 13, '展开后渲染全部本机会话');
  assert.equal(findBtn(PC_KEY).text, '收起其余 3 条');
  await clickExpand(PC_KEY);
  assert.equal(pcIds().length, 10, '收起后回到 10 条');
  assert.equal(findBtn(PC_KEY).text, '还有 3 条 · 展开');
  assert.equal(requestCount, 0, '全程不触发远端请求');

  // g) 手动待确认位于默认 10 条之外时也必须保留，不能被折叠藏起。
  const manualKey = '/manual-work';
  state.sideScope = 'cloud';
  state.activeThreadId = null;
  state.threads = makeThreads(14).map(item => ({ ...item, workspace_dir: manualKey + '/' }));
  Object.assign(state.threads[13], { inbox_manual: true, last_status: 'cancelled', unread_done: 0, updated_at: 1 });
  ctx.renderThreads();
  assert.ok(cloudIds().includes('t0'), '折叠区间内的手动待确认会话必须可见');
  assert.equal(cloudIds().length, 11, '最近 10 条加 1 条手动待确认保留项');
  assert.equal(findBtn(manualKey).text, '还有 3 条 · 展开');
  assert.match(list.innerHTML, /class="thread-del is-manual-confirm" data-manual-confirm="t0"/, '手动待确认按钮应呈激活态');
  assert.match(list.innerHTML, /data-manual-confirm="t0" aria-label="取消待确认"/);
  state.threads[13].inbox_manual = false;
  ctx.renderThreads();
  assert.equal(cloudIds().length, 10, '取消手动待确认后恢复默认 10 条');
  assert.equal(cloudIds().includes('t0'), false);
  assert.doesNotMatch(list.innerHTML, /class="thread-del is-manual-confirm" data-manual-confirm="t0"/);

  console.log('侧栏文件夹 10 条上限、保留项、手动待确认免折叠、脏数据清理与展开收起契约通过');
}

main().catch(err => { console.error(err); process.exitCode = 1; });
