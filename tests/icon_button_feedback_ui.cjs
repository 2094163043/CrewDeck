'use strict';
// IconButtonFeedback 纯图标刷新反馈验收：不启动浏览器，使用可控时钟核对 1200ms 窗口。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../static/src/00_state_markdown.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const sourceDir = path.resolve(__dirname, '../static/src');
const files = fs.readdirSync(sourceDir).filter(name => name.endsWith('.js')).sort();
const bundle = files.map(name => fs.readFileSync(path.join(sourceDir, name), 'utf8')).join('\n');
const IDLE_HTML = '<span data-ic="refresh"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/></svg></span>';

function createClock() {
  let now = 1000000;
  let nextId = 1;
  const timers = new Map();
  class FakeDate extends Date {
    static now() { return now; }
  }
  return {
    Date: FakeDate,
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      timers.set(id, { fn, due: now + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    advance(ms, runTimers = true) {
      now += ms;
      if (!runTimers) return;
      while (true) {
        const entry = [...timers.entries()].filter(([, timer]) => timer.due <= now).sort((a, b) => a[1].due - b[1].due)[0];
        if (!entry) return;
        timers.delete(entry[0]);
        entry[1].fn();
      }
    },
    pending() { return timers.size; },
  };
}

function createButton({ html = IDLE_HTML, title = '刷新消息', ariaLabel = '刷新消息', disabled = false } = {}) {
  const attrs = new Map();
  const classes = new Set();
  const dataset = {};
  let markup = html;
  let animateCalls = 0;
  const slot = {
    innerHTML: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/></svg>',
    getAttribute: name => name === 'data-ic' ? 'refresh' : null,
    querySelector: selector => selector === 'svg' && slot.innerHTML.includes('<svg') ? {} : null,
  };
  const button = {
    dataset,
    disabled,
    isConnected: true,
    animate() { animateCalls++; },
    classList: {
      add(...names) { names.forEach(name => classes.add(name)); },
      remove(...names) { names.forEach(name => classes.delete(name)); },
      toggle(name, force) {
        const next = force === undefined ? !classes.has(name) : Boolean(force);
        if (next) classes.add(name); else classes.delete(name);
        return next;
      },
      contains(name) { return classes.has(name); },
    },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    setAttribute(name, value) { attrs.set(name, String(value)); },
    removeAttribute(name) { attrs.delete(name); },
    querySelectorAll(selector) {
      return selector === '[data-ic]' && markup.includes('data-ic="refresh"') ? [slot] : [];
    },
    querySelector(selector) {
      return selector === 'span[data-ic="refresh"]' && markup.includes('data-ic="refresh"') ? slot : null;
    },
  };
  Object.defineProperty(button, 'innerHTML', {
    get() { return markup; },
    set(value) { markup = String(value); },
  });
  Object.defineProperty(button, 'textContent', {
    get() { return ''; },
    set() { throw new Error('IconButtonFeedback 禁止向纯图标按钮写入 textContent'); },
  });
  if (title !== null) button.setAttribute('title', title);
  if (ariaLabel !== null) button.setAttribute('aria-label', ariaLabel);
  return {
    button,
    slot,
    animateCalls: () => animateCalls,
    classes,
  };
}

function assertNoText(markup, label) {
  assert.equal(markup.replace(/<[^>]*>/g, '').trim(), '', label + ' 不得包含文字节点');
}

function assertIdle(fixture, label) {
  const { button, slot } = fixture;
  assert.equal(button.classList.contains('is-refresh-done'), false, label + ' 不得保留绿勾态');
  assert.equal(button.classList.contains('is-spinning'), false, label + ' 不得保留旋转态');
  assert.equal(button.classList.contains('is-busy'), false, label + ' 不得保留忙碌态');
  assert.equal(button.getAttribute('aria-busy'), null, label + ' 不得保留 aria-busy');
  assert.equal(button.innerHTML, IDLE_HTML, label + ' 须恢复原 span[data-ic=refresh] 结构');
  assert.match(slot.innerHTML, /<svg[^>]*viewBox="0 0 24 24"/, label + ' 须恢复刷新 SVG 子结构');
  assertNoText(button.innerHTML, label);
}

function loadFeedback({ reduced = false } = {}) {
  const clock = createClock();
  const noop = () => {};
  const element = new Proxy({}, {
    get(target, key) {
      if (key === 'classList') return { toggle: noop, contains: () => false, add: noop, remove: noop };
      if (key === 'dataset') return {};
      if (key === 'style') return { setProperty: noop };
      if (key === 'children' || key === 'childNodes') return [];
      if (key === 'addEventListener' || key === 'removeEventListener') return noop;
      return element;
    },
    set() { return true; },
  });
  const document = new Proxy({}, {
    get(target, key) {
      if (key === 'documentElement') return element;
      if (key === 'readyState') return 'loading';
      if (key === 'querySelectorAll') return () => [];
      if (key === 'querySelector') return () => element;
      if (key === 'getElementById') return () => element;
      if (key === 'createElement' || key === 'createDocumentFragment') return () => element;
      if (key === 'addEventListener') return noop;
      return element;
    },
  });
  const storage = new Map();
  const context = {
    console,
    document,
    navigator: { userAgent: 'node', platform: 'Linux' },
    location: { protocol: 'http:', host: 'localhost', pathname: '/', search: '', hash: '' },
    history: { replaceState: noop, pushState: noop },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
    sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    setTimeout: () => 0,
    clearTimeout: noop,
    setInterval: () => 0,
    clearInterval: noop,
    requestAnimationFrame: () => 0,
    queueMicrotask: noop,
    cancelAnimationFrame: noop,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}), headers: { get: () => null } }),
    performance: { now: () => 0 },
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    WebSocket: class { close() {} },
    Event: class {},
    CustomEvent: class {},
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    btoa: value => Buffer.from(value, 'binary').toString('utf8'),
    crypto: require('node:crypto').webcrypto,
    matchMedia: query => ({ matches: reduced && query.includes('prefers-reduced-motion'), media: query }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    IntersectionObserver: class { observe() {} disconnect() {} },
  };
  context.window = context;
  context.globalThis = context;
  context.innerWidth = 1280;
  context.innerHeight = 800;
  vm.createContext(context);
  // 与现有前端契约测试一致：按文件名在内存拼接，跳过启动 init；装载后再切换可控时钟。
  vm.runInContext(bundle.replace('  init();', ''), context, { filename: 'static/src/bundle.js' });
  context.Date = clock.Date;
  context.setTimeout = clock.setTimeout;
  context.clearTimeout = clock.clearTimeout;
  const feedback = vm.runInContext('IconButtonFeedback', context);
  assert.ok(feedback, '00_state_markdown.js 须定义 IconButtonFeedback');
  assert.equal(context.IconButtonFeedback, feedback, '须挂载 globalThis.IconButtonFeedback');
  assert.equal(context.window.IconButtonFeedback, feedback, '须挂载 window.IconButtonFeedback');
  return { feedback, clock };
}

