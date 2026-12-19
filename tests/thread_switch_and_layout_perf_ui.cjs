'use strict';
// 切换对话单次渲染 + 消除阅读位置保持层强制同步布局的读源码/VM 行为测试。
// 直接拼接 static/src/*.js 在内存中运行，不读取也不构建 static/app.js。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'static', 'src');
const SRC_FILES = [
  '00_state_markdown.js', '10_shell_threads.js', '15_pc_local_files.js', '20_messages_modes.js',
  '21_thinking_view.js', '30_usage_analytics.js', '40_settings_history.js', '50_live_sessions.js',
  '60_composer_commands.js', '70_pty_bootstrap.js', '80_cowork_preview_board.js',
  '81_cowork_mcp_cli_cron.js', '82_native_client_bridge.js', '83_im_channels.js',
  '84_ux_palette_undo.js', '85_diff_annotations.js', '86_multi_chat_board.js',
  '87_plugins_center.js', '88_motion_craft.js', '89_composer_enhancements.js',
  '89_extensions_hub.js', '89_interactive_questions.js', '90_events_init.js', '91_wait_relay.js',
  '92_memory_approvals.js', '93_spaces_workspace.js', '94_events_connectors.js', '95_branch_view.js',
];
const sources = Object.fromEntries(SRC_FILES.map(name => [name, fs.readFileSync(path.join(SRC_DIR, name), 'utf8')]));
const SOURCE = "(() => {\n  'use strict';\n" + SRC_FILES.map(name => sources[name]).join('\n') + '\n})();\n';
const msgSrc = sources['20_messages_modes.js'];
const settingsSrc = sources['40_settings_history.js'];
const liveSrc = sources['50_live_sessions.js'];

