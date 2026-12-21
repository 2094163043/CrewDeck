'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rootDir = path.join(__dirname, '..');
const readText = (rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8');

const html = readText('static/index.html');
const css = readText('static/app.css');
const src00 = readText('static/src/00_state_markdown.js');
const src10 = readText('static/src/10_shell_threads.js');
const src70 = readText('static/src/70_pty_bootstrap.js');
const src88 = readText('static/src/88_motion_craft.js');
const src90 = readText('static/src/90_events_init.js');

// 1. 静态 DOM / CSS / 源码契约检查
for (const id of ['topPtyBadge', 'ptyMinimizeBtn', 'ptyTabBar', 'ptyTabList', 'ptyNewTabBtn', 'ptySideDock', 'ptyDockCount', 'ptyDockUnread', 'ptyDockTip']) {
  assert.match(html, new RegExp(`id="${id}"`), `index.html 缺少 #${id}`);
}
assert.match(html, /id="ptyTabBar"[^>]*data-mc-no-slider/, 'ptyTabBar 需带 data-mc-no-slider 避免滑块误接管');
assert.match(html, /id="ptyClearBtn"[\s\S]*id="ptyMinimizeBtn"[\s\S]*id="ptyCloseBtn"/, '顶部按钮顺序应为 清屏 -> 隐藏 -> 关闭');
assert.match(html, /id="ptyCloseBtn"[^>]*aria-label="关闭当前终端并结束进程"/, '关闭按钮需明确语义');
assert.match(html, /id="ptyOverlay"[\s\S]*?<\/div>\s*<\/div>\s*<\/div>/, 'ptyOverlay 结构完整');

const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
assert.equal(new Set(ids).size, ids.length, 'index.html 存在重复 ID');

// 仅检查本次终端多标签与侧边停靠样式段（使用耐 slimCss 压缩的自定义属性哨兵精准截取），严防禁区属性与裸 :hover
const dockStartMarker = '--pty-dock-section-start';
const dockEndMarker = '--pty-dock-section-end';
const dockCssStart = css.indexOf(dockStartMarker);
const dockCssEnd = css.indexOf(dockEndMarker, dockCssStart >= 0 ? dockCssStart + dockStartMarker.length : 0);
assert.ok(dockCssStart >= 0 && dockCssEnd > dockCssStart, 'app.css 缺少多终端与侧边停靠样式段哨兵');
const dockCss = css.slice(dockCssStart + dockStartMarker.length, dockCssEnd);
assert.doesNotMatch(dockCss, /backdrop-filter/i, '新增样式禁用 backdrop-filter');
assert.doesNotMatch(dockCss, /transition\s*:\s*all/i, '新增样式禁用 transition: all');
assert.doesNotMatch(dockCss, /\bease-in\b/i, '新增样式禁用 ease-in');
assert.doesNotMatch(dockCss, /scale\(\s*0\s*\)/i, '新增样式禁用 scale(0)');
// 校验新增样式中的 :hover 均位于 @media (hover: hover) and (pointer: fine) 块内
const hoverMatches = [...dockCss.matchAll(/:hover\b/g)];
assert.ok(hoverMatches.length >= 3, '新增样式应含受保护的悬停规则');
for (const m of hoverMatches) {
  const before = dockCss.slice(0, m.index);
  const lastMedia = before.lastIndexOf('@media (hover: hover) and (pointer: fine)');
  assert.ok(lastMedia >= 0, ':hover 未被 @media (hover: hover) and (pointer: fine) 包裹');
  const between = before.slice(lastMedia);
  let depth = 0;
  for (const ch of between) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
  }
  assert.ok(depth >= 1, ':hover 必须位于精确指针媒体查询花括号内部');
}

