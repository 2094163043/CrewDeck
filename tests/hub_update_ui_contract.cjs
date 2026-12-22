'use strict';
// Hub 服务端新版本提醒前端契约：横幅显隐、24h 稍后/忽略、6h 静默复检、设置卡片与 XSS/样式边界。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const html = read('static/index.html');
const css = read('static/app.css');
const source82 = read('static/src/82_native_client_bridge.js');
const source41 = read('static/src/41_settings_v2.js');
const source90 = read('static/src/90_events_init.js');

for (const rel of ['static/src/82_native_client_bridge.js', 'static/src/41_settings_v2.js', 'static/src/90_events_init.js']) {
  execFileSync(process.execPath, ['--check', path.join(root, rel)], { stdio: 'pipe' });
}

function between(text, start, end) {
  const a = text.indexOf(start);
  assert.ok(a >= 0, '缺少起始标记：' + start);
  const b = text.indexOf(end, a + start.length);
  assert.ok(b > a, '缺少结束标记：' + end);
  return text.slice(a, b);
}

class FakeClassList {
  constructor() { this.values = new Set(); }
  add(...items) { items.forEach(item => this.values.add(item)); }
  remove(...items) { items.forEach(item => this.values.delete(item)); }
  contains(item) { return this.values.has(item); }
  toggle(item, force) {
    const next = force === undefined ? !this.values.has(item) : Boolean(force);
    if (next) this.values.add(item); else this.values.delete(item);
    return next;
  }
}

class FakeNode {
  constructor(tag, id = '') {
    this.tagName = String(tag || 'div').toUpperCase();
    this.id = id;
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.attributes = {};
    this.listeners = {};
    this.classList = new FakeClassList();
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.textContent = '';
    this.title = '';
    this.className = '';
    this._innerHTMLWrites = 0;
  }
  set innerHTML(value) { this._innerHTMLWrites++; this._innerHTML = String(value); }
  get innerHTML() { return this._innerHTML || ''; }
  append(...nodes) {
    for (const node of nodes) {
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.children.push(node);
    }
  }
  appendChild(node) { this.append(node); return node; }
  remove() {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    if (index >= 0) this.parentNode.children.splice(index, 1);
    this.parentNode = null;
  }
  setAttribute(key, value) {
    this.attributes[key] = String(value);
    if (key === 'href') this.href = String(value);
  }
  getAttribute(key) {
    return Object.prototype.hasOwnProperty.call(this.attributes, key) ? this.attributes[key] : null;
  }
  removeAttribute(key) {
    delete this.attributes[key];
    if (key === 'href') this.href = '';
  }
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  dispatch(type, event) {
    const item = { target: this, preventDefault() {}, stopPropagation() {}, ...(event || {}) };
    for (const handler of this.listeners[type] || []) handler(item);
  }
  contains(node) {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some(child => child === node || child.contains(node));
  }
  closest(selector) {
    const match = node => String(selector || '').split(',').map(part => part.trim()).filter(Boolean).some(sel => {
      if (sel.startsWith('#')) return node.id === sel.slice(1);
      if (sel.startsWith('.')) return node.classList.contains(sel.slice(1));
      return node.tagName === sel.toUpperCase();
    });
    let cursor = this;
    while (cursor) {
      if (match(cursor)) return cursor;
      cursor = cursor.parentNode;
    }
    return null;
  }
  querySelector(selector) {
    if (selector.startsWith('#')) return this.children.find(child => child.id === selector.slice(1)) || null;
    return null;
  }
  focus() { this.ownerDocument && (this.ownerDocument.activeElement = this); }
  click() { this.dispatch('click'); }
}

function baseResponse(overrides = {}) {
  return {
    ok: true,
    current_version: '1.4.3',
    latest_version: '1.4.4',
    has_update: true,
    status: 'update_available',
    error: '',
    github_repo: '2094163043/CrewDeck',
    enabled: true,
    deploy_mode: 'git',
    release_url: 'https://github.com/2094163043/CrewDeck/releases/tag/v1.4.4',
    release_name: 'v1.4.4',
    published_at: '2026-12-22T08:00:00Z',
    notes: '修复问题\n优化性能',
    notes_lines: ['修复问题', '优化性能'],
    checked_at: 1797927600,
    cached: true,
    upgrade_commands: {
      script: 'bash scripts/upgrade.sh',
      git: 'git pull --ff-only && .venv/bin/pip install -r requirements.txt',
      docker: 'docker compose pull && docker compose up -d'
    },
    ...overrides
  };
}

