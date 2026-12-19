'use strict';
// 阶段六：右侧工作台浏览器观察窗（static/src/97_browser_preview_panel.js）前端契约测试。
// 轻量 DOM 桩 + vm 加载真实源码，验证渲染转义、XSS 防护、灯箱交互、跨会话隔离与空状态。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const modulePath = path.join(root, 'static/src/97_browser_preview_panel.js');
const source = fs.readFileSync(modulePath, 'utf8');

function makeClassList() {
  const set = new Set();
  return {
    add(...names) { names.forEach((n) => set.add(n)); },
    remove(...names) { names.forEach((n) => set.delete(n)); },
    toggle(name, force) {
      const on = force === undefined ? !set.has(name) : Boolean(force);
      if (on) set.add(name); else set.delete(name);
      return on;
    },
    contains(name) { return set.has(name); },
  };
}

function boot() {
  const docListeners = {};
  let doc = null;

  function createElement(tag) {
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      nodeType: 1,
      id: '',
      className: '',
      hidden: false,
      innerHTML: '',
      textContent: '',
      src: '',
      alt: '',
      style: {},
      dataset: {},
      attrs: {},
      children: [],
      parentNode: null,
      listeners: {},
      classList: makeClassList(),
      setAttribute(name, value) { this.attrs[name] = String(value); },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
      addEventListener(type, fn) {
        (this.listeners[type] || (this.listeners[type] = [])).push(fn);
      },
      removeEventListener(type, fn) {
        const list = this.listeners[type];
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      appendChild(child) {
        if (!child) return child;
        child.parentNode = this;
        this.children.push(child);
        if (child.id) doc._byId[child.id] = child;
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        if (child) child.parentNode = null;
        return child;
      },
      querySelector(selector) {
        if (selector === '.tbp-lb-img') return this._lbImg || null;
        if (selector === '.tbp-lb-cap') return this._lbCap || null;
        return null;
      },
    };
    if (String(tag).toLowerCase() === 'div') {
      el._lbImg = createElement('img');
      el._lbCap = createElement('figcaption');
    }
    return el;
  }

  doc = {
    _byId: {},
    readyState: 'complete',
    addEventListener(type, fn) { (docListeners[type] || (docListeners[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      const list = docListeners[type];
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    createElement,
    getElementById(id) { return doc._byId[id] || null; },
    dispatchKey(key) {
      let prevented = false;
      for (const fn of (docListeners.keydown || []).slice()) {
        fn({ key, preventDefault() { prevented = true; } });
      }
      return prevented;
    },
  };
  doc.head = createElement('head');
  doc.body = createElement('body');
  doc.documentElement = createElement('html');

  const threadData = {};
  const failUrls = {};
  const fetches = [];

  async function fakeFetch(input, opts) {
    const url = String(input);
    const method = (opts && opts.method) || 'GET';
    fetches.push({ url, method });
    if (failUrls[method + ' ' + url]) {
      return { ok: false, status: 500, json: async () => ({}) };
    }
    const prefix = '/api/browser-preview/';
    if (url.startsWith(prefix)) {
      const tid = decodeURIComponent(url.slice(prefix.length));
      if (method === 'GET') {
        const data = threadData[tid] || { latest: null, history: [] };
        return { ok: true, status: 200, json: async () => data };
      }
      if (method === 'DELETE') {
        delete threadData[tid];
        return { ok: true, status: 200, json: async () => ({ thread_id: tid, deleted: 1 }) };
      }
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }

  const ctx = {
    window: {},
    document: doc,
    fetch: fakeFetch,
    console,
    setTimeout,
    clearTimeout,
    WeakSet,
    encodeURIComponent,
    decodeURIComponent,
  };
  vm.runInNewContext(source, ctx, { filename: '97_browser_preview_panel.js' });
  const api = ctx.window.TailAIBrowserPreview;

  function fakeContainer() {
    return {
      innerHTML: '',
      isConnected: true,
      listeners: {},
      addEventListener(type, fn) {
        (this.listeners[type] || (this.listeners[type] = [])).push(fn);
      },
      click(action, dataset) {
        const attrs = Object.assign({ tbpAction: action }, dataset || {});
        const btn = {
          dataset: attrs,
          closest(sel) { return sel === '[data-tbp-action]' ? btn : null; },
        };
        const target = { closest(sel) { return sel === '[data-tbp-action]' ? btn : null; } };
        for (const fn of (this.listeners.click || []).slice()) fn({ target });
      },
    };
  }

  return { api, doc, fetches, threadData, failUrls, fakeContainer };
}

function dispatchClick(el, target) {
  for (const fn of (el.listeners.click || []).slice()) fn({ target });
}

function countMatches(text, re) {
  const m = text.match(re);
  return m ? m.length : 0;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSnapshot(overrides = {}) {
  return Object.assign({
    snapshot_id: 's1',
    thread_id: 't1',
    url: 'https://example.test/demo',
    title: '演示页面',
    viewport: { width: 1440, height: 900, label: 'desktop' },
    image_url: '/api/browser-preview/t1/image/s1.png',
    thumb_url: '/api/browser-preview/t1/image/s1.thumb.png',
    created_at: 1730000000,
    console_errors: [],
    network_failures: [],
    history_count: 1,
  }, overrides);
}

const cases = [];
function test(name, fn) { cases.push([name, fn]); }

function ws(api, snapshot, threadId) {
  return api.handleWsEvent({
    type: 'browser_preview_update',
    thread_id: threadId || snapshot.thread_id,
    snapshot,
  });
}

test('源码静态约束：无外部页面框架嵌入、无全属性过渡、含防横溢与精细指针媒体查询', () => {
  assert.doesNotMatch(source, /<iframe\b/i);
  assert.doesNotMatch(source, /transition\s*:\s*all\b/i);
  assert.doesNotMatch(source, /backdrop-filter/i);
  assert.match(source, /overflow-wrap\s*:\s*anywhere/);
  assert.match(source, /min-width\s*:\s*0/);
  assert.match(source, /@media\s*\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)/);
  assert.match(source, /window\.TailAIBrowserPreview\s*=/);
  assert.match(source, /console_errors/);
  assert.match(source, /network_failures/);
});

test('空状态：无快照时 hasActivity 为 false 且展示紧凑空态，挂载不产生横向结构', () => {
  const { api, fakeContainer } = boot();
  assert.equal(typeof api, 'object');
  for (const name of ['loadThread', 'handleWsEvent', 'hasActivity', 'mount', 'renderHtml',
    'openLightbox', 'closeLightbox', 'clearThread', 'init', 'destroy']) {
    assert.equal(typeof api[name], 'function', '缺少导出方法 ' + name);
  }
  assert.equal(typeof api.state, 'object');
  assert.equal(api.hasActivity('t1'), false);
  const html = api.renderHtml('t1');
  assert.match(html, /class="tbp-empty"/);
  assert.match(html, /暂无浏览器观察画面/);
  assert.doesNotMatch(html, /<img\b/i);
  assert.doesNotMatch(html, /<iframe\b/i);
  const container = fakeContainer();
  assert.equal(api.mount(container, 't1'), true);
  assert.match(container.innerHTML, /class="tbp-empty"/);
  assert.equal(api.hasActivity('t1'), false);
  assert.equal(api.state.lightboxUrl, '');
});

test('WS 增量渲染：地址栏/视口/截图/报错折叠与 XSS 全量转义', () => {
  const { api, fakeContainer } = boot();
  const container = fakeContainer();
  api.mount(container, 't1');
  const updates = [];
  api.onUpdate((payload) => updates.push(payload));

  const longSuffix = 'a'.repeat(300);
  const consoleErrors = [];
  for (let i = 0; i < 25; i++) {
    consoleErrors.push({
      level: i % 2 ? 'warning' : 'error',
      message: 'msg-' + i + '-end <script>alert("' + i + '")</script> & "q"',
      source: 'app-' + i + '.js <x>',
      ts: 1730000000 + i,
    });
  }
  const netFailures = [];
  for (let i = 0; i < 25; i++) {
    netFailures.push({
      url: 'https://api.test/fail/' + i + '?q=<img src=x onerror=alert(' + i + ')>&long=' + 'b'.repeat(120),
      method: 'get',
      status: i === 24 ? null : 500 + i,
      error: 'net-fail-' + i + '-end <b>bad</b>',
      ts: 1730000000 + i,
    });
  }
  const snapshot = makeSnapshot({
    snapshot_id: 's1',
    url: 'https://example.test/<script>alert(1)</script>?q=" onmouseover="alert(2)"&x=' + longSuffix,
    title: '</title><img src=x onerror=alert(3)>',
    image_url: '/api/browser-preview/t1/image/s1.png?x=<svg/onload=alert(4)>',
    thumb_url: '/api/browser-preview/t1/image/s1.thumb.png',
    console_errors: consoleErrors,
    network_failures: netFailures,
    history_count: 1,
  });

  assert.equal(api.handleWsEvent({ type: 'other' }), false);
  assert.equal(api.handleWsEvent(null), false);
  assert.equal(ws(api, snapshot), true);

  assert.equal(api.hasActivity('t1'), true);
  const html = container.innerHTML;
  assert.match(html, /class="tbp-root"/);
  // 严禁出现裸脚本/裸注入标签
  assert.doesNotMatch(html, /<script/i);
  assert.ok(!html.includes('</title><img'));
  assert.ok(!html.includes('<img src=x'));
  // 地址栏与标题被严格转义
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&quot; onmouseover=&quot;alert(2)&quot;'));
  assert.ok(html.includes('&lt;/title&gt;&lt;img src=x onerror=alert(3)&gt;'));
  assert.ok(html.includes('https://example.test/&lt;script&gt;'));
  // 视口胶囊标签与尺寸
  assert.ok(html.includes('桌面 1440×900'));
  assert.match(html, /class="tbp-vp"/);
  // 主截图：仅 <img>，无 iframe，带 alt/loading/点击放大提示
  assert.match(html, /<img class="tbp-shot-img" src="\/api\/browser-preview\/t1\/image\/s1\.png\?x=&lt;svg\/onload=alert\(4\)&gt;"/);
  assert.ok(html.includes('alt="页面截图：'));
  assert.ok(html.includes('loading="lazy"'));
  assert.ok(html.includes('title="点击放大查看"'));
  assert.ok(html.includes('data-tbp-action="zoom"'));
  assert.ok(html.includes('点击放大'));
  assert.doesNotMatch(html, /<iframe\b/i);
  // 默认折叠：仅数量徽标，不下发报错正文
  assert.ok(html.includes('data-tbp-action="toggle-errors"'));
  assert.ok(html.includes('aria-expanded="false"'));
  assert.ok(html.includes('Console 20'));
  assert.ok(html.includes('Network 20'));
  assert.ok(!html.includes('msg-24-end'));
  assert.ok(!html.includes('net-fail-24-end'));

  // 展开折叠列表：最多最近 20 条，全部转义且长链接可折行
  container.click('toggle-errors');
  assert.equal(api.state.consoleExpanded.t1, true);
  const expanded = container.innerHTML;
  assert.ok(expanded.includes('aria-expanded="true"'));
  assert.ok(expanded.includes('tbp-err-body'));
  assert.equal(countMatches(expanded, /<li class="tbp-err-row /g), 20);
  assert.equal(countMatches(expanded, /<li class="tbp-net-row"/g), 20);
  assert.ok(expanded.includes('msg-24-end'));
  assert.ok(expanded.includes('msg-5-end'));
  assert.ok(!expanded.includes('msg-4-end'));
  assert.ok(expanded.includes('net-fail-24-end'));
  assert.ok(!expanded.includes('net-fail-4-end'));
  assert.ok(expanded.includes('&lt;script&gt;alert(&quot;24&quot;)&lt;/script&gt;'));
  assert.ok(expanded.includes('&lt;b&gt;bad&lt;/b&gt;'));
  assert.ok(expanded.includes('&lt;img src=x onerror=alert(24)&gt;'));
  assert.ok(expanded.includes('tbp-net-status">ERR</span>'));
  assert.ok(expanded.includes('b'.repeat(120)));
  assert.doesNotMatch(expanded, /<script/i);
  assert.doesNotMatch(expanded, /<iframe\b/i);

  // 通知回调仅针对活跃会话触发一次
  assert.equal(updates.length, 1);
  assert.equal(updates[0].thread_id, 't1');
  assert.equal(updates[0].hasActivity, true);
  assert.equal(updates[0].snapshot.snapshot_id, 's1');

  // 三种视口标签映射
  ws(api, makeSnapshot({
    snapshot_id: 'ip1', thread_id: 't_ipad',
    viewport: { width: 820, height: 1180, label: 'ipad' },
    image_url: '/api/browser-preview/t_ipad/image/ip1.png',
    thumb_url: '/api/browser-preview/t_ipad/image/ip1.thumb.png',
  }));
  ws(api, makeSnapshot({
    snapshot_id: 'ph1', thread_id: 't_mobile',
    viewport: { width: 390, height: 844, label: 'mobile' },
    image_url: '/api/browser-preview/t_mobile/image/ph1.png',
    thumb_url: '/api/browser-preview/t_mobile/image/ph1.thumb.png',
  }));
  assert.ok(api.renderHtml('t_ipad').includes('iPad 820×1180'));
  assert.ok(api.renderHtml('t_mobile').includes('手机 390×844'));
});

test('历史缩略条最多 10 张，并可切回查看旧快照', () => {
  const { api, fakeContainer } = boot();
  const container = fakeContainer();
  api.mount(container, 't1');
  for (let i = 1; i <= 12; i++) {
    ws(api, makeSnapshot({
      snapshot_id: 's' + i,
      title: '页面 ' + i,
      image_url: '/api/browser-preview/t1/image/s' + i + '.png',
      thumb_url: '/api/browser-preview/t1/image/s' + i + '.thumb.png',
      created_at: 1730000000 + i,
      history_count: i,
    }));
  }
  assert.equal(api.state.threads.t1.history.length, 10);
  assert.equal(api.state.threads.t1.latest.snapshot_id, 's12');
  const html = container.innerHTML;
  assert.equal(countMatches(html, /class="tbp-thumb(?!s|-)/g), 10);
  assert.ok(html.includes('s12.thumb.png'));
  assert.ok(html.includes('s3.thumb.png'));
  assert.ok(!html.includes('s2.thumb.png'));
  assert.match(html, /class="tbp-shot-img" src="\/api\/browser-preview\/t1\/image\/s12\.png"/);

  container.click('select', { tbpSnap: 's11' });
  assert.equal(api.state.threads.t1.selectedId, 's11');
  const switched = container.innerHTML;
  assert.match(switched, /class="tbp-shot-img" src="\/api\/browser-preview\/t1\/image\/s11\.png"/);
  assert.equal(countMatches(switched, /tbp-thumb is-on/g), 1);
  assert.ok(switched.includes('data-tbp-snap="s11"'));

  // 不存在的快照 id 不应切走
  container.click('select', { tbpSnap: 'not-exist' });
  assert.equal(api.state.threads.t1.selectedId, 's11');
});

test('灯箱：点击打开、关闭按钮/遮罩/Esc 关闭、首帧 pointer-events:none', async () => {
  const { api, doc } = boot();
  assert.equal(api.openLightbox('javascript:alert(1)', 'x'), false);
  assert.equal(api.openLightbox('', 'x'), false);
  assert.equal(api.state.lightboxUrl, '');

  assert.equal(api.openLightbox('/api/browser-preview/t1/image/s1.png', '<b>页面标题</b>'), true);
  assert.equal(api.state.lightboxUrl, '/api/browser-preview/t1/image/s1.png');
  assert.equal(api.state.lightboxCaption, '<b>页面标题</b>');
  const overlay = doc.getElementById('tbpLightbox');
  assert.ok(overlay, '应创建灯箱遮罩');
  assert.equal(overlay.hidden, false);
  assert.equal(overlay.style.pointerEvents, '');
  assert.equal(overlay._lbImg.src, '/api/browser-preview/t1/image/s1.png');
  assert.equal(overlay._lbCap.textContent, '<b>页面标题</b>');

  // 关闭按钮
  const closeBtn = {
    dataset: { tbpAction: 'close-lightbox' },
    closest(sel) { return sel === '[data-tbp-action]' ? closeBtn : null; },
  };
  dispatchClick(overlay, { closest(sel) { return sel === '[data-tbp-action]' ? closeBtn : null; } });
  assert.equal(api.state.lightboxUrl, '');
  assert.equal(overlay.style.pointerEvents, 'none');
  assert.equal(overlay.classList.contains('is-leaving'), true);
  assert.equal(overlay.hidden, false, '退场首帧仍保留节点但不可命中');
  await sleep(220);
  assert.equal(overlay.hidden, true);
  assert.equal(overlay.style.pointerEvents, '');
  assert.equal(overlay.classList.contains('is-leaving'), false);

  // 点遮罩关闭
  api.openLightbox('/api/browser-preview/t1/image/s2.png', '第二张');
  dispatchClick(overlay, overlay);
  assert.equal(api.state.lightboxUrl, '');
  assert.equal(overlay.style.pointerEvents, 'none');
  await sleep(220);
  assert.equal(overlay.hidden, true);

  // Esc 关闭
  api.openLightbox('/api/browser-preview/t1/image/s3.png', '第三张');
  const prevented = doc.dispatchKey('Escape');
  assert.equal(prevented, true);
  assert.equal(api.state.lightboxUrl, '');
  assert.equal(overlay.style.pointerEvents, 'none');
  await sleep(220);
  assert.equal(overlay.hidden, true);
});

test('跨 thread_id 严格隔离、clearThread 与 loadThread 重绘', async () => {
  const { api, doc, fetches, threadData, failUrls, fakeContainer } = boot();
  const c1 = fakeContainer();
  api.mount(c1, 't1');
  const updates = [];
  api.onUpdate((payload) => updates.push(payload));

  ws(api, makeSnapshot({ snapshot_id: 't1s1', thread_id: 't1' }));
  assert.equal(updates.length, 1);
  const before = c1.innerHTML;
  // 跨会话事件：写入 t2 缓存，但不影响活跃会话 t1 的 DOM 与回调
  ws(api, makeSnapshot({
    snapshot_id: 't2s1',
    thread_id: 't2',
    url: 'https://other.test/',
    title: '其它会话',
    image_url: '/api/browser-preview/t2/image/t2s1.png',
    thumb_url: '/api/browser-preview/t2/image/t2s1.thumb.png',
  }));
  assert.equal(c1.innerHTML, before);
  assert.equal(api.state.threads.t1.latest.snapshot_id, 't1s1');
  assert.equal(api.state.threads.t2.latest.snapshot_id, 't2s1');
  assert.equal(updates.length, 1);
  assert.equal(api.hasActivity('t1'), true);
  assert.equal(api.hasActivity('t2'), true);
  assert.equal(api.hasActivity('t3'), false);
  assert.equal(api.state.consoleExpanded.t2, undefined);

  // 清除 t1：调用 DELETE 并重置视图为空态
  const ok = await api.clearThread('t1');
  assert.equal(ok, true);
  assert.ok(fetches.some((f) => f.method === 'DELETE' && f.url === '/api/browser-preview/t1'));
  assert.equal(api.hasActivity('t1'), false);
  assert.match(c1.innerHTML, /class="tbp-empty"/);
  assert.equal(api.hasActivity('t2'), true, '清除 t1 不得影响其它会话缓存');
  const lastUpdate = updates[updates.length - 1];
  assert.equal(lastUpdate.thread_id, 't1');
  assert.equal(lastUpdate.snapshot, null);
  assert.equal(lastUpdate.hasActivity, false);

  // loadThread：GET 接口数据并重绘已挂载容器
  const c4 = fakeContainer();
  api.mount(c4, 't4');
  const loadedLatest = makeSnapshot({
    snapshot_id: 'l1',
    thread_id: 't4',
    url: 'https://loaded.test/<script>x</script>',
    title: '已加载页面',
    viewport: { width: 1024, height: 768, label: 'ipad' },
    image_url: '/api/browser-preview/t4/image/l1.png',
    thumb_url: '/api/browser-preview/t4/image/l1.thumb.png',
    created_at: 1730001000,
    history_count: 2,
  });
  threadData.t4 = {
    latest: loadedLatest,
    history: [
      loadedLatest,
      makeSnapshot({
        snapshot_id: 'l0',
        thread_id: 't4',
        url: 'https://loaded.test/old',
        title: '旧页面',
        image_url: '/api/browser-preview/t4/image/l0.png',
        thumb_url: '/api/browser-preview/t4/image/l0.thumb.png',
        created_at: 1730000000,
        history_count: 2,
      }),
    ],
  };
  const loaded = await api.loadThread('t4');
  assert.ok(loaded && loaded.latest);
  assert.ok(fetches.some((f) => f.method === 'GET' && f.url === '/api/browser-preview/t4'));
  assert.equal(api.state.threads.t4.latest.snapshot_id, 'l1');
  assert.equal(api.state.threads.t4.history.length, 2);
  assert.equal(api.hasActivity('t4'), true);
  assert.ok(c4.innerHTML.includes('已加载页面'));
  assert.ok(c4.innerHTML.includes('iPad 1024×768'));
  assert.ok(c4.innerHTML.includes('https://loaded.test/&lt;script&gt;x&lt;/script&gt;'));
  assert.doesNotMatch(c4.innerHTML, /<script/i);
  assert.equal(countMatches(c4.innerHTML, /class="tbp-thumb(?!s|-)/g), 2);

  // 拉取失败静默保留，不创建活动
  failUrls['GET /api/browser-preview/t_bad'] = true;
  const bad = await api.loadThread('t_bad');
  assert.equal(bad, null);
  assert.equal(api.hasActivity('t_bad'), false);

  // 清理灯箱状态
  api.destroy();
  assert.equal(doc.getElementById('tbpLightbox'), null);
});

async function main() {
  let failed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log('PASS ' + name);
    } catch (err) {
      failed += 1;
      console.error('FAIL ' + name);
      console.error(err && err.stack ? err.stack : err);
    }
  }
  if (failed) {
    console.error(failed + ' test(s) failed');
    process.exit(1);
  }
  console.log('All ' + cases.length + ' browser preview UI tests passed.');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