// ---------- 静态源码约束 ----------
function functionBody(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `缺少函数 ${name}`);
  const rest = src.slice(start + 9);
  const match = /^[^{]*\{/.exec(rest);
  assert.ok(match, `无法定位函数体 ${name}`);
  let depth = 0, i = match[0].length - 1;
  for (; i < rest.length; i++) {
    if (rest[i] === '{') depth++;
    else if (rest[i] === '}') {
      depth--;
      if (depth === 0) return rest.slice(0, i + 1);
    }
  }
  throw new Error(`函数体未闭合 ${name}`);
}

{
  const capture = functionBody(msgSrc, 'captureChatScrollAnchor');
  assert.doesNotMatch(capture, /getComputedStyle/, 'captureChatScrollAnchor 仍逐节点调用 getComputedStyle');
  assert.doesNotMatch(capture, /sc\.querySelectorAll\(/, 'captureChatScrollAnchor 仍全表 querySelectorAll 扫描候选节点');
  assert.match(capture, /while \(lo <= hi\)/, 'captureChatScrollAnchor 应二分定位视口附近顶层块');
  assert.match(capture, /topLevel\[mid\]\.getBoundingClientRect\(\)/, '二分应读取顶层块几何');
  assert.match(capture, /block\.querySelectorAll\?\.\(named\)/, '仅扫描视口附近块内的具名节点');

  const update = functionBody(msgSrc, 'updateCard');
  assert.match(update, /const batchManaged = cardBatchDepth > 0;/, 'updateCard 缺少整批渲染标记判断');
  assert.match(update, /view === mainMessageView && !batchManaged \? captureChatScrollAnchor\(\) : null/,
    'updateCard 在整批渲染内仍逐卡采集锚点');
  assert.match(update, /if \(!batchManaged\) \{ thawReadingHeight\(readingFrozen\); restoreChatScrollAnchor\(scrollAnchor\); \}/,
    'updateCard 在整批渲染内仍逐卡恢复锚点');
  assert.doesNotMatch(update, /getComputedStyle/, 'updateCard 不应再触发逐卡 getComputedStyle');

  const batch = functionBody(msgSrc, 'runCardBatch');
  assert.equal((batch.match(/captureChatScrollAnchor\(\)/g) || []).length, 1, '整批渲染前只应采集 1 次锚点');
  assert.equal((batch.match(/restoreChatScrollAnchor\(/g) || []).length, 1, '整批渲染后只应恢复 1 次锚点');
  assert.ok(batch.indexOf('captureChatScrollAnchor()') < batch.indexOf('try { return render(); }'), '锚点采集必须在整批 DOM 写之前');
  assert.ok(batch.indexOf('try { return render(); }') < batch.indexOf('restoreChatScrollAnchor('), '锚点恢复必须在整批 DOM 写之后');

  const now = functionBody(msgSrc, 'renderStreamNow');
  assert.match(now, /return runCardBatch\(\(\) => \{/, 'renderStreamNow 必须包在整批渲染外层');
  assert.match(now, /list\.forEach\(\(m,i\)=>updateCard\(m,i,frag\|\|null\)\);/, '批量卡片渲染应走同一批 updateCard');
  assert.doesNotMatch(now, /renderedVersion\s*=\s*null/, 'renderStreamNow 不得无条件清零 renderedVersion');

  const apply = functionBody(msgSrc, 'applyReadingTarget');
  const floorWrite = apply.indexOf('floor.style.height');
  assert.ok(floorWrite > 0, 'applyReadingTarget 缺少 floor 高度写入');
  assert.equal(apply.slice(floorWrite).includes('scrollHeight'), false, 'applyReadingTarget 写 floor.style.height 后仍回读 scrollHeight');
  assert.equal(apply.slice(apply.indexOf('sc.scrollTop = target;') + 'sc.scrollTop = target;'.length).includes('scrollTop'), false,
    'applyReadingTarget 写 scrollTop 后不得再回读 scrollTop');

  const keeper = functionBody(msgSrc, 'runReadingKeeper');
  const pickIndex = keeper.indexOf('const nextAnchor = pickReadingAnchor(sc, stream);');
  const scrollWrite = keeper.indexOf('sc.scrollTop = targetTop;');
  assert.ok(pickIndex > 0 && scrollWrite > 0 && pickIndex < scrollWrite,
    'runReadingKeeper 必须在写 scrollTop 之前完成锚点采集，避免写后立即全量读布局');
  assert.equal(keeper.slice(scrollWrite).includes('getBoundingClientRect'), false,
    'runReadingKeeper 写 scrollTop 后不得立即触发全量 getBoundingClientRect');

  const bind = functionBody(msgSrc, 'bindReadingKeeper');
  assert.match(bind, /new ResizeObserver\(\(\) => \{ k\.dirty = true; settle\(\); \}\)/, 'ResizeObserver 未通过单帧 rAF 合批');
  assert.match(bind, /非手势滚动也走单帧 rAF 合批[\s\S]*?settle\(\);/, '非手势 scroll 回调未通过单帧 rAF 合批');
  assert.equal((bind.match(/runReadingKeeper\(\)/g) || []).length, 1, 'runReadingKeeper 只应在 rAF 合批回调中执行');

  const begin = functionBody(settingsSrc, 'beginSelection');
  assert.equal((begin.match(/\$\('chatStream'\)\.replaceChildren\(\)/g) || []).length, 1,
    'beginSelection 仍存在重复清场语句');
  assert.equal(begin.includes("if(renderedPath!==path){cards.clear();$('chatStream').replaceChildren();}\n    if(renderedPath!==path)"), false,
    'beginSelection 存在重复清场');
  assert.match(begin, /renderConversationSkeleton\(\);/, '无新鲜缓存路径应走骨架屏轻量清场');
  assert.equal(begin.slice(begin.indexOf('}else{')).includes('renderStream();'), false,
    '无新鲜缓存冷切换不得先执行一次空态 renderStream');
  assert.match(liveSrc, /sameRendered=validVersion\(msg\.version\)&&renderedPath===snapshotPath&&renderedVersion===msg\.version/,
    'WS 首包 snapshot 缺少相同内容版本去重');
  assert.match(settingsSrc, /markRenderedUnchanged\(path, liveHit\)/, 'liveHit 缺少已渲染内容判定');
  assert.match(settingsSrc, /markRenderedUnchanged\(path, prefetched\)/, 'prefetched 缺少已渲染内容判定');
  assert.match(settingsSrc, /return markRenderedUnchanged\(path, data\);/, '服务端回包缺少已渲染内容判定');
}

// ---------- VM 行为测试 ----------
function makeNode(id) {
  const attrs = {};
  const classes = new Set();
  const node = {
    id, hidden: false, disabled: false, open: false, value: '', innerHTML: '', textContent: '',
    dataset: {}, style: { setProperty() {}, removeProperty() {} },
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      toggle(name, force) { if (force === undefined ? !classes.has(name) : force) classes.add(name); else classes.delete(name); },
      contains: name => classes.has(name),
    },
    setAttribute(name, value) { attrs[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
    removeAttribute(name) { delete attrs[name]; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name); },
    matches() { return false; },
    addEventListener() {}, removeEventListener() {},
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; },
    contains() { return false; }, appendChild() {}, append() {}, prepend() {}, before() {}, after() {},
    replaceChildren() { this.innerHTML = ''; }, remove() {}, cloneNode() { return makeNode(id); },
    getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
  };
  return node;
}

const tick = () => new Promise(resolve => setImmediate(resolve));

function createFixture() {
  const nodes = new Map();
  const pending = [];
  const calls = { renderStreams: 0, captures: 0, restores: 0, getComputedStyle: 0 };
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, makeNode(id));
    return nodes.get(id);
  };
  const request = (url, opts = {}) => new Promise((resolve, reject) => {
    const entry = { url, opts };
    entry.resolve = value => { entry.settled = true; resolve(value); };
    entry.reject = error => { entry.settled = true; reject(error); };
    pending.push(entry);
  });
  const document = {
    hidden: false,
    visibilityState: 'visible',
    getElementById: node,
    createElement: tag => makeNode(tag || 'created'),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
    documentElement: Object.assign(makeNode('html'), { dataset: {}, getAttribute: () => null }),
  };
  document.body = makeNode('body');
  const ctx = {
    console, innerWidth: 1280, innerHeight: 800, navigator: {}, document,
    location: { protocol: 'http:', host: 'test.invalid', hash: '' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    queueMicrotask: fn => Promise.resolve().then(fn),
    request, __calls: calls,
    AbortController,
    setTimeout: () => 0, clearTimeout() {},
    setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    getComputedStyle: () => { calls.getComputedStyle++; return { position: 'static', overflowY: 'visible', visibility: 'visible', display: 'block', opacity: '1' }; },
    WebSocket: class { constructor() { this.readyState = 1; } close() {} send() {} },
    XMLSerializer: class { serializeToString() { return ''; } },
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
    Event: class { constructor(type, options = {}) { this.type = type; this.detail = options.detail; } },
    window: {
      addEventListener() {}, innerWidth: 1280, innerHeight: 800,
      matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {}, removeEventListener() {} }),
    },
  };
  ctx.window.document = document;
  ctx.window.requestIdleCallback = undefined;

  const epilogue = `
    apiFetch = request;
    renderStream = () => { __calls.renderStreams++; };
    scheduleMsgNav = () => {};
    refreshOverview = () => {};
    syncComposerActions = () => {};
    renderQueueTray = () => {};
    syncControlsUI = () => {};
    syncThreadHeaderTitle = () => {};
    syncSelectedRow = () => false;
    toggleMobileSidebar = () => {};
    restoreDraft = () => {};
    storeDraft = () => {};
    connectThreadWs = () => {};
    closePcSessionWs = () => {};
    stopIdleDetail = () => {};
    resetHistory = () => {};
    beginScrollPositioning = () => {};
    scrollBottom = () => {};
    clearScrollPositioning = () => {};
    closeMeter = () => {};
    closeSideFilter = () => {};
    closeBranch = () => {};
    closeSubagent = () => {};
    updateHistoryLocation = () => {};
    rememberOpen = () => {};
    markThreadRead = () => {};
    mergeLiveMessages = (fetched) => (Array.isArray(fetched) ? fetched.slice() : []);
    mergeThreadKeepingTurnControl = (_prev, update) => update;
    confirmThreadSubagentOverride = () => {};
    overlayThreadChoice = () => {};
    restoreComposerChoice = () => {};
    syncCompactThread = () => {};
    renderThreads = () => {};
    showToast = () => {};
    state.uiPrefs = state.uiPrefs || {};
    state.uiPrefs.thinking_display = 'auto';
    state.threads = state.threads || [];
    state.pcSessions = state.pcSessions || [];
    state.compactingThreads = state.compactingThreads || new Map();
    state.thinkTranslations = state.thinkTranslations || new Map();
    globalThis.__test = {
      state, cards, detailCache, detailCacheGen, validVersion,
      beginSelection, loadThread, conversationData, finishConversationView,
      setLivePrefetchHit, conversationSignature, currentConversationSignature,
      captureChatScrollAnchor, restoreChatScrollAnchor, applyReadingTarget, shrinkReadingFloor,
      runReadingKeeper, readingKeeperState, runCardBatch, updateCard,
      setNode(id, value) { nodesMapSet(id, value); },
      setFollow(value) { follow = value; },
      setScrollPositioning(value) { scrollPositioning = value; },
      getRendered() { return { path: renderedPath, version: renderedVersion, sig: renderedSignature }; },
      setRendered(path, version, sig) { renderedPath = path; renderedVersion = version; renderedSignature = sig; },
      setCapture(fn) { captureChatScrollAnchor = fn; },
      setRestore(fn) { restoreChatScrollAnchor = fn; },
      getBatchDepth() { return cardBatchDepth; },
    };
  `;
  // nodesMapSet 注入到 VM 作用域之外，通过闭包读取外部 nodes Map。
  ctx.__nodes = nodes;
  const script = SOURCE.replace('  init();', epilogue)
    .replace("'use strict';", "'use strict';const nodesMapSet=(id,v)=>__nodes.set(id,v);");
  vm.runInNewContext(script, ctx);
  return { ctx, nodes, node, pending, calls, test: ctx.__test };
}

async function testSwitchRenderOnce() {
  const fx = createFixture();
  const { test, pending, calls, node, ctx } = fx;
  const V1 = 'a'.repeat(64), V2 = 'b'.repeat(64);
  const thread = { id: 't1', title: 'T1', permission_mode: 'auto', preferred_engine: 'agy' };
  const messages = [{ id: 1, role: 'user', status: 'done', content: 'hi', created_at: 1 }];
  const detail = { thread, messages, compact_events: [], compaction_status: null, before: null, version: V1 };

  // 1) 命中 freshCached 已渲染，网络返回同版本完整数据 -> 跳过二次 renderStream。
  test.detailCache.set('/api/threads/t1', detail);
  const p1 = test.loadThread('t1', true);
  assert.equal(calls.renderStreams, 1, '缓存命中首显应只渲染 1 次');
  await tick();
  assert.equal(pending.length, 1, '应发起一次详情校验请求');
  assert.ok(pending[0].url.startsWith('/api/threads/t1?page=1&slim=1'), '详情请求地址异常：' + pending[0].url);
  assert.match(pending[0].url, /known_version=/, '应携带 known_version 校验');
  pending[0].resolve(JSON.parse(JSON.stringify(detail)));
  await p1;
  assert.equal(calls.renderStreams, 1, '网络回包与已渲染版本一致时不得二次 renderStream');

  // 2) liveHit（无合法 version）与已渲染消息签名一致 -> 同样跳过二次 renderStream。
  const liveThread = { id: 'live1', title: 'Live', permission_mode: 'auto', preferred_engine: 'agy' };
  const liveMsgs = [{ id: 2, role: 'user', status: 'done', content: 'live hello', created_at: 2 }];
  const liveDetail = { thread: liveThread, messages: liveMsgs, compact_events: [], compaction_status: null, before: null };
  test.detailCache.set('/api/threads/live1', liveDetail);
  test.setLivePrefetchHit('/api/threads/live1', JSON.parse(JSON.stringify(liveDetail)));
  calls.renderStreams = 0;
  const p2 = test.loadThread('live1', true);
  await p2;
  assert.equal(calls.renderStreams, 1, 'liveHit 与已渲染签名一致时不得二次 renderStream');

  // 3) 冷切换无缓存：beginSelection 只显示 skeleton，不执行空态 renderStream；回包后仅渲染 1 次。
  test.detailCache.clear();
  calls.renderStreams = 0;
  node('chatStream').innerHTML = '';
  const coldDetail = {
    thread: { id: 'cold1', title: 'Cold', permission_mode: 'auto', preferred_engine: 'agy' },
    messages: [{ id: 3, role: 'user', status: 'done', content: 'cold hello', created_at: 3 }],
    compact_events: [], compaction_status: null, before: null, version: V2,
  };
  const p3 = test.loadThread('cold1', true);
  assert.equal(calls.renderStreams, 0, '冷切换 beginSelection 不应先跑空态 renderStream');
  assert.match(node('chatStream').innerHTML, /chat-skeleton/, '冷切换应直接显示骨架屏');
  await tick();
  const coldReq = pending.find(row => row.url.startsWith('/api/threads/cold1'));
  assert.ok(coldReq, '冷切换缺少详情请求');
  coldReq.resolve(coldDetail);
  await p3;
  assert.equal(calls.renderStreams, 1, '冷切换回包后应只渲染 1 次');
}

function testBatchAnchorOnce() {
  const fx = createFixture();
  const { test, calls } = fx;
  test.setFollow(false);
  test.setScrollPositioning(false);
  test.setCapture(() => { calls.captures++; return null; });
  test.setRestore(() => { calls.restores++; });
  let innerDepth = 0, outerDepth = 0;
  test.runCardBatch(() => {
    outerDepth = test.getBatchDepth();
    test.runCardBatch(() => { innerDepth = test.getBatchDepth(); });
  });
  assert.equal(calls.captures, 1, '整批渲染锚点采集应只执行 1 次');
  assert.equal(calls.restores, 1, '整批渲染锚点恢复应只执行 1 次');
  assert.equal(outerDepth, 1, '外层批量渲染深度应为 1');
  assert.equal(innerDepth, 1, '嵌套批量渲染应复用外层批次，不重复采集/恢复锚点');
}

function testCaptureAnchorNearbyOnly() {
  const fx = createFixture();
  const { test, calls } = fx;
  test.setFollow(false);
  test.setScrollPositioning(false);
  let rectCalls = 0;
  const blocks = [];
  for (let i = 0; i < 60; i++) {
    const top = i * 100;
    const block = {
      dataset: { msgId: String(i) },
      getBoundingClientRect() {
        rectCalls++;
        return { top, bottom: top + 100, height: 100, width: 400, left: 0, right: 400 };
      },
      matches: selector => selector.includes('data-msg-id'),
      querySelectorAll: () => [],
    };
    blocks.push(block);
  }
  const stream = { children: blocks };
  const sc = {
    classList: { contains: () => false },
    getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600, width: 400, left: 0, right: 400 }),
    querySelector: () => null,
  };
  test.setNode('chatScroll', sc);
  test.setNode('chatStream', stream);
  const anchor = test.captureChatScrollAnchor();
  assert.ok(anchor && anchor.anchorKey === 'message:1', '应锚定视口顶部附近的具名消息块，实际=' + anchor?.anchorKey);
  assert.equal(calls.getComputedStyle, 0, 'captureChatScrollAnchor 不得逐节点调用 getComputedStyle');
  assert.ok(rectCalls < 25, `captureChatScrollAnchor 不应全表扫描 60 个节点，实际 getBoundingClientRect 调用 ${rectCalls} 次`);
}