function makeHubHarness(options = {}) {
  const storage = new Map(Object.entries(options.storage || {}));
  const calls = [];
  const toasts = [];
  const timeouts = [];
  const intervals = [];
  const docListeners = {};
  const nowRef = { value: options.now || 1700000000000 };
  const FakeDate = function (...args) { return new Date(...args); };
  FakeDate.now = () => nowRef.value;
  FakeDate.parse = Date.parse;
  FakeDate.UTC = Date.UTC;
  FakeDate.prototype = Date.prototype;

  const nodes = new Map();
  const register = (id, tag, props = {}) => {
    const node = new FakeNode(tag, id);
    Object.assign(node, props);
    nodes.set('#' + id, node);
    return node;
  };
  const clientBanner = register('clientUpdateBanner', 'div', { hidden: true });
  const banner = register('hubUpdateBanner', 'div', { hidden: true });
  const text = register('hubUpdateText', 'strong');
  const notes = register('hubUpdateNotes', 'small', { hidden: true });
  const link = register('hubUpdateReleaseLink', 'a', { hidden: true });
  const detailsBtn = register('hubUpdateDetailsBtn', 'button');
  const laterBtn = register('hubUpdateLaterBtn', 'button');
  const dismissBtn = register('hubUpdateDismissBtn', 'button');
  banner.append(text, notes, link, detailsBtn, laterBtn, dismissBtn);
  if (options.withCard) register('hubUpdateCard', 'section');

  const document = {
    hidden: false,
    visibilityState: 'visible',
    activeElement: null,
    documentElement: Object.assign(new FakeNode('html'), { dataset: {} }),
    body: new FakeNode('body'),
    createElement(tag) { return new FakeNode(tag); },
    querySelector(selector) { return nodes.get(selector) || null; },
    querySelectorAll() { return []; },
    addEventListener(type, handler) { (docListeners[type] ||= []).push(handler); },
    getElementById(id) { return nodes.get('#' + id) || null; }
  };
  const window = {
    location: { origin: 'https://example.com', href: 'https://example.com/' },
    addEventListener() {}
  };
  let fetchImpl = options.fetchImpl || (async () => baseResponse());
  const context = {
    window, document, navigator: { userAgent: 'Mozilla/5.0', platform: 'Win32' },
    URL, URLSearchParams, Promise, console, Date: FakeDate,
    JSON, Math, Number, String, Boolean, Array, Object, Set, Map,
    localStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key)
    },
    sessionStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key)
    },
    apiFetch: async (url, init) => {
      calls.push([String(url), init]);
      return fetchImpl(String(url), init);
    },
    showToast: message => toasts.push(String(message)),
    setTimeout(fn, delay) {
      const item = { fn, delay, done: false };
      timeouts.push(item);
      return item;
    },
    clearTimeout(item) { if (item) item.done = true; },
    setInterval(fn, delay) {
      const item = { fn, delay, done: false };
      intervals.push(item);
      return item;
    },
    clearInterval(item) { if (item) item.done = true; }
  };
  vm.runInNewContext(source82, context, { filename: 'static/src/82_native_client_bridge.js' });
  return {
    api: window.__crewdeckHubUpdate,
    context, document, window, storage, calls, toasts, timeouts, intervals, nowRef, docListeners,
    clientBanner, banner, text, notes, link, detailsBtn, laterBtn, dismissBtn,
    setFetch(fn) { fetchImpl = fn; },
    fireTimeout(delay) {
      for (const item of timeouts) {
        if (!item.done && item.delay === delay) { item.done = true; item.fn(); }
      }
    },
    fireVisibility(state) {
      document.visibilityState = state;
      for (const handler of docListeners.visibilitychange || []) handler({});
    }
  };
}

async function flushMicrotasks() {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
}

async function testHtmlMarkup() {
  assert.match(html, /id="hubUpdateBanner"/, '存在 Hub 更新横幅');
  const block = between(html, 'id="hubUpdateBanner"', '<div id="quickAuthBanner"');
  assert.match(block, /class="context-nudge hub-update-banner"/);
  assert.match(block, /hidden role="status" aria-live="polite"/);
  assert.match(block, /id="hubUpdateText"/);
  assert.match(block, /id="hubUpdateNotes"/);
  assert.match(block, /id="hubUpdateDetailsBtn"[^>]*>升级指引</);
  assert.match(block, /id="hubUpdateReleaseLink"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/, '发布页链接必须新标签页 + noopener noreferrer');
  assert.match(block, /id="hubUpdateLaterBtn"[^>]*>稍后</);
  assert.match(block, /id="hubUpdateDismissBtn"[^>]*class="context-nudge-close"[^>]*aria-label="忽略此 Hub 版本"[^>]*title="忽略此版本"/);
  assert.ok(html.indexOf('id="hubUpdateBanner"') < html.indexOf('id="quickAuthBanner"'), 'Hub 横幅位于客户端横幅下方、认证提示上方');
  assert.match(source90, /startHubUpdateMonitor\(\)/, '登录进入工作台后启动延迟静默检查');
}