// 源码事件绑定检查
assert.match(src00, /if\s*\(!\$\('ptyOverlay'\)\.hidden\)\s*\{[\s\S]*?hidePtyDrawer\(\)/, 'Esc 返回逻辑应默认隐藏终端');
assert.match(src70, /handle\.closest\('#ptyOverlay'\)\)hidePtyDrawer\(\)/, '手机下拉手柄应默认隐藏终端');
assert.match(src70, /syncPtySessionsFromServer\(\)/, 'bootstrap 完成后应静默探测后端会话');
assert.match(src90, /\$\('ptyMinimizeBtn'\)\?\.addEventListener\('click',\s*\(\)\s*=>\s*hidePtyDrawer\(\)\)/, '隐藏按钮应绑定 hidePtyDrawer');
assert.match(src90, /\$\('ptySideDock'\)\?\.addEventListener\('click',\s*\(\)\s*=>\s*openPtyDrawer\(\)\)/, '侧边停靠条应绑定 openPtyDrawer');
assert.match(src90, /\$\('ptyOverlay'\)\.addEventListener\('click',[\s\S]*?hidePtyDrawer\(\)/, '点遮罩空白应绑定 hidePtyDrawer');
assert.match(src90, /\$\('ptyCloseBtn'\)\.addEventListener\('click',\s*\(\)\s*=>\s*closePtySession\(/, '关闭按钮应绑定 closePtySession');
assert.match(src90, /\$\('ptyNewTabBtn'\)\?\.addEventListener\('click',\s*\(\)\s*=>\s*createNewPtySession\(\)\)/, '新建按钮应绑定 createNewPtySession');
assert.match(src10, /'ptySideDock'/, '锁屏清理逻辑应包含 ptySideDock');
assert.match(src88, /syncPtyDockAndBadge/, '动效层应协调停靠条可见态');

// 2. 运行态单元测试：构造轻量 DOM / WebSocket / xterm / fetch 沙箱
function makeClassList() {
  const set = new Set();
  return {
    add(...ks) { for (const k of ks) if (k) set.add(k); },
    remove(...ks) { for (const k of ks) set.delete(k); },
    toggle(k, force) {
      if (force === undefined) {
        if (set.has(k)) { set.delete(k); return false; }
        set.add(k); return true;
      }
      if (force) set.add(k); else set.delete(k);
      return Boolean(force);
    },
    contains(k) { return set.has(k); },
    _set: set,
  };
}

function makeEl(id, tag = 'div') {
  const listeners = new Map();
  const children = [];
  const el = {
    id,
    tagName: tag.toUpperCase(),
    hidden: ['ptyOverlay', 'ptySideDock', 'topPtyBadge', 'ptyDockUnread', 'ptyAuthBar', 'ptyAuthCodeBox', 'ptyCopyCodeBtn', 'ptyOpenUrlBtn', 'ptyCopyUrlBtn', 'ptyAuthPasteForm', 'ptyLoginMenu', 'ptyAuthIncognitoTip', 'ptyCwdChip'].includes(id),
    textContent: '',
    innerHTML: '',
    href: '#',
    title: '',
    dataset: {},
    attrs: {},
    children,
    classList: makeClassList(),
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, ev = {}) {
      for (const fn of listeners.get(type) || []) fn(ev);
    },
    appendChild(child) {
      child.parentNode = this;
      children.push(child);
      return child;
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
    querySelector(sel) {
      if (sel === '.pty-heading') return headingEl;
      return null;
    },
  };
  return el;
}

const headingEl = makeEl('__ptyHeading', 'span');

function createHarness(initialServerSessions = [], opts = {}) {
  const nodes = {};
  for (const id of [
    'ptyOverlay', 'ptyMinimizeBtn', 'ptyCloseBtn', 'ptyTabBar', 'ptyTabList', 'ptyNewTabBtn',
    'ptySideDock', 'ptyDockCount', 'ptyDockUnread', 'ptyDockTip', 'topPtyBtn', 'topPtyBadge',
    'ptyCwdChip', 'ptyExitLabel', 'ptyConnState', 'ptyLoginMenu', 'ptyLoginMenuBtn',
    'ptyAuthBar', 'ptyAuthCodeBox', 'ptyAuthCode', 'ptyCopyCodeBtn', 'ptyOpenUrlBtn',
    'ptyCopyUrlBtn', 'ptyAuthPasteForm', 'ptyAuthIncognitoTip', 'xtermMount',
  ]) {
    nodes[id] = makeEl(id);
  }
  nodes.ptyOverlay.hidden = true;
  nodes.ptySideDock.hidden = true;
  nodes.topPtyBadge.hidden = true;

  const store = new Map();
  const toasts = [];
  const wsInstances = [];
  const fetchCalls = [];
  const terms = [];
  const refreshCalls = [];
  const serverSessions = initialServerSessions.map((s) => ({ ...s }));
  const maxSessions = opts.maxSessions || 6;
  let seqId = serverSessions.length;

  class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = MockWebSocket.CONNECTING;
      this.sent = [];
      this.closed = false;
      wsInstances.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() {
      this.closed = true;
      this.readyState = MockWebSocket.CLOSED;
      this.onclose?.();
    }
    _open() {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.();
    }
    _receive(obj) {
      this.onmessage?.({ data: JSON.stringify(obj) });
    }
  }

  class MockTerminal {
    constructor(options) {
      this.options = { ...options };
      this.cols = 100;
      this.rows = 28;
      this.writes = [];
      this.resets = 0;
      this.clears = 0;
      this.disposed = false;
      this.focused = 0;
      terms.push(this);
    }
    loadAddon(addon) { this._addon = addon; }
    open(container) { this.container = container; }
    onData(cb) { this._onData = cb; }
    write(data) { this.writes.push(data); }
    writeln(data) { this.writes.push(data + '\r\n'); }
    reset() { this.resets += 1; this.writes = []; }
    clear() { this.clears += 1; this.writes = []; }
    focus() { this.focused += 1; }
    dispose() { this.disposed = true; }
  }

  class MockFitAddon {
    fit() {}
  }

  const state = {
    workspaceDir: '/data/apps/crewdeck-hub',
    ptyExitId: 'oracle_sg',
    exits: [{ id: 'oracle_sg', short_name: '新加坡直出' }],
    ptyWs: null,
    xterm: null,
    fitAddon: null,
    ptySessions: [],
    ptySessionMap: {},
    activePtyId: '',
    ptyMaxSessions: maxSessions,
    ptyDockTipShown: false,
    ptyLegacyMode: false,
    ptyHidden: true,
    returnAccountPanel: '',
  };

  async function mockFetch(url, req = {}) {
    const method = req.method || 'GET';
    fetchCalls.push({ url, method, body: req.body ? JSON.parse(req.body) : null });
    if (opts.legacy404 && url.startsWith('/api/pty/sessions')) {
      return { ok: false, status: 404, json: async () => ({ ok: false, error: 'not found' }) };
    }
    if (url === '/api/pty/sessions' && method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, max_sessions: maxSessions, sessions: serverSessions.map((s) => ({ ...s })) }),
      };
    }
    if (url === '/api/pty/sessions' && method === 'POST') {
      if (serverSessions.length >= maxSessions) {
        return { ok: false, status: 409, json: async () => ({ ok: false, error: `最多同时打开 ${maxSessions} 个终端` }) };
      }
      const body = req.body ? JSON.parse(req.body) : {};
      const sid = `sid-${++seqId}`;
      const session = {
        session_id: sid,
        title: body.title || `终端 ${seqId}`,
        cwd: body.cwd || state.workspaceDir,
        engine: body.engine || '',
        account: body.account || '',
        exit_id: body.exit_id || 'oracle_sg',
        cols: body.cols || 100,
        rows: body.rows || 28,
        alive: true,
        attached_count: 0,
        created_at: Date.now() / 1000,
        last_active_at: Date.now() / 1000,
        detached_at: null,
        seq: 0,
        auth_hints: {},
      };
      serverSessions.push(session);
      return { ok: true, status: 200, json: async () => ({ ok: true, session }) };
    }
    const delMatch = /^\/api\/pty\/sessions\/([^/]+)$/.exec(url);
    if (delMatch && method === 'DELETE') {
      if (opts.onDelete) return opts.onDelete(decodeURIComponent(delMatch[1]), serverSessions);
      const sid = decodeURIComponent(delMatch[1]);
      const idx = serverSessions.findIndex((s) => s.session_id === sid);
      if (idx < 0) return { ok: false, status: 404, json: async () => ({ ok: false, error: 'not found' }) };
      const [removed] = serverSessions.splice(idx, 1);
      return { ok: true, status: 200, json: async () => ({ ok: true, closed: true, engine: removed.engine || '' }) };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  }

  const sliceStart = src70.indexOf('  let ptyCopyUrlTimer;');
  const sliceEnd = src70.indexOf('  function triggerAuthForEngine(');
  assert.ok(sliceStart >= 0 && sliceEnd > sliceStart, '无法提取 70_pty_bootstrap.js 多终端核心函数区间');
  const code = src70.slice(src70.indexOf('  function refitPty()'), src70.indexOf('  let ptyCopyUrlTimer;'))
    + '\n' + src70.slice(sliceStart, sliceEnd);

  const ctx = vm.createContext({
    $: (id) => nodes[id] || null,
    state,
    document: {
      documentElement: { getAttribute: () => null },
      createElement: (tag) => makeEl('', tag),
    },
    window: {
      innerWidth: 1440,
      Terminal: MockTerminal,
      FitAddon: { FitAddon: MockFitAddon },
    },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
    location: { protocol: 'https:', host: 'local.invalid' },
    URLSearchParams,
    WebSocket: MockWebSocket,
    fetch: mockFetch,
    apiFetch: async (url, opt) => {
      if (url === '/api/engines/refresh') {
        refreshCalls.push(url);
        return { ok: true };
      }
      const r = await mockFetch(url, opt);
      return r.json();
    },
    closeSheet() {},
    toggleMobileSidebar() {},
    requestFeedback: () => () => {},
    loadTerminalAssets: async () => {},
    showToast: (text) => toasts.push(text),
    copyTextSafe: async () => true,
    cleanEngineTitle: (e) => ({ codex: 'Codex', agy: 'Antigravity' }[e] || e),
    accountName: (e, a) => a || '',
    engineGroup: () => ({ active: 'default' }),
    syncControlsUI() {},
    defaultDirectExitId: () => 'oracle_sg',
    exitDisplayShortName: (x) => x.short_name,
    isTouchLayout: () => false,
    isAuthLocked: () => false,
    escapeHtml: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    setTimeout: () => 1,
    clearTimeout() {},
  });

  vm.runInContext(code, ctx);
  return { ctx, state, nodes, toasts, wsInstances, fetchCalls, terms, refreshCalls, serverSessions };
}