const api = loadFeedback().feedback;
for (const method of ['setBusy', 'setDone', 'setError', 'restore', 'sync', 'isDoneActive']) {
  assert.equal(typeof api[method], 'function', 'IconButtonFeedback.' + method + ' 须可用');
}

// busy -> done：固定 14x14、零文字、aria/title/disabled 与 CSS 类名契约。
{
  const { feedback, clock } = loadFeedback();
  const fixture = createButton();
  const { button } = fixture;
  assert.equal(feedback.setBusy(button, { key: 'engine:workbuddy' }), button);
  assert.equal(button.classList.contains('is-busy'), true);
  assert.equal(button.classList.contains('is-spinning'), true);
  assert.equal(button.classList.contains('is-refresh-done'), false);
  assert.equal(button.disabled, true);
  assert.equal(button.getAttribute('aria-busy'), 'true');
  assert.equal(button.getAttribute('title'), '刷新中…');
  assert.equal(button.getAttribute('aria-label'), '刷新中…');
  assert.match(button.innerHTML, /<svg[^>]*class="usage-refresh-ico is-spinning"[^>]*width="14"[^>]*height="14"/);
  assertNoText(button.innerHTML, 'busy');

  assert.equal(feedback.setDone(button, { key: 'engine:workbuddy' }), button);
  assert.equal(button.classList.contains('is-refresh-done'), true);
  assert.equal(button.classList.contains('is-spinning'), false);
  assert.equal(button.classList.contains('is-busy'), false);
  assert.equal(button.disabled, false);
  assert.equal(button.getAttribute('aria-busy'), null);
  assert.equal(button.getAttribute('title'), '已刷新');
  assert.equal(button.getAttribute('aria-label'), '已刷新');
  assert.match(button.innerHTML, /<svg[^>]*class="usage-refresh-ico usage-refresh-done-ico"[^>]*viewBox="0 0 16 16"[^>]*width="14"[^>]*height="14"/);
  assert.match(button.innerHTML, /<path d="M3\.5 8\.5 6\.5 11\.5 12\.5 5"\/>/);
  assertNoText(button.innerHTML, 'done');
  assert.equal(feedback.isDoneActive('engine:workbuddy'), true);
  assert.equal(feedback.isDoneActive(button), true);
  assert.equal(clock.pending(), 1, '完成态只允许存在一个 1200ms 定时器');

  // 同一节点重复 sync 不得取消定时器或延长窗口。
  clock.advance(300);
  assert.equal(feedback.sync(button, 'engine:workbuddy'), true);
  assert.equal(clock.pending(), 1);
  clock.advance(899);
  assert.equal(feedback.isDoneActive('engine:workbuddy'), true);
  clock.advance(1);
  assert.equal(feedback.isDoneActive('engine:workbuddy'), false);
  assert.equal(fixture.button.classList.contains('is-refresh-restoring'), true, '到期须命中 refresh-icon-restore 恢复类');
  assertIdle(fixture, '1200ms 自动恢复');
  assert.equal(button.getAttribute('title'), '刷新消息');
  assert.equal(button.getAttribute('aria-label'), '刷新消息');
  assert.equal(clock.pending(), 0);
}

