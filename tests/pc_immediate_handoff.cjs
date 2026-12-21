const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '../static', file), 'utf8');
const plain = (v) => JSON.parse(JSON.stringify(v));
const html = read('index.html');
const css = read('app.css');
const js = read('app.js');

// 1. 静态标记、资源版本号与 CSS 配对校验
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
assert.equal(new Set(ids).size, ids.length, 'HTML 存在重复 id');
assert.match(html, /id="pcsModeABtn"[^>]*>\s*立即云端接力 \(A\)\s*<\/button>/);
assert.match(css, /\.pcs-mode-btn:disabled\s*\{/);
assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'CSS 花括号未配对');

for (const file of ['app.css', 'app.js']) {
  const asset = [...html.matchAll(/(?:href|src)="(\/static\/[^"?]+\?[^"]+)"/g)]
    .map((m) => new URL(m[1].replaceAll('&amp;', '&'), 'https://local.invalid'))
    .find((u) => u.pathname === '/static/' + file);
  assert.ok(asset, `缺少资源 ${file}`);
  assert.deepEqual(asset.searchParams.getAll('pchandoff'), ['1']);
}

function makeNode(id) {
  const classes = new Set();
  const attrs = {};
  const handlers = {};
  return {
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    title: '',
    placeholder: '',
    hidden: false,
    disabled: false,
    style: { setProperty() {}, removeProperty() {} },
    dataset: {},
    classList: {
      add: (...list) => list.forEach((c) => classes.add(c)),
      remove: (...list) => list.forEach((c) => classes.delete(c)),
      toggle(c, force) {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
          return classes.has(c);
        }
        if (force) classes.add(c);
        else classes.delete(c);
        return Boolean(force);
      },
      contains: (c) => classes.has(c),
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k]; },
    removeAttribute(k) { delete attrs[k]; },
    addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
    async fire(type, ev = {}) { for (const fn of handlers[type] || []) await fn(ev); },
    focus() { this._focused = true; },
    replaceChildren() {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    scrollIntoView() {},
  };
}

function bootEnv(apiHandler) {
  const nodes = Object.fromEntries(ids.map((id) => [id, makeNode(id)]));
  nodes.modelPopover.hidden = true;
  const toasts = [];
  const wsEvents = { closedPc: 0, connectedThread: [] };
  const remembered = [];
  const storedDrafts = new Map();
  const calls = [];
  const fakeLocal = new Map();
  const fakeSession = new Map();

  const ctx = vm.createContext({
    console,
    URL,
    URLSearchParams,
    Map,
    Set,
    WeakMap,
    Promise,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Error,
    TypeError,
    RegExp,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => fn(),
    performance: { now: () => 1000 },
    crypto: { getRandomValues: (arr) => arr.fill(7) },
    CSS: { escape: (s) => String(s) },
    Event: class { constructor(type) { this.type = type; } },
    matchMedia: () => ({ matches: false }),
    location: { protocol: 'https:', host: 'ai.local', pathname: '/', search: '', href: 'https://ai.local/' },
    history: { replaceState() {}, pushState() {} },
    navigator: { userAgent: 'node', platform: 'Linux', maxTouchPoints: 0 },
    localStorage: {
      getItem: (k) => (fakeLocal.has(k) ? fakeLocal.get(k) : null),
      setItem: (k, v) => fakeLocal.set(k, String(v)),
      removeItem: (k) => fakeLocal.delete(k),
    },
    sessionStorage: {
      getItem: (k) => (fakeSession.has(k) ? fakeSession.get(k) : null),
      setItem: (k, v) => fakeSession.set(k, String(v)),
      removeItem: (k) => fakeSession.delete(k),
    },
    MutationObserver: class { observe() {} },
    WebSocket: class {
      constructor(url) { this.url = url; wsEvents.connectedThread.push(url); }
      close() {}
    },
    window: { innerWidth: 1440, innerHeight: 900, addEventListener() {}, visualViewport: null },
    innerWidth: 1440,
    innerHeight: 900,
    document: {
      documentElement: makeNode('html'),
      body: makeNode('body'),
      visibilityState: 'visible',
      activeElement: null,
      getElementById: (id) => nodes[id] || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => makeNode(tag),
      addEventListener() {},
    },
  });
  ctx.window.document = ctx.document;
  ctx.window.location = ctx.location;
  ctx.window.history = ctx.history;
  ctx.window.matchMedia = ctx.matchMedia;
  ctx.globalThis = ctx;

  const injected = js.replace(
    '  init();',
    `  apiFetch = async (url, opts = {}) => {
      const parsedBody = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url, method: opts.method || 'GET', body: parsedBody });
      return await __apiHandler(url, opts, parsedBody);
    };
    showToast = (msg) => { toasts.push(String(msg)); };
    closePcSessionWs = () => { wsEvents.closedPc += 1; };
    connectThreadWs = (tid) => { wsEvents.connectedThread.push(tid); };
    renderThreads = () => {};
    renderStream = () => {};
    renderQuoteTray = () => {};
    scrollBottom = () => {};
    updateHistoryLocation = () => {};
    rememberOpen = (id, isPc) => { remembered.push({ id, isPc }); };
    const origStoreDraft = storeDraft;
    storeDraft = (k, t, a, q) => { storedDrafts.set(k, { text: t, quotes: q }); return origStoreDraft(k, t, a, q); };
    bindEvents();
    globalThis.__api = { state, syncPcStatusUI, syncComposerActions, sendOrStop, handoffActivePcSession, detailCache };`
  );
  ctx.calls = calls;
  ctx.toasts = toasts;
  ctx.wsEvents = wsEvents;
  ctx.remembered = remembered;
  ctx.storedDrafts = storedDrafts;
  ctx.__apiHandler = apiHandler;
  vm.runInContext(injected, ctx, { filename: 'static/app.js' });
  return { nodes, toasts, wsEvents, remembered, storedDrafts, calls, api: ctx.__api };
}