function testApplyReadingTargetNoReadAfterWrite() {
  const fx = createFixture();
  const { test } = fx;
  const events = [];
  let scrollTop = 0;
  let floorEl = null;
  const sc = {
    clientHeight: 600,
    get scrollHeight() { events.push('read:scrollHeight'); return 1000 + (floorEl ? Number(floorEl.style._h) || 0 : 0); },
    get scrollTop() { events.push('read:scrollTop'); return scrollTop; },
    set scrollTop(value) { events.push('write:scrollTop'); scrollTop = value; },
    append(el) { el.parentNode = sc; sc.lastElementChild = el; floorEl = el; },
    lastElementChild: null,
  };
  const origCreate = fx.ctx.document.createElement;
  fx.ctx.document.createElement = tag => {
    const el = makeNode(tag);
    let height = 0;
    Object.defineProperty(el.style, 'height', {
      get() { return height ? `${height}px` : '0px'; },
      set(value) {
        events.push('write:floorHeight');
        height = parseFloat(value) || 0;
        el.style._h = height;
      },
    });
    Object.defineProperty(el.style, '_h', { get() { return height; }, set(value) { height = value; } });
    return el;
  };
  const k = { floor: null, floorPx: 0 };
  test.applyReadingTarget(k, sc, 900, true);
  fx.ctx.document.createElement = origCreate;
  assert.equal(k.floorPx, 596, '垫块高度应按目标位置 + 余量计算');
  assert.equal(scrollTop, 900, '目标 scrollTop 应被准确写入');
  const firstWrite = events.findIndex(ev => ev.startsWith('write:'));
  assert.ok(firstWrite > 0, '应发生写入');
  assert.deepEqual(events.slice(firstWrite).filter(ev => ev.startsWith('read:')), [],
    'applyReadingTarget 写 floor.style.height 后不得再读 scrollHeight/scrollTop：' + JSON.stringify(events));
}