// 重绘期保活：新 DOM 节点读取同一 key/到期时间，不因 sync 刷新计时。
{
  const { feedback, clock } = loadFeedback();
  const first = createButton();
  feedback.setBusy(first.button, { key: 'quota:agy' });
  feedback.setDone(first.button, { key: 'quota:agy' });
  first.button.isConnected = false;

  clock.advance(300);
  const redrawn = createButton();
  assert.equal(feedback.sync(redrawn.button, 'quota:agy'), true);
  assert.equal(redrawn.button.classList.contains('is-refresh-done'), true);
  assertNoText(redrawn.button.innerHTML, '重绘 done');
  assert.equal(feedback.isDoneActive('quota:agy'), true);
  assert.equal(feedback.isDoneActive(redrawn.button), true);
  assert.equal(feedback.isDoneActive(first.button), true, '同一 key 的旧节点在到期前仍属完成窗口');
  assert.equal(clock.pending(), 1);

  clock.advance(500);
  assert.equal(feedback.sync(redrawn.button, 'quota:agy'), true);
  assert.equal(clock.pending(), 1, '重复 sync 不得新增定时器');
  clock.advance(399);
  assert.equal(redrawn.button.classList.contains('is-refresh-done'), true, '1199ms 时仍须显示绿勾');
  clock.advance(1);
  assert.equal(redrawn.button.classList.contains('is-refresh-done'), false, '1200ms 时须自动恢复');
  assert.equal(redrawn.button.classList.contains('is-refresh-restoring'), true);
  assertIdle(redrawn, '重绘节点到期恢复');
  assertIdle(first, '旧节点到期恢复');
  assert.equal(feedback.isDoneActive('quota:agy'), false);
  assert.equal(clock.pending(), 0);
}

// 真实浏览器回归：重绘新节点自带绿勾时，sync 不得把绿勾记为空闲基线。
{
  const { feedback, clock } = loadFeedback();
  const refreshHtml = '<svg class="usage-refresh-ico" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M13.5 6.5A5.5 5.5 0 1 0 13 11"/></svg>';
  const doneHtml = '<svg class="usage-refresh-ico usage-refresh-done-ico" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 5"/></svg>';
  const original = createButton({ html: refreshHtml });
  feedback.setBusy(original.button, { key: 'quota-card:agy' });
  feedback.setDone(original.button, { key: 'quota-card:agy' });
  clock.advance(200);

  const redrawn = createButton({ html: doneHtml });
  redrawn.classes.add('is-refresh-done');
  assert.equal(feedback.sync(redrawn.button, 'quota-card:agy'), true);
  assert.equal(redrawn.button.classList.contains('is-refresh-done'), true);
  assert.match(redrawn.button.innerHTML, /usage-refresh-done-ico/);
  assert.equal(clock.pending(), 1, '重绘同步不得新增或重置 1200ms 定时器');

  clock.advance(999);
  assert.equal(redrawn.button.classList.contains('is-refresh-done'), true, '1199ms 时仍须显示绿勾');
  clock.advance(1);
  assert.equal(redrawn.button.classList.contains('is-refresh-done'), false);
  assert.equal(redrawn.button.classList.contains('is-refresh-restoring'), true, '到期须触发 refresh-icon-restore 动效类');
  assert.equal(redrawn.button.innerHTML, refreshHtml, '1200ms 到期须恢复 key 缓存的真实刷新图标');
  assert.doesNotMatch(redrawn.button.innerHTML, /usage-refresh-done-ico/);
  assertNoText(redrawn.button.innerHTML, '绿勾重绘节点到期恢复');
  assert.equal(clock.pending(), 0);
}