async function run() {
  // 场景 1：新版后端，本机模式 B 运行中点击按钮 -> 立即接管转云端、迁移草稿、防重复点击
  {
    let resolveHandoff;
    const env = bootEnv(async (url, opts, body) => {
      if (url.endsWith('/handoff')) {
        return await new Promise((resolve) => { resolveHandoff = resolve; });
      }
      throw new Error('unexpected url: ' + url);
    });
    const { state } = env.api;
    state.sideScope = 'pc';
    state.pcTargetMode = 'B';
    state.selectedEngine = 'codex';
    state.selectedModel = 'gpt-6.2-astra';
    state.selectedEffort = 'high';
    state.workspaceDir = '/data/apps/tail-ai-hub/workspaces/default';
    state.pcHosts = [{ host_id: 'pc1', online: true, mode: 'B', ws_connected: true }];
    const pcSess = { id: 'pc:pc1:codex:run1', engine: 'codex', workspace_dir: 'C:/repo', running: true, active_turn_id: 'r1' };
    state.pcSessions = [pcSess];
    state.activePcSessionId = pcSess.id;
    state.activePcSession = pcSess;
    state.messages = [
      { id: 1, role: 'user', content: '重构路由', status: 'done' },
      { id: 2, role: 'assistant', content: '已完成第一步', status: 'streaming' },
    ];
    env.nodes.promptInput.value = '还没发完的草稿';
    env.api.syncPcStatusUI();
    assert.equal(env.nodes.pcsModeABtn.textContent, '立即转云端继续 (A)');
    assert.equal(env.nodes.pcsModeABtn.disabled, false);

    // 连续触发两次点击，只应发出 1 个 /handoff 请求
    const p1 = env.nodes.pcsModeABtn.fire('click');
    const p2 = env.nodes.pcsModeABtn.fire('click');
    assert.equal(env.nodes.pcsModeABtn.disabled, true);
    assert.equal(env.nodes.pcsModeABtn.textContent, '正在转入云端…');
    assert.equal(env.calls.length, 1);
    assert.equal(env.calls[0].url, '/api/pc/sessions/pc%3Apc1%3Acodex%3Arun1/handoff');
    assert.equal(env.calls[0].body.resume_pending, true);
    assert.equal(env.calls[0].body.takeover_running, true);
    assert.equal(env.calls[0].body.text, '');

    resolveHandoff({
      ok: true,
      handoff_handled_takeover: true,
      handoff_action: 'took_over_running',
      was_running: true,
      pc_stopped: true,
      stop_warning: '',
      thread: { id: 'cloud-t1', title: '[PC接力] 重构路由', running: true },
      messages: [
        { id: 10, role: 'user', content: '重构路由', status: 'done' },
        { id: 11, role: 'assistant', content: '已完成第一步', status: 'cancelled' },
        { id: 12, role: 'user', content: '已从本机转至云端接力...', status: 'done' },
        { id: 13, role: 'assistant', content: '', status: 'streaming' },
      ],
      started: { assistant_message: { id: 13, role: 'assistant', status: 'streaming' } },
    });
    await Promise.all([p1, p2]);
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(state.sideScope, 'cloud');
    assert.equal(state.activePcSessionId, null);
    assert.equal(state.activeThreadId, 'cloud-t1');
    assert.equal(state.activeThread.running, true);
    assert.equal(pcSess.imported_thread_id, 'cloud-t1');
    assert.equal(pcSess.running, false);
    assert.equal(env.wsEvents.closedPc, 1);
    assert.deepEqual(plain(env.wsEvents.connectedThread), ['cloud-t1']);
    assert.deepEqual(plain(env.remembered), [{ id: 'cloud-t1', isPc: false }]);
    assert.equal(env.storedDrafts.get('cloud-t1').text, '还没发完的草稿');
    assert.equal(env.nodes.promptInput.value, '还没发完的草稿');
    assert.equal(env.toasts.at(-1), '已停止本机运行并转至云端继续执行');
  }

  // 场景 2：旧后端兜底（无 handoff_handled_takeover），末尾为未回复用户消息（截图场景）
  {
    const env = bootEnv(async (url) => {
      if (url.endsWith('/handoff')) {
        return {
          ok: true,
          thread: { id: 'cloud-old-1', title: '[PC接力] 待回复' },
          messages: [
            { id: 101, role: 'user', content: '给几个方案', status: 'done' },
            { id: 102, role: 'assistant', content: '方案 1/2/3', status: 'done' },
            { id: 103, role: 'user', content: '这几个全部做一下', status: 'done' },
          ],
          started: null,
        };
      }
      if (url === '/api/threads/cloud-old-1/messages/103/regenerate') {
        return {
          thread: { id: 'cloud-old-1', title: '[PC接力] 待回复', running: true },
          user_message: { id: 103, role: 'user', content: '这几个全部做一下', status: 'done' },
          assistant_message: { id: 104, role: 'assistant', content: '', status: 'streaming' },
        };
      }
      throw new Error('unexpected url: ' + url);
    });
    const { state } = env.api;
    state.sideScope = 'pc';
    state.pcTargetMode = 'A';
    state.selectedEngine = 'agy';
    state.activePcSessionId = 'pc:pc1:agy:pending1';
    state.activePcSession = { id: 'pc:pc1:agy:pending1', engine: 'agy', running: false };
    state.pcSessions = [state.activePcSession];
    state.messages = [{ id: 1, role: 'user', content: '这几个全部做一下', status: 'done' }];

    env.api.syncPcStatusUI();
    assert.equal(env.nodes.pcsModeABtn.textContent, '立即云端接力 (A)');
    await env.api.handoffActivePcSession();

    assert.deepEqual(plain(env.calls.map((c) => c.url)), [
      '/api/pc/sessions/pc%3Apc1%3Aagy%3Apending1/handoff',
      '/api/threads/cloud-old-1/messages/103/regenerate',
    ]);
    assert.equal(state.activeThreadId, 'cloud-old-1');
    assert.equal(state.activeThread.running, true);
    assert.deepEqual(plain(state.messages.map((m) => [m.id, m.role, m.status])), [
      [101, 'user', 'done'],
      [102, 'assistant', 'done'],
      [103, 'user', 'done'],
      [104, 'assistant', 'streaming'],
    ]);
    assert.equal(env.toasts.at(-1), '已导入本机会话并在云端继续回复');
  }

  // 场景 3：旧后端兜底，本机运行中已有部分进度且 /stop 失败 -> 不阻断，发续跑提示并给警告
  {
    const env = bootEnv(async (url) => {
      if (url.endsWith('/handoff')) {
        return {
          ok: true,
          thread: { id: 'cloud-old-2', title: '[PC接力] 运行中' },
          messages: [
            { id: 201, role: 'user', content: '全量改造', status: 'done' },
            { id: 202, role: 'assistant', content: '我先改了前半部分', status: 'done' },
          ],
          started: null,
        };
      }
      if (url.endsWith('/stop')) throw new Error('stop timeout');
      if (url === '/api/threads/cloud-old-2/send') {
        return {
          thread: { id: 'cloud-old-2', title: '[PC接力] 运行中', running: true },
          user_message: { id: 203, role: 'user', content: '已从本机转至云端接力...', status: 'done' },
          assistant_message: { id: 204, role: 'assistant', content: '', status: 'streaming' },
        };
      }
      throw new Error('unexpected url: ' + url);
    });
    const { state } = env.api;
    state.sideScope = 'pc';
    state.pcTargetMode = 'B';
    state.selectedEngine = 'codex';
    state.activePcSessionId = 'pc:pc1:codex:running2';
    state.activePcSession = { id: 'pc:pc1:codex:running2', engine: 'codex', running: true, active_turn_id: 'run-2' };
    state.pcSessions = [state.activePcSession];
    state.messages = [
      { id: 1, role: 'user', content: '全量改造', status: 'done' },
      { id: 2, role: 'assistant', content: '我先改了前半部分', status: 'streaming' },
    ];

    await env.api.handoffActivePcSession();
    assert.deepEqual(plain(env.calls.map((c) => c.url)), [
      '/api/pc/sessions/pc%3Apc1%3Acodex%3Arunning2/handoff',
      '/api/pc/sessions/pc%3Apc1%3Acodex%3Arunning2/stop',
      '/api/threads/cloud-old-2/send',
    ]);
    assert.match(env.calls[2].body.text, /转至云端接力/);
    assert.equal(state.activeThreadId, 'cloud-old-2');
    assert.equal(state.activeThread.running, true);
    assert.equal(env.toasts.at(-1), '本机未确认停止，已直接转至云端继续');
  }

  // 场景 4：旧后端兜底，已完成空闲对话 -> 仅导入跳转，不重复触发续跑
  {
    const env = bootEnv(async (url) => {
      if (url.endsWith('/handoff')) {
        return {
          ok: true,
          thread: { id: 'cloud-old-3', title: '[PC接力] 已完成' },
          messages: [
            { id: 301, role: 'user', content: '讲一下架构', status: 'done' },
            { id: 302, role: 'assistant', content: '这是完整说明。', status: 'done' },
          ],
          started: null,
        };
      }
      throw new Error('unexpected url: ' + url);
    });
    const { state } = env.api;
    state.sideScope = 'pc';
    state.pcTargetMode = 'A';
    state.activePcSessionId = 'pc:pc1:agy:idle3';
    state.activePcSession = { id: 'pc:pc1:agy:idle3', engine: 'agy', running: false };
    state.pcSessions = [state.activePcSession];
    state.messages = [
      { id: 1, role: 'user', content: '讲一下架构', status: 'done' },
      { id: 2, role: 'assistant', content: '这是完整说明。', status: 'done' },
    ];

    await env.api.handoffActivePcSession();
    assert.equal(env.calls.length, 1);
    assert.equal(state.activeThreadId, 'cloud-old-3');
    assert.equal(state.activeThread.running, false);
    assert.equal(env.toasts.at(-1), '已导入并跳转至云端会话');
  }

  // 场景 5：本机运行中但在模式 A 直接输入消息回车发送 -> 不被“请切模式 B”拦截，直接带 takeover_running 转云端
  {
    const env = bootEnv(async (url) => {
      if (url.endsWith('/handoff')) {
        return {
          ok: true,
          handoff_handled_takeover: true,
          handoff_action: 'took_over_running',
          was_running: true,
          thread: { id: 'cloud-send-1', title: '[PC接力] 发消息接管', running: true },
          messages: [
            { id: 401, role: 'user', content: '改用云端继续', status: 'done' },
            { id: 402, role: 'assistant', content: '', status: 'streaming' },
          ],
          started: { assistant_message: { id: 402, role: 'assistant', status: 'streaming' } },
        };
      }
      throw new Error('unexpected url: ' + url);
    });
    const { state } = env.api;
    state.sideScope = 'pc';
    state.pcTargetMode = 'A';
    state.selectedEngine = 'agy';
    state.activePcSessionId = 'pc:pc1:agy:runsend';
    state.activePcSession = { id: 'pc:pc1:agy:runsend', engine: 'agy', running: true };
    state.pcSessions = [state.activePcSession];
    state.messages = [{ id: 1, role: 'assistant', content: '', status: 'streaming' }];
    env.nodes.promptInput.value = '改用云端继续';

    env.api.syncComposerActions();
    assert.equal(env.nodes.queueBtn.hidden, true);
    assert.match(env.nodes.turnHint.textContent, /直接接管到云端/);

    await env.api.sendOrStop();
    assert.equal(env.calls.length, 1);
    assert.equal(env.calls[0].body.text, '改用云端继续');
    assert.equal(env.calls[0].body.takeover_running, true);
    assert.equal(state.activeThreadId, 'cloud-send-1');
  }
}

run()
  .then(() => console.log('PC 立即云端接力前端契约通过（5 组场景）'))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