function testReadingKeeperNoJumpAndReadBeforeWrite() {
  const fx = createFixture();
  const { test, node } = fx;
  const events = [];
  let scrollTop = 100;
  const sc = {
    classList: { contains: () => false },
    clientHeight: 600,
    scrollHeight: 1000,
    get scrollTop() { events.push('read:scrollTop'); return scrollTop; },
    set scrollTop(value) { events.push('write:scrollTop'); scrollTop = value; },
    getBoundingClientRect: () => { events.push('read:scRect'); return { top: 0, bottom: 600, height: 600, width: 400, left: 0, right: 400 }; },
    append(el) { el.parentNode = sc; sc.lastElementChild = el; },
    lastElementChild: null,
  };
  const block = {
    tagName: 'DIV', isConnected: true, offsetTop: 200, offsetParent: null, firstElementChild: null,
    dataset: { msgId: 'm1' }, children: [], textContent: 'block',
    matches: () => false,
    getBoundingClientRect: () => {
      events.push('read:blockRect');
      const top = block.offsetTop - sc.scrollTop;
      return { top, bottom: top + 300, height: 300, width: 400, left: 0, right: 400 };
    },
    getElementsByTagName: () => [],
  };
  const p = {
    tagName: 'P', isConnected: true, offsetTop: 0, offsetParent: block, firstElementChild: null,
    dataset: {}, children: [], textContent: 'anchor paragraph text',
    matches: selector => String(selector).includes('p,'),
    getBoundingClientRect: () => {
      events.push('read:pRect');
      const top = block.offsetTop - sc.scrollTop;
      return { top, bottom: top + 300, height: 300, width: 400, left: 0, right: 400 };
    },
    getClientRects: () => [{ top: 0 }],
    getElementsByTagName: () => [],
  };
  block.firstElementChild = p;
  block.children = [p];
  block.parent = null;
  const stream = {
    style: {},
    children: [block],
    contains: target => target === block || target === p,
    offsetHeight: 1000,
    getElementsByTagName: tag => (tag === 'P' ? [p] : []),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  block.offsetParent = stream;
  stream.offsetParent = sc;
  stream.offsetTop = 0;
  test.setNode('chatScroll', sc);
  test.setNode('chatStream', stream);
  test.setFollow(false);
  test.setScrollPositioning(false);
  test.state.messages = [{ id: 1, role: 'assistant', status: 'done', content: 'x' }];
  test.state.activeThreadId = 'read-thread';
  test.state.activePcSessionId = null;
  test.setRendered('/api/threads/read-thread', 'v', 'sig');

  // 首帧采集锚点。
  test.runReadingKeeper();
  const k = test.readingKeeperState();
  assert.ok(k.anchor, '首帧应采集阅读锚点');
  assert.equal(k.anchor.st, 100, '锚点滚动基准应等于当前 scrollTop');

  // 上方内容增长 50px：应补偿 scrollTop +50，保持视口内段落位置不变（无回跳）。
  events.length = 0;
  block.offsetTop = 250;
  test.runReadingKeeper();
  assert.equal(scrollTop, 150, '上方内容增长后应把 scrollTop 补偿 +50');
  assert.equal(block.offsetTop - scrollTop, 100, '锚点段落应保持在原视口位置，不发生回跳');
  assert.equal(k.anchor.st, 150, '锚点基准应更新到新的 scrollTop');
  const firstWrite = events.findIndex(ev => ev.startsWith('write:'));
  assert.ok(firstWrite > 0, '应发生 scrollTop 写入');
  assert.deepEqual(events.slice(firstWrite).filter(ev => ev.startsWith('read:')), [],
    'runReadingKeeper 写 scrollTop 后不得再读布局：' + JSON.stringify(events));
}

(async () => {
  await testSwitchRenderOnce();
  testBatchAnchorOnce();
  testCaptureAnchorNearbyOnly();
  testApplyReadingTargetNoReadAfterWrite();
  testReadingKeeperNoJumpAndReadBeforeWrite();
  console.log('切换对话单次渲染与阅读位置保持层布局性能测试全部通过');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