// 首次进入完成态即带绿勾时，opts.idleHtml 与默认刷新 SVG 均可作为安全兜底。
{
  const { feedback, clock } = loadFeedback();
  const refreshHtml = '<svg class="usage-refresh-ico" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M13.5 6.5A5.5 5.5 0 1 0 13 11"/></svg>';
  const doneHtml = '<svg class="usage-refresh-ico usage-refresh-done-ico" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 5"/></svg>';
  for (const [key, idleHtml] of [['quota:explicit', refreshHtml], ['quota:default', undefined]]) {
    const fixture = createButton({ html: doneHtml });
    fixture.classes.add('is-refresh-done');
    feedback.setDone(fixture.button, { key, idleHtml });
    clock.advance(1200);
    assert.equal(fixture.button.classList.contains('is-refresh-done'), false);
    assert.equal(fixture.button.classList.contains('is-refresh-restoring'), true);
    assert.doesNotMatch(fixture.button.innerHTML, /usage-refresh-done-ico/);
    assert.match(fixture.button.innerHTML, /<svg[^>]*class="usage-refresh-ico"/);
    if (idleHtml) assert.equal(fixture.button.innerHTML, refreshHtml);
  }
}

// 无 key 的单按钮用法也必须在 1200ms 后自动恢复。
{
  const { feedback, clock } = loadFeedback();
  const fixture = createButton();
  feedback.setBusy(fixture.button);
  feedback.setDone(fixture.button);
  assert.equal(feedback.isDoneActive(fixture.button), true);
  assert.equal(clock.pending(), 1);
  clock.advance(1200);
  assert.equal(feedback.isDoneActive(fixture.button), false);
  assertIdle(fixture, '无 key 自动恢复');
}

// error：取消完成计时、保留错误类与原文案图标，绝不打绿勾。
{
  const { feedback, clock } = loadFeedback();
  const fixture = createButton();
  feedback.setBusy(fixture.button, { key: 'quota:error' });
  assert.equal(feedback.setError(fixture.button, { key: 'quota:error', errorTitle: '刷新失败' }), fixture.button);
  assert.equal(fixture.button.classList.contains('is-feedback-error'), true);
  assert.equal(fixture.button.classList.contains('is-refresh-done'), false);
  assert.equal(fixture.button.classList.contains('is-spinning'), false);
  assert.equal(fixture.button.disabled, false);
  assert.equal(fixture.button.getAttribute('aria-busy'), null);
  assert.equal(fixture.button.getAttribute('title'), '刷新失败');
  assert.equal(fixture.button.getAttribute('aria-label'), '刷新失败');
  assertIdle(fixture, 'error 图标');
  assert.equal(fixture.button.classList.contains('is-feedback-error'), true, 'error 类须保留到下次重试');
  assert.equal(feedback.isDoneActive('quota:error'), false);
  clock.advance(5000);
  assert.equal(fixture.button.classList.contains('is-feedback-error'), true);

  feedback.setBusy(fixture.button, { key: 'quota:retry' });
  assert.equal(fixture.button.classList.contains('is-feedback-error'), false, '重试须清除旧错误类');
  feedback.setDone(fixture.button, { key: 'quota:retry' });
  assert.equal(clock.pending(), 1);
  feedback.setError(fixture.button, { key: 'quota:retry' });
  assert.equal(clock.pending(), 0, 'error 须取消未到期的绿勾定时器');
  assert.equal(fixture.button.classList.contains('is-refresh-done'), false);
  clock.advance(2000);
  assertIdle(fixture, 'error 取消完成态后');
  assert.equal(fixture.button.classList.contains('is-feedback-error'), true, 'error 类在完成定时器取消后仍须保留');
}