async function testBannerVisibilityAndActions() {
  const harness = makeHubHarness();
  const api = harness.api;
  assert.ok(api, '导出 window.__crewdeckHubUpdate');
  await api.checkHubUpdate(false);
  assert.equal(harness.calls[0][0], '/api/hub/update', '静默检查不带 force 参数');
  assert.equal(harness.banner.hidden, false, '有新版本时展示横幅');
  assert.match(harness.text.textContent, /发现 Hub 新版本 v1\.4\.4（当前 v1\.4\.3）/);
  assert.equal(harness.notes.hidden, false);
  assert.equal(harness.notes.textContent, '修复问题');
  assert.match(harness.notes.title, /修复问题/);
  assert.equal(harness.link.hidden, false);
  assert.equal(harness.link.getAttribute('href'), 'https://github.com/2094163043/CrewDeck/releases/tag/v1.4.4');
  assert.equal(harness.link.getAttribute('target'), '_blank');
  assert.equal(harness.link.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(harness.toasts.length, 0, '自动检查成功不弹 toast');

  // 手动检查走 force=1 并给出轻提示。
  await api.checkHubUpdate(true, { manual: true });
  assert.equal(harness.calls.at(-1)[0], '/api/hub/update?force=1');
  assert.ok(harness.toasts.some(text => text.includes('发现 Hub 新版本 v1.4.4')));

  // 稍后：24 小时内隐藏，过期后恢复。
  api.bindHubUpdateBannerEvents();
  harness.banner.dispatch('click', { target: harness.laterBtn });
  assert.equal(harness.banner.hidden, true, '稍后点击后立即隐藏');
  const prefs = JSON.parse(harness.storage.get('crewdeck_hub_update_prefs_v1'));
  assert.equal(prefs.snoozeUntil, harness.nowRef.value + 24 * 60 * 60 * 1000, '稍后默认 24 小时');
  await api.checkHubUpdate(false);
  assert.equal(harness.banner.hidden, true, '24h 内复检仍隐藏');
  harness.nowRef.value += 24 * 60 * 60 * 1000 + 1;
  assert.equal(api.renderHubUpdateBanner(), true, '24h 后恢复显示');

  // 忽略此版本：同一版本不再出现，新版本重新出现。
  harness.banner.dispatch('click', { target: harness.dismissBtn });
  assert.equal(harness.banner.hidden, true);
  assert.equal(JSON.parse(harness.storage.get('crewdeck_hub_update_prefs_v1')).dismissedVersion, '1.4.4');
  await api.checkHubUpdate(false);
  assert.equal(harness.banner.hidden, true, '已忽略版本不展示');
  api.clearIgnoredHubVersion();
  assert.equal(harness.banner.hidden, false, '恢复提醒后重新展示');
  harness.banner.dispatch('click', { target: harness.dismissBtn });
  harness.setFetch(async () => baseResponse({ latest_version: '1.4.5', release_name: 'v1.4.5' }));
  await api.checkHubUpdate(false);
  assert.equal(harness.banner.hidden, false, '出现更新版本时重新展示');
  assert.match(harness.text.textContent, /v1\.4\.5/);

  // 客户端更新横幅可见时不叠显 Hub 横幅。
  harness.clientBanner.hidden = false;
  assert.equal(api.renderHubUpdateBanner(), false, 'clientUpdateBanner 可见时不叠显');
  assert.equal(harness.banner.hidden, true);
  harness.clientBanner.hidden = true;
  assert.equal(api.renderHubUpdateBanner(), true, 'clientUpdateBanner 隐藏后恢复');

  // 升级指引按钮打开设置 V2 security 并定位卡片。
  let opened = null;
  harness.context.openSettingsV2Sheet = (tab, opts) => { opened = { tab, opts }; };
  harness.banner.dispatch('click', { target: harness.detailsBtn });
  assert.equal(opened.tab, 'security');
  assert.equal(opened.opts.highlightAnchor, 'hub_update');
}

async function testSilentErrorsAndConfig() {
  const offline = makeHubHarness({
    fetchImpl: async () => baseResponse({ status: 'offline', has_update: false, latest_version: '', notes_lines: [], error: 'network down' })
  });
  await offline.api.checkHubUpdate(false);
  assert.equal(offline.banner.hidden, true, '离线不展示横幅');
  assert.equal(offline.toasts.length, 0, '自动检查离线不弹报错 toast');

  const disabled = makeHubHarness({
    fetchImpl: async () => baseResponse({ status: 'disabled', enabled: false, has_update: false, latest_version: '' })
  });
  await disabled.api.checkHubUpdate(false);
  assert.equal(disabled.banner.hidden, true, '关闭时不展示横幅');
  assert.equal(disabled.toasts.length, 0, '关闭时不弹报错 toast');

  const autoFail = makeHubHarness({
    fetchImpl: async () => { throw new Error('boom'); }
  });
  await autoFail.api.checkHubUpdate(false);
  assert.equal(autoFail.toasts.length, 0, '自动检查网络错误完全静默');
  assert.equal(autoFail.banner.hidden, true);
  await autoFail.api.checkHubUpdate(true, { manual: true });
  assert.equal(autoFail.toasts.length, 1, '手动检查网络错误给轻提示');

  // 保存配置：PUT /api/hub/update/config，合并返回配置并轻提示。
  const configHarness = makeHubHarness();
  await configHarness.api.checkHubUpdate(false);
  configHarness.toasts.length = 0;
  configHarness.setFetch(async () => ({ ok: true, config: { enabled: false, github_repo: 'foo/bar' } }));
  await configHarness.api.saveHubUpdateConfig({ enabled: false, github_repo: 'foo/bar' });
  const lastCall = configHarness.calls.at(-1);
  assert.equal(lastCall[0], '/api/hub/update/config');
  assert.equal(lastCall[1].method, 'PUT');
  assert.deepEqual(JSON.parse(lastCall[1].body), { enabled: false, github_repo: 'foo/bar' });
  const saved = configHarness.api.getHubUpdateState().data;
  assert.equal(saved.enabled, false);
  assert.equal(saved.github_repo, 'foo/bar');
  assert.ok(configHarness.toasts.some(text => text.includes('已保存')));
}

async function testFieldAlignmentAndStateBoundaries() {
  // 成功响应：后端全部字段都能被归一化保留。
  const okHarness = makeHubHarness({
    fetchImpl: async () => baseResponse({
      cached: true,
      published_at: '2026-12-22T08:00:00Z',
      release_name: 'v1.4.4',
      notes: '修复问题\n优化性能',
      notes_lines: ['修复问题', '优化性能'],
      upgrade_commands: { script: 'bash scripts/upgrade.sh', git: 'git pull', docker: 'docker compose pull' }
    })
  });
  const okData = await okHarness.api.checkHubUpdate(false);
  for (const key of [
    'ok', 'current_version', 'latest_version', 'has_update', 'status', 'error', 'github_repo', 'enabled',
    'deploy_mode', 'release_url', 'release_name', 'published_at', 'notes', 'notes_lines', 'checked_at',
    'cached', 'upgrade_commands'
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(okData, key), '归一化结果缺少后端字段：' + key);
  }
  assert.equal(okData.published_at, '2026-12-22T08:00:00Z');
  assert.equal(okData.cached, true);
  assert.equal(JSON.stringify(Array.from(okData.notes_lines)), JSON.stringify(['修复问题', '优化性能']));
  assert.equal(okData.upgrade_commands.script, 'bash scripts/upgrade.sh');

  // notes_lines 缺失时从 notes 按行回退，与 41 设置卡片解析口径一致。
  const fallback = okHarness.api.hubUpdateNormalize({
    status: 'up_to_date', has_update: false, enabled: true, notes: '- 修复问题\n- 优化性能'
  });
  assert.equal(JSON.stringify(Array.from(fallback.notes_lines)), JSON.stringify(['修复问题', '优化性能']));

  // 错误 / 离线 / 限流 / 未找到态：status 与 error 原样保留，横幅保持隐藏。
  for (const overrides of [
    { status: 'offline', has_update: false, latest_version: '', notes_lines: [], error: '无法连接 GitHub' },
    { status: 'rate_limited', has_update: false, latest_version: '', notes_lines: [], error: '请求限流' },
    { status: 'not_found', has_update: false, latest_version: '', notes_lines: [], error: '未找到 Release' },
    { status: 'error', has_update: false, latest_version: '', notes_lines: [], error: '响应解析失败' }
  ]) {
    const harness = makeHubHarness({ fetchImpl: async () => baseResponse(overrides) });
    const data = await harness.api.checkHubUpdate(false);
    assert.equal(data.status, overrides.status, '保留后端状态：' + overrides.status);
    assert.equal(data.error, overrides.error, '保留后端错误文案：' + overrides.status);
    assert.equal(data.has_update, false);
    assert.equal(harness.banner.hidden, true, '异常态不展示横幅：' + overrides.status);
  }

  // 禁用态：enabled/status/has_update 与后端禁用响应一致。
  const disabledHarness = makeHubHarness({
    fetchImpl: async () => baseResponse({
      status: 'disabled', enabled: false, has_update: false, latest_version: '', notes_lines: [], error: ''
    })
  });
  const disabledData = await disabledHarness.api.checkHubUpdate(false);
  assert.equal(disabledData.status, 'disabled');
  assert.equal(disabledData.enabled, false);
  assert.equal(disabledData.has_update, false);
  assert.equal(disabledHarness.banner.hidden, true);

  // 禁用态 + force=1：后端返回真实检查结果，前端必须保留 status/has_update/error 并驱动 Toast/横幅。
  const forcedUpdateHarness = makeHubHarness({
    fetchImpl: async () => baseResponse({
      enabled: false, status: 'update_available', has_update: true, latest_version: '1.4.4', error: ''
    })
  });
  const forcedUpdate = await forcedUpdateHarness.api.checkHubUpdate(true, { manual: true });
  assert.equal(forcedUpdateHarness.calls.at(-1)[0], '/api/hub/update?force=1');
  assert.equal(forcedUpdate.enabled, false);
  assert.equal(forcedUpdate.status, 'update_available', '禁用态强制检查保留真实状态');
  assert.equal(forcedUpdate.has_update, true, '禁用态强制检查保留 has_update');
  assert.equal(forcedUpdate.latest_version, '1.4.4');
  assert.equal(forcedUpdateHarness.banner.hidden, false, '禁用态强制检查发现新版本时展示横幅');
  assert.ok(forcedUpdateHarness.toasts.some(text => text.includes('发现 Hub 新版本 v1.4.4')), '手动检查提示发现新版本');

  for (const item of [
    { status: 'offline', error: '无法连接 GitHub', toast: '暂时无法连接 GitHub' },
    { status: 'rate_limited', error: '请求限流', toast: 'GitHub 请求过于频繁' },
    { status: 'not_found', error: '未找到 Release', toast: '未找到对应 GitHub 仓库或 Release' },
    { status: 'error', error: '响应解析失败', toast: '检查更新失败：响应解析失败' }
  ]) {
    const harness = makeHubHarness({
      fetchImpl: async () => baseResponse({
        enabled: false, status: item.status, has_update: false, latest_version: '', notes_lines: [], error: item.error
      })
    });
    const data = await harness.api.checkHubUpdate(true, { manual: true });
    assert.equal(harness.calls.at(-1)[0], '/api/hub/update?force=1');
    assert.equal(data.enabled, false);
    assert.equal(data.status, item.status, '禁用态强制检查保留真实状态：' + item.status);
    assert.equal(data.error, item.error, '禁用态强制检查保留错误文案：' + item.status);
    assert.equal(data.has_update, false);
    assert.equal(harness.banner.hidden, true, '禁用态强制检查异常结果不展示横幅：' + item.status);
    assert.ok(harness.toasts.some(text => text.includes(item.toast)), '禁用态强制检查提示正确：' + item.status);
  }

  // 后端 PUT /api/hub/update/config 完整响应（含 config / cache_cleared / cache）可正确合并。
  const configHarness = makeHubHarness();
  await configHarness.api.checkHubUpdate(false);
  configHarness.setFetch(async () => ({
    ok: true,
    enabled: false,
    github_repo: 'owner/repo',
    config: { enabled: false, github_repo: 'owner/repo' },
    cache_cleared: true,
    cache: { cleared: true, entries: 1, keys: ['2094163043/CrewDeck'] }
  }));
  const saved = await configHarness.api.saveHubUpdateConfig({ enabled: false, github_repo: 'owner/repo' });
  assert.equal(saved.enabled, false);
  assert.equal(saved.github_repo, 'owner/repo');
  assert.equal(saved.status, 'disabled');
  assert.equal(saved.has_update, false);
  assert.equal(configHarness.banner.hidden, true, '保存关闭自动检查后隐藏横幅');
}

async function testMonitorLifecycle() {
  const harness = makeHubHarness();
  harness.api.startHubUpdateMonitor();
  assert.equal(harness.calls.length, 0, '启动时不阻塞首屏立即请求');
  assert.ok(harness.timeouts.some(item => item.delay === 4000), '延迟 4 秒静默检查');
  assert.ok(harness.intervals.some(item => item.delay === 6 * 60 * 60 * 1000), '6 小时周期复检');
  const timeoutCount = harness.timeouts.length;
  const intervalCount = harness.intervals.length;
  harness.api.startHubUpdateMonitor();
  assert.equal(harness.timeouts.length, timeoutCount, '重复启动不叠加定时器');
  assert.equal(harness.intervals.length, intervalCount);
  harness.fireTimeout(4000);
  await flushMicrotasks();
  assert.equal(harness.calls.length, 1, '延迟 4 秒后静默请求一次');
  assert.equal(harness.calls[0][0], '/api/hub/update');
  assert.equal(harness.toasts.length, 0);

  harness.fireVisibility('hidden');
  await flushMicrotasks();
  assert.equal(harness.calls.length, 1, '切后台不触发检查');
  harness.fireVisibility('visible');
  await flushMicrotasks();
  assert.equal(harness.calls.length, 1, '6 小时内切回前台不重复检查');
  harness.nowRef.value += 6 * 60 * 60 * 1000 + 1;
  harness.fireVisibility('visible');
  await flushMicrotasks();
  assert.equal(harness.calls.length, 2, '距上次检查超过 6 小时后切回前台复检');
}

async function testXssAndUrlSafety() {
  const harness = makeHubHarness({
    fetchImpl: async () => baseResponse({
      latest_version: '1.4.4',
      release_name: '<img src=x onerror=alert(1)>',
      notes: '<script>alert(1)</script>\n<img src=x onerror=alert(1)>',
      notes_lines: ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>'],
      release_url: 'javascript:alert(1)'
    })
  });
  const api = harness.api;
  assert.equal(api.hubUpdateSafeReleaseUrl('https://github.com/2094163043/CrewDeck/releases/tag/v1.4.4'), 'https://github.com/2094163043/CrewDeck/releases/tag/v1.4.4');
  assert.equal(api.hubUpdateSafeReleaseUrl('http://github.com/a/b'), '');
  assert.equal(api.hubUpdateSafeReleaseUrl('https://evil.com/a/b'), '');
  assert.equal(api.hubUpdateSafeReleaseUrl('https://github.com.evil.com/a/b'), '');
  assert.equal(api.hubUpdateSafeReleaseUrl('javascript:alert(1)'), '');
  await api.checkHubUpdate(false);
  assert.equal(harness.banner.hidden, false);
  assert.equal(harness.notes.textContent, '<script>alert(1)</script>', '远端文案按 textContent 渲染');
  assert.equal(harness.notes.title, '<script>alert(1)</script> · <img src=x onerror=alert(1)>');
  assert.equal(harness.link.hidden, true, '非 github.com 的 release_url 被拒绝');
  assert.equal(harness.link.getAttribute('href'), null);
  for (const node of [harness.banner, harness.text, harness.notes, harness.link]) {
    assert.equal(node._innerHTMLWrites, 0, '横幅禁止 innerHTML 注入');
  }

  // 设置卡片渲染同样必须转义远端文案。
  const block = between(source41, '  // —— Hub 服务端更新卡片', '  // (6) 安全与客户端');
  let cardData = {
    current_version: '1.4.3',
    latest_version: '1.4.4',
    has_update: true,
    status: 'update_available',
    enabled: true,
    github_repo: '2094163043/CrewDeck',
    deploy_mode: 'docker',
    release_url: 'javascript:alert(1)',
    release_name: '<img src=x onerror=alert(1)>',
    notes_lines: ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>'],
    upgrade_commands: {
      script: 'bash scripts/upgrade.sh',
      git: 'git pull --ff-only && .venv/bin/pip install -r requirements.txt',
      docker: 'docker compose pull && docker compose up -d'
    },
    checked_at: 1797927600
  };
  const cardContext = {
    escapeHtml(value) {
      return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
      })[ch]);
    },
    getHubUpdateState() {
      return {
        data: cardData,
        loading: false,
        checkedAt: 1700000000000,
        dismissedVersion: '1.4.4'
      };
    },
    getHubUpdateDismissedVersion: () => '1.4.4',
    showToast() {},
    $: () => null,
    document: { activeElement: null },
    Intl, Date, String, Number, Boolean, Array, Object, RegExp, Promise, setTimeout
  };
  vm.runInNewContext(block + '\nthis.__render = renderHubUpdateCardBodyHtml;', cardContext, { filename: '41_hub_card.js' });
  const rendered = cardContext.__render();
  assert.ok(!rendered.includes('<script>alert(1)</script>'), '更新日志不得原样注入 script');
  assert.ok(!rendered.includes('<img src=x onerror=alert(1)>'), '更新日志不得原样注入 img onerror');
  assert.ok(rendered.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), '更新日志按 HTML 转义');
  assert.ok(rendered.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!rendered.includes('javascript:alert(1)'), '不安全 Release 链接回退为仓库 Releases 页');
  assert.ok(rendered.includes('href="https://github.com/2094163043/CrewDeck/releases"'));
  assert.ok(rendered.includes('target="_blank" rel="noopener noreferrer"'), 'Release 链接新标签页打开');
  assert.ok(rendered.includes('id="hubUpdateGuideFold" open'), '有新版时默认展开升级指引');
  assert.ok(rendered.includes('data-hub-update-item="docker"'));
  assert.ok(/class="hub-update-command is-recommended" data-hub-update-item="docker"/.test(rendered), '高亮当前 deploy_mode 对应升级方式');
  assert.equal((rendered.match(/data-hub-update-copy=/g) || []).length, 3, '三类升级命令均带复制按钮');
  assert.ok(rendered.includes('bash scripts/upgrade.sh'));
  assert.ok(rendered.includes('git pull --ff-only'));
  assert.ok(rendered.includes('docker compose pull'));
  assert.ok(rendered.includes('已忽略 v1.4.4') && rendered.includes('恢复提醒'));
  assert.ok(rendered.includes('placeholder="2094163043/CrewDeck"'));
  assert.ok(rendered.includes('data-hub-update-form'));

  // 禁用态手动 force=1 返回真实 update_available 时，卡片展示真实检查结果而非“未启用”。
  cardData = { ...cardData, enabled: false, status: 'update_available', has_update: true };
  const renderedForceUpdate = cardContext.__render();
  assert.ok(renderedForceUpdate.includes('发现新版本 v1.4.4'), '禁用态强制检查更新时卡片展示新版本');
  assert.ok(!renderedForceUpdate.includes('>未启用<'), '禁用态强制检查更新时卡片不显示未启用');
  // 后端返回 disabled 时卡片仍显示未启用。
  cardData = { ...cardData, enabled: false, status: 'disabled', has_update: false };
  const renderedDisabled = cardContext.__render();
  assert.ok(renderedDisabled.includes('>未启用<'), '后端 disabled 态卡片显示未启用');

  // 更新日志统一剥离行首 Markdown 列表前缀，避免出现「• - xxx」双重列表符。
  cardData = { ...cardData, enabled: true, status: 'update_available', has_update: true, notes_lines: ['- 第一条', '• - 第二条', '1. 第三条'] };
  const renderedNotes = cardContext.__render();
  const noteItems = [...renderedNotes.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(match => match[1]);
  assert.deepEqual(noteItems, ['第一条', '第二条', '第三条'], 'notes_lines 行首列表前缀应被统一剥离');
  for (const item of noteItems) {
    assert.ok(!/^\s*[-*•]/.test(item), '列表项不得残留行首列表符：' + item);
    assert.ok(!/^\s*\d+[.)]/.test(item), '列表项不得残留有序列表前缀：' + item);
  }
}