async function runTests() {
  // 测试 1：新建、切换多终端、独立授权提示与上限 6 个拦截
  {
    const h = createHarness();
    await h.ctx.openPtyDrawer();
    assert.equal(h.state.ptySessions.length, 1);
    assert.equal(h.state.ptySessions[0].title, '终端 1');
    assert.equal(h.nodes.ptyOverlay.hidden, false);
    assert.equal(h.nodes.ptySideDock.hidden, true);
    assert.equal(h.nodes.topPtyBadge.textContent, '1');
    assert.equal(h.wsInstances.length, 1);
    h.wsInstances[0]._open();
    assert.equal(h.terms[0].options.cursorBlink, true);

    // 在终端 1 收到 WorkBuddy 国际站 OAuth 授权提示
    const intlUrl = 'https://www.codebuddy.ai/oauth/login?state=abc';
    h.wsInstances[0]._receive({ type: 'auth_helper', url: intlUrl });
    assert.equal(h.nodes.ptyAuthBar.hidden, false);
    assert.equal(h.nodes.ptyAuthIncognitoTip.hidden, false);

    // 新建终端 2：授权栏切换为隐藏，终端 1 光标停止闪烁、独立容器隐藏
    await h.ctx.createNewPtySession();
    assert.equal(h.state.ptySessions.length, 2);
    assert.equal(h.state.ptySessions[1].title, '终端 2');
    assert.equal(h.state.activePtyId, 'sid-2');
    assert.equal(h.nodes.ptyAuthBar.hidden, true);
    assert.equal(h.terms[0].options.cursorBlink, false);
    assert.equal(h.terms[1].options.cursorBlink, true);
    assert.equal(h.state.ptySessions[0].paneEl.hidden, true);
    assert.equal(h.state.ptySessions[1].paneEl.hidden, false);
    assert.equal(h.state.ptyWs, h.wsInstances[1], '兼容指针 state.ptyWs 应指向当前终端');
    h.wsInstances[1]._open();

    // 切回终端 1：无损恢复国际站无痕提示，且无重连
    h.ctx.switchPtySession('sid-1');
    assert.equal(h.wsInstances.length, 2);
    assert.equal(h.nodes.ptyAuthBar.hidden, false);
    assert.equal(h.nodes.ptyAuthIncognitoTip.hidden, false);
    assert.equal(h.terms[0].options.cursorBlink, true);
    assert.equal(h.terms[1].options.cursorBlink, false);

    // 后台终端 2 收到输出时，点亮终端 2 未读点与顶栏徽标未读态
    h.wsInstances[1]._receive({ type: 'output', data: 'build done\r\n' });
    assert.equal(h.state.ptySessions[1].hasUnread, true);
    assert.equal(h.nodes.topPtyBadge.classList.contains('has-unread'), true);

    // 建满 6 个后，第 7 个被拦截并给出上限 Toast
    for (let i = 3; i <= 6; i += 1) await h.ctx.createNewPtySession();
    assert.equal(h.state.ptySessions.length, 6);
    assert.equal(h.nodes.ptyNewTabBtn.getAttribute('aria-disabled'), 'true');
    const blocked = await h.ctx.createNewPtySession();
    assert.equal(blocked, null);
    assert.match(h.toasts.at(-1), /最多同时打开 6 个终端/);
  }

  // 测试 2：隐藏到侧边不断开 WS、暂停 cursorBlink、首次轻提示、后台输出未读与重新展开恢复
  {
    const h = createHarness();
    await h.ctx.openPtyDrawer();
    h.wsInstances[0]._open();
    const ws = h.wsInstances[0];
    const term = h.terms[0];

    h.ctx.hidePtyDrawer();
    assert.equal(h.nodes.ptyOverlay.hidden, true);
    assert.equal(ws.closed, false, '隐藏时绝不能断开 WS');
    assert.equal(h.nodes.ptySideDock.hidden, false, '隐藏后必须显示右侧边停靠提示条');
    assert.equal(h.nodes.ptyDockCount.textContent, '1');
    assert.equal(h.nodes.topPtyBadge.hidden, false);
    assert.equal(h.nodes.topPtyBadge.textContent, '1');
    assert.equal(term.options.cursorBlink, false, '隐藏时应关闭所有终端光标闪烁');
    assert.equal(h.toasts.at(-1), '终端已隐藏到右侧边，后台持续运行');

    // 第二次隐藏不再重复弹提示
    const toastCount = h.toasts.length;
    await h.ctx.openPtyDrawer();
    h.ctx.hidePtyDrawer();
    assert.equal(h.toasts.length, toastCount);

    // 隐藏期间收到输出 -> 点亮未读角标
    ws._receive({ type: 'output', data: 'hello background\r\n' });
    assert.equal(h.state.ptySessions[0].hasUnread, true);
    assert.equal(h.nodes.ptyDockUnread.hidden, false);
    assert.equal(h.nodes.ptySideDock.classList.contains('has-unread'), true);

    // 点击展开恢复 -> 隐藏停靠条、清除未读、恢复 cursorBlink、无重连
    await h.ctx.openPtyDrawer();
    assert.equal(h.wsInstances.length, 1);
    assert.equal(h.nodes.ptyOverlay.hidden, false);
    assert.equal(h.nodes.ptySideDock.hidden, true);
    assert.equal(h.state.ptySessions[0].hasUnread, false);
    assert.equal(h.nodes.ptySideDock.classList.contains('has-unread'), false);
    assert.equal(term.options.cursorBlink, true);
  }

  // 测试 3：单独关闭标签销毁对应会话并切至相邻标签，关闭最后一个后隐藏弹窗与侧边条
  {
    const h = createHarness();
    await h.ctx.openPtyDrawer();
    await h.ctx.createNewPtySession({ engine: 'codex', account: 'acc1' });
    h.wsInstances[0]._open();
    h.wsInstances[1]._open();
    assert.equal(h.state.ptySessions.length, 2);

    // 关闭第 2 个（带 engine），触发 terminate、DELETE、引擎刷新并自动切回终端 1
    await h.ctx.closePtySession('sid-2');
    assert.equal(h.wsInstances[1].closed, true);
    assert.ok(h.wsInstances[1].sent.some((m) => m.type === 'terminate'));
    assert.ok(h.fetchCalls.some((c) => c.method === 'DELETE' && c.url === '/api/pty/sessions/sid-2'));
    assert.equal(h.refreshCalls.length, 1, '关闭带 engine 的终端应触发 /api/engines/refresh');
    assert.equal(h.state.ptySessions.length, 1);
    assert.equal(h.state.activePtyId, 'sid-1');
    assert.equal(h.nodes.ptyOverlay.hidden, false);

    // 关闭最后一个 -> 隐藏弹窗、侧边停靠条与顶栏徽标
    await h.ctx.closePtySession('sid-1');
    assert.equal(h.state.ptySessions.length, 0);
    assert.equal(h.nodes.ptyOverlay.hidden, true);
    assert.equal(h.nodes.ptySideDock.hidden, true);
    assert.equal(h.nodes.topPtyBadge.hidden, true);
  }

  // 测试 4：模拟页面刷新后 syncPtySessionsFromServer 自动恢复停靠条与重连回放 history（先 reset 再 write）
  {
    const h = createHarness([
      {
        session_id: 'srv-a',
        title: '编译观察',
        cwd: '/data/apps/crewdeck-hub',
        engine: '',
        account: '',
        exit_id: 'oracle_sg',
        alive: true,
        seq: 12,
        auth_hints: { url: 'https://accounts.google.com/o/oauth2/v2/auth?state=xyz', code: 'AB-12' },
      },
      {
        session_id: 'srv-b',
        title: '日志tail',
        cwd: '/data/apps/crewdeck-hub',
        engine: '',
        account: '',
        exit_id: 'oracle_sg',
        alive: true,
        seq: 5,
        auth_hints: {},
      },
    ]);
    await h.ctx.syncPtySessionsFromServer();
    assert.equal(h.nodes.ptyOverlay.hidden, true, '同步恢复不得强弹弹窗');
    assert.equal(h.nodes.ptySideDock.hidden, false, '有后端存活终端时应亮起右侧边停靠条');
    assert.equal(h.nodes.ptyDockCount.textContent, '2');
    assert.equal(h.nodes.topPtyBadge.textContent, '2');

    // 点开恢复并附着 WS
    await h.ctx.openPtyDrawer();
    assert.equal(h.nodes.ptyOverlay.hidden, false);
    assert.equal(h.nodes.ptySideDock.hidden, true);
    assert.equal(h.wsInstances.length, 1);
    assert.match(h.wsInstances[0].url, /session_id=srv-a/);
    assert.equal(h.nodes.ptyAuthBar.hidden, false, '重连后应恢复授权条');
    assert.equal(h.nodes.ptyAuthCode.textContent, 'AB-12');

    // 模拟历史回放：先写入一次脏缓冲，再收 history 确认会先 reset 再写入避免重复回放
    h.terms[0].write('stale line\r\n');
    h.wsInstances[0]._receive({ type: 'history', data: 'clean history\r\n', seq: 12 });
    assert.equal(h.terms[0].resets, 1);
    assert.deepEqual(h.terms[0].writes, ['clean history\r\n']);

    // 模拟会话过期 error: not_found 兜底，不卡死 UI
    h.wsInstances[0]._receive({ type: 'error', code: 'not_found', message: '终端会话已关闭或已过期' });
    assert.equal(h.state.ptySessions[0].invalid, true);
    assert.equal(h.nodes.ptyConnState.textContent, '已失效');
  }

  // 测试 5：旧后端返回 404 时优雅降级单终端直连模式
  {
    const h = createHarness([], { legacy404: true });
    await h.ctx.openPtyDrawer();
    assert.equal(h.state.ptyLegacyMode, true);
    assert.equal(h.nodes.ptyOverlay.hidden, false);
    assert.equal(h.wsInstances.length, 1);
    assert.doesNotMatch(h.wsInstances[0].url, /session_id=/);
  }

  // 测试 6：registerPtyEntry 合并本地与服务端 authHints（保留两边已捕获的 url 与 code）
  {
    const h = createHarness();
    await h.ctx.openPtyDrawer();
    h.wsInstances[0]._open();
    // 本地先捕获 url
    h.wsInstances[0]._receive({ type: 'auth_helper', url: 'https://accounts.example/oauth?s=1' });
    assert.deepEqual({ ...h.state.ptySessions[0].authHints }, { url: 'https://accounts.example/oauth?s=1' });
    // 服务端返回空 url 与有效 code，合并后必须同时保留 url 与 code
    h.serverSessions[0].auth_hints = { url: '', code: 'CODE-99' };
    await h.ctx.syncPtySessionsFromServer();
    assert.deepEqual({ ...h.state.ptySessions[0].authHints }, {
      url: 'https://accounts.example/oauth?s=1',
      code: 'CODE-99',
    });

    // 反向场景：本地仅有 code，服务端补全 url 且 code 为空时同样保留两边值
    const localCodeOnly = h.ctx.createPtyEntry({ session_id: 'sid-code', auth_hints: { code: 'LOCAL-77' } });
    h.ctx.registerPtyEntry(localCodeOnly);
    const mergedReverse = h.ctx.registerPtyEntry(
      h.ctx.createPtyEntry({ session_id: 'sid-code', auth_hints: { url: 'https://srv.example/auth', code: '' } }),
    );
    assert.deepEqual({ ...mergedReverse.authHints }, {
      code: 'LOCAL-77',
      url: 'https://srv.example/auth',
    });
    // 本地已有 url 且服务端传入不同 url + 新 code 时，保留本地 url 并补全 code
    const localUrlOnly = h.ctx.createPtyEntry({ session_id: 'sid-both', auth_hints: { url: 'https://local.example/auth' } });
    h.ctx.registerPtyEntry(localUrlOnly);
    const mergedBoth = h.ctx.registerPtyEntry(
      h.ctx.createPtyEntry({ session_id: 'sid-both', auth_hints: { url: 'https://server.example/auth', code: 'MIX-1' } }),
    );
    assert.deepEqual({ ...mergedBoth.authHints }, {
      url: 'https://local.example/auth',
      code: 'MIX-1',
    });
  }

  // 测试 7：bindPtyWsEvents 收到实时 output 时同步 seq 或本地递增（且不因乱序旧 seq 回退）
  {
    const h = createHarness();
    await h.ctx.openPtyDrawer();
    const entry = h.state.ptySessions[0];
    const ws = h.wsInstances[0];
    ws._open();
    assert.equal(entry.seq, 0);

    ws._receive({ type: 'output', data: 'first\r\n' });
    assert.equal(entry.seq, 1, '未带 seq 的 output 应递增 entry.seq');

    ws._receive({ type: 'output', data: 'synced\r\n', seq: 20 });
    assert.equal(entry.seq, 20, '带 seq 的 output 应同步更新 entry.seq');

    ws._receive({ type: 'output', data: 'next\r\n' });
    assert.equal(entry.seq, 21, '后续未带 seq 的 output 应在当前值上继续递增');

    ws._receive({ type: 'output', data: 'stale\r\n', seq: 15 });
    assert.equal(entry.seq, 21, '乱序更小的 seq 不应回退 entry.seq');
  }

  // 测试 8：closePtySession 必须等待 DELETE 完成（或 catch 兜底）后再调用 refreshAfterPtyClose
  {
    let resolveDelete;
    const h = createHarness([], {
      onDelete(sid, list) {
        return new Promise((resolve) => {
          resolveDelete = () => {
            const idx = list.findIndex((s) => s.session_id === sid);
            if (idx >= 0) list.splice(idx, 1);
            resolve({ ok: true, status: 200, json: async () => ({ ok: true, closed: true }) });
          };
        });
      },
    });
    await h.ctx.openPtyDrawer('', '', '', 'codex', 'acc1');
    h.wsInstances[0]._open();
    const closePromise = h.ctx.closePtySession('sid-1');
    // 让微任务队列跑一轮：此时 DELETE 尚未返回，不得提前触发 refreshAfterPtyClose
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(h.fetchCalls.some((c) => c.method === 'DELETE' && c.url === '/api/pty/sessions/sid-1'));
    assert.equal(h.refreshCalls.length, 0, 'DELETE 完成前不得提前调用 refreshAfterPtyClose');
    assert.equal(h.state.ptySessions.length, 0, '本地 UI 标签应即时移除');

    resolveDelete();
    await closePromise;
    assert.equal(h.refreshCalls.length, 1, 'DELETE 完成后应调用 refreshAfterPtyClose');

    // 网络失败兜底：DELETE reject 时 closePtySession 不抛错且仍继续 refreshAfterPtyClose
    const hFail = createHarness([], {
      onDelete() {
        return Promise.reject(new Error('network down'));
      },
    });
    await hFail.ctx.openPtyDrawer('', '', '', 'codex', 'acc1');
    hFail.wsInstances[0]._open();
    await hFail.ctx.closePtySession('sid-1');
    assert.equal(hFail.refreshCalls.length, 1, 'DELETE 失败 catch 兜底后仍应调用 refreshAfterPtyClose');
  }

  console.log('多终端标签、右侧边隐藏停靠、未读提示、刷新恢复、边界修复与降级契约全部通过');
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