// 手动 restore：默认平滑恢复，可取消定时器；原始 disabled 状态须保留。
{
  const { feedback, clock } = loadFeedback();
  const fixture = createButton({ disabled: true });
  feedback.setDone(fixture.button, { key: 'manual' });
  assert.equal(fixture.button.disabled, false);
  assert.equal(feedback.restore(fixture.button), fixture.button);
  assert.equal(fixture.button.classList.contains('is-refresh-restoring'), true);
  assert.equal(fixture.button.disabled, true);
  assertIdle(fixture, '手动恢复');
  assert.equal(clock.pending(), 0);
  clock.advance(5000);
  assertIdle(fixture, '手动恢复后无残留定时器');

  const immediate = createButton();
  feedback.setDone(immediate.button);
  feedback.restore(immediate.button, { restoring: false });
  assertIdle(immediate, '非平滑恢复');
  assert.equal(immediate.button.classList.contains('is-refresh-restoring'), false);
}

// key 切换与过期但定时器尚未执行：都不能残留绿勾或错误保活。
{
  const { feedback, clock } = loadFeedback();
  const first = createButton();
  const second = createButton();
  feedback.setDone(first.button, { key: 'first' });
  feedback.setDone(second.button, { key: 'second' });
  assert.equal(clock.pending(), 2);
  feedback.setBusy(second.button, { key: 'second' });
  assert.equal(clock.pending(), 1, '忙碌态须取消同 key 旧完成定时器');
  clock.advance(1200);
  assertIdle(first, '第一个 key 到期');
  assert.equal(second.button.classList.contains('is-busy'), true, '第二个 key 忙碌态不受第一 key 到期影响');

  feedback.restore(second.button);
  const stale = createButton();
  feedback.setDone(stale.button, { key: 'stale' });
  clock.advance(1200, false);
  assert.equal(feedback.isDoneActive('stale'), false, '时间戳过期须立即判定完成态失效');
  assertIdle(stale, '定时器节流时按到期时间恢复');
  assert.equal(clock.pending(), 0);
  assert.equal(feedback.sync(createButton().button, 'missing'), false, '未知 key 不得凭空进入完成态');
}

// reduced-motion：busy/done SVG 内联降级，不调用 WAAPI，恢复类仍保留给 CSS 动画开关。
{
  const { feedback, clock } = loadFeedback({ reduced: true });
  const fixture = createButton();
  feedback.setBusy(fixture.button, { key: 'reduced' });
  assert.match(fixture.button.innerHTML, /style="animation:none;will-change:auto"/);
  assertNoText(fixture.button.innerHTML, 'reduced busy');
  feedback.setDone(fixture.button, { key: 'reduced' });
  assert.match(fixture.button.innerHTML, /style="animation:none;will-change:auto"/);
  assertNoText(fixture.button.innerHTML, 'reduced done');
  clock.advance(1200);
  assertIdle(fixture, 'reduced 自动恢复');
  assert.equal(fixture.button.classList.contains('is-refresh-restoring'), true);
  assert.equal(fixture.animateCalls(), 0, '减少动态效果时不得调用 WAAPI 动画');
}

// 默认原文案与 aria 维护：缺 title 时回退 aria-label，并写回 dataset 供重绘使用。
{
  const { feedback } = loadFeedback();
  const fixture = createButton({ title: null, ariaLabel: '强制刷新额度' });
  feedback.setBusy(fixture.button);
  feedback.restore(fixture.button);
  assert.equal(fixture.button.getAttribute('title'), '强制刷新额度');
  assert.equal(fixture.button.getAttribute('aria-label'), '强制刷新额度');
  assert.equal(fixture.button.dataset.iconIdleTitle, '强制刷新额度');
  assertIdle(fixture, '默认文案恢复');
}

// 源码契约：工具不得走 textContent，且默认完成窗口保持 1200ms。
const toolSource = source.slice(source.indexOf('const IconButtonFeedback'));
assert.ok(toolSource.startsWith('const IconButtonFeedback'), '须在共享状态文件末尾定义工具');
assert.match(toolSource, /const DONE_MS = 1200;/);
assert.match(toolSource, /const idleByKey = new Map/);
assert.doesNotMatch(toolSource, /textContent\s*=/);
assert.match(toolSource, /globalThis\.IconButtonFeedback = IconButtonFeedback/);
assert.match(toolSource, /window\.IconButtonFeedback = IconButtonFeedback/);

console.log('icon_button_feedback_ui: all busy/done/redraw/1200ms/error/restore/reduced-motion checks passed');