function testSettingsAndSearchContract() {
  assert.ok(source41.includes('id="hubUpdateCard"'), '41 包含 #hubUpdateCard');
  assert.ok(source41.includes('Hub 服务端更新'), '41 包含 Hub 服务端更新卡片标题');
  const indexLine = source41.split('\n').find(line => line.includes("anchor: 'hub_update'"));
  assert.ok(indexLine, '跨页搜索索引包含 hub_update');
  for (const keyword of ['Hub 更新', '服务端版本', '新版本提醒', 'GitHub Release', 'upgrade.sh', '升级命令', '更新', '版本', 'Hub', 'GitHub', '升级']) {
    assert.ok(indexLine.includes(keyword), '搜索关键词缺少：' + keyword);
  }
  assert.match(source41, /renderV2SecurityContent[\s\S]*renderHubUpdateCardHtml/, '安全与客户端子页渲染 Hub 卡片');
  assert.match(source41, /data-hub-update-action="check"/);
  assert.match(source41, /force=1|checkHubUpdate\(true, \{ manual: true \}\)/, '立即检查走 force=1');
  assert.match(source41, /copyV2Text\(text\)/);
  assert.match(source41, /data-hub-update-copy=/);
  assert.match(source41, /data-hub-update-action="restore-ignored"/);
  assert.match(source41, /target="_blank" rel="noopener noreferrer"/);
  assert.match(source41, /data-hub-update-form/);
  assert.match(source41, /data-hub-update-action/);
  assert.match(source82, /\/api\/hub\/update\$\{useForce \? '\?force=1' : ''\}/);
  assert.match(source82, /\/api\/hub\/update\/config/);
  assert.match(source82, /method: 'PUT'/);
  assert.match(source82, /4000/);
  assert.match(source82, /6 \* 60 \* 60 \* 1000/);
  assert.match(source82, /24 \* 60 \* 60 \* 1000/);
}

function testCssContract() {
  assert.ok(!/transition\s*:\s*all\b/i.test(css), '禁止 transition: all');
  // 构建后 static/app.css 会移除注释，这里用稳定的选择器定位 Hub 更新样式块。
  const hubCss = between(css, '.hub-update-banner {', '.composer-island {');
  assert.ok(!/backdrop-filter/i.test(hubCss), 'Hub 更新样式不使用毛玻璃');
  assert.ok(!/gradient\(/i.test(hubCss), 'Hub 更新样式不使用渐变');
  assert.ok(!/ease-in\b/i.test(hubCss), 'Hub 更新样式不使用 ease-in');
  assert.match(hubCss, /:root\[data-theme="dark"\] \.hub-update-banner/);
  assert.match(hubCss, /white-space:\s*nowrap/);
  assert.match(hubCss, /flex-shrink:\s*0/);
  assert.match(hubCss, /touch-action:\s*manipulation/);
  assert.match(hubCss, /user-select:\s*none/);
  assert.match(hubCss, /overflow-wrap:\s*anywhere/);
  assert.match(hubCss, /overflow-x:\s*auto/);
  assert.match(hubCss, /min-width:\s*0/);
  assert.match(hubCss, /@media \(max-width: 640px\)/);
  const primaryRule = css.match(/\.context-nudge-btn\.is-primary\s*\{[^}]*\}/);
  assert.ok(primaryRule, '存在 .context-nudge-btn.is-primary 规则');
  assert.match(primaryRule[0], /color:\s*var\(--accent-ink,\s*#fff\)/, '主按钮文字使用 --accent-ink 变量以适配亮/暗主题');
  assert.ok(!/color:\s*#fff\b/i.test(primaryRule[0]), '主按钮文字不得硬编码 #fff');
  const bannerPrimaryRule = css.match(/\.hub-update-banner\s+\.context-nudge-btn\.is-primary\s*\{[^}]*\}/);
  assert.ok(bannerPrimaryRule, '存在 .hub-update-banner .context-nudge-btn.is-primary 规则');
  assert.match(bannerPrimaryRule[0], /color:\s*var\(--accent-ink,\s*#fff\)/, '横幅主按钮文字使用 --accent-ink 变量');
  assert.ok(!/color:\s*#fff\b/i.test(bannerPrimaryRule[0]), '横幅主按钮文字不得硬编码 #fff');

  // 解析 Hub 样式块，确保所有 :hover 规则都位于精确指针媒体查询内。
  const stack = [];
  let buffer = '';
  for (let i = 0; i < hubCss.length; i++) {
    const ch = hubCss[i];
    if (ch === '{') {
      const prelude = buffer.trim();
      buffer = '';
      const isMedia = prelude.startsWith('@media');
      const guarded = isMedia && /hover:\s*hover/.test(prelude) && /pointer:\s*fine/.test(prelude);
      if (!isMedia && /:hover/.test(prelude)) {
        assert.ok(stack.some(item => item.isMedia && item.guarded), ':hover 必须包裹在 @media (hover: hover) and (pointer: fine) 内：' + prelude);
      }
      stack.push({ isMedia, guarded });
    } else if (ch === '}') {
      stack.pop();
      buffer = '';
    } else {
      buffer += ch;
    }
  }
  assert.equal(stack.length, 0, 'Hub 样式块花括号配平');
}

async function main() {
  await testHtmlMarkup();
  await testBannerVisibilityAndActions();
  await testSilentErrorsAndConfig();
  await testFieldAlignmentAndStateBoundaries();
  await testMonitorLifecycle();
  await testXssAndUrlSafety();
  testSettingsAndSearchContract();
  testCssContract();
  console.log('通过｜Hub 更新横幅 DOM、发布页新标签页与 4 秒延迟/6 小时复检生命周期');
  console.log('通过｜有新版展示、忽略版本、24h 稍后、客户端横幅不叠显与离线/关闭静默');
  console.log('通过｜设置卡片、跨页搜索索引、三类升级命令复制与 Release 链接安全转义');
  console.log('通过｜远端 Release 文案 XSS 防护、URL 白名单与无 transition:all / 受限 hover 样式契约');
}

main().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
