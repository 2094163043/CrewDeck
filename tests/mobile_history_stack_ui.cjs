'use strict';
// 全站手机端浮层返回栈专项契约测试：直接加载 static/src 源码片段验证，
// 不启动服务、不构建 static/app.js。覆盖主弹层→子代理抽屉→问题快跳列表三层逐级返回、
// 主动关闭同步清理栈与历史项、既有 5 子浮层桥接，以及两处正则反引号转义。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function between(text, start, end) {
  const a = text.indexOf(start);
  assert.ok(a >= 0, '缺少源码起点：' + start);
  const b = text.indexOf(end, a + start.length);
  assert.ok(b > a, '缺少源码终点：' + end);
  return text.slice(a, b);
}

const source70 = read('static/src/70_pty_bootstrap.js');
const source90 = read('static/src/90_events_init.js');

const historyStackCode = source70.slice(source70.indexOf('  // ===== 全站统一移动端浮层返回栈 ====='));
assert.ok(historyStackCode.includes('const TailAIOverlayHistory'), '70_pty_bootstrap.js 缺少 TailAIOverlayHistory');
assert.ok(historyStackCode.includes('__tailaiOverlay'), '统一返回栈须写入 __tailaiOverlay 状态标记');

const questionWrapperCode = between(
  source90,
  '  function tailaiOverlayHistoryApi()',
  '  function bindChatJumpControls(){'
);
const closeSubagentCode = between(
  source90,
  '  function closeSubagent(opts = null){',
  '  function openSubagent(id,seedOrOpts){'
);
const openSubagentCode = between(
  source90,
  '  function openSubagent(id,seedOrOpts){',
  '  function renderSubagentFileDiffContent(run,fc){'
);
const closeBranchCode = between(
  source90,
  '  function closeBranch(opts){',
  '  function branchControls(b){'
);
const openBranchCode = between(
  source90,
  '  function openBranch(thread){',
  '  function bindBranch(){'
);

function makeElement(id) {
  const classes = new Set();
  const children = [];
  return {
    id,
    hidden: false,
    textContent: '',
    innerHTML: '',
    value: '',
    scrollTop: 0,
    dataset: {},
    style: {},
    children,
    classList: {
      contains: name => classes.has(name),
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name); else classes.delete(name);
        return on;
      },
    },
    focus() {},
    append(...nodes) { children.push(...nodes); },
    replaceChildren() { children.length = 0; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return {width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0}; },
  };
}

function createHarness() {
  const initialUrl = 'https://tailai.test/chat#thread-abc';
  const elements = new Map();
  const hiddenByDefault = new Set([
    'sheetOverlay', 'subagentPane', 'subagentShade', 'branchPane', 'branchShade',
    'questionQuickSheet', 'questionQuickBackdrop', 'subagentNotice',
  ]);
  const getEl = id => {
    if (!elements.has(id)) {
      const el = makeElement(id);
      el.hidden = hiddenByDefault.has(id);
      elements.set(id, el);
    }
    return elements.get(id);
  };

  const listeners = [];
  const history = {
    state: null,
    entries: [{state: null, url: initialUrl}],
    index: 0,
    pushState(state, _title, url) {
      this.entries.splice(this.index + 1);
      this.entries.push({state, url: url || initialUrl});
      this.index = this.entries.length - 1;
      this.state = state;
    },
    replaceState(state, _title, url) {
      this.entries[this.index] = {state, url: url || this.entries[this.index].url};
      this.state = state;
    },
    go(delta) {
      const next = this.index + delta;
      if (next < 0 || next >= this.entries.length) return;
      this.index = next;
      this.state = this.entries[next].state;
      for (const fn of listeners.slice()) fn({state: this.state});
    },
    back() { this.go(-1); },
    forward() { this.go(1); },
  };
  const location = {href: initialUrl};
  const fakeWindow = {
    history,
    location,
    innerWidth: 390,
    addEventListener(type, fn) {
      if (type === 'popstate') listeners.push(fn);
    },
    matchMedia(query) {
      return {matches: query.includes('pointer: coarse') || query.includes('max-width')};
    },
  };
  const document = {
    getElementById: id => getEl(id),
    createElement: tag => makeElement(tag),
    querySelector: () => null,
  };

  const legacyOverlayNav = {
    push() {},
    remove() {},
    removeTopIf() {},
    stackIds() { return []; },
    isHandlingPop() { return false; },
  };
  fakeWindow.CrewDeckOverlayNav = legacyOverlayNav;

  const context = vm.createContext({
    console,
    URL,
    Promise,
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakSet,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Error,
    setTimeout,
    clearTimeout,
    document,
    window: fakeWindow,
    history,
    location,
    navigator: {maxTouchPoints: 5},
    state: {uiPrefs: {drawer_open: false}, activeThreadId: 'thread-abc'},
    sideDrafts: new Map(),
    $: getEl,
    resetSubagentRefreshFeedback() {},
    resetOperationButton() {},
    setOverview() {},
    getSubagentRunCache: id => ({run: {id, status: 'done', version: 'v1'}, version: 'v1'}),
    isSubagentRunActive: () => false,
    applySubagentRunToView() {},
    refreshSubagent: () => Promise.resolve(true),
    createBranchMessageView() {},
    branchResizerController: undefined,
    syncShellOverlayStateClasses() {},
    renderBranchFiles() {},
    hydrateBranchFromCache: () => ({hit: true}),
    branchControls() {},
    syncBranchSidebarHighlight() {},
    connectBranch() {},
    focusWithoutKeyboard() {},
    toggleMobileSidebar() {},
    destroyBranchMessageView() {},
    buildSubagentSeedRun: seed => seed,
    findSubagentSummarySeed: () => null,
  });

  // 主弹层原始开关桩：真实 20_messages_modes.js 的 DOM 操作不在本单测试范围，
  // 这里仅模拟 hidden 切换，由 70 中真实包装代码接管压栈/出栈。
  const sheetOverlay = getEl('sheetOverlay');
  const sheetStubCode = `
    function openSheet(title, html, wide = false, opts = null) {
      const overlay = document.getElementById('sheetOverlay');
      overlay.hidden = false;
      overlay.dataset.title = String(title || '');
      return overlay;
    }
    function closeSheet(opts = null) {
      const overlay = document.getElementById('sheetOverlay');
      overlay.hidden = true;
      return true;
    }
  `;
  vm.runInContext(sheetStubCode, context);
  vm.runInContext(
    historyStackCode + '\nthis.__overlay = TailAIOverlayHistory;\nthis.__sheet = {open: (...a) => openSheet(...a), close: (...a) => closeSheet(...a)};',
    context
  );
  context.__overlay.setEnvironmentForTests({window: fakeWindow, history, location, isMobile: true});

  const questionOpenStub = `
    function openQuestionQuickSheet() {
      const sheet = document.getElementById('questionQuickSheet');
      if (!sheet) return;
      sheet.hidden = false;
    }
    function closeQuestionQuickSheet() {
      const sheet = document.getElementById('questionQuickSheet');
      if (sheet) sheet.hidden = true;
    }
  `;
  vm.runInContext(questionOpenStub, context);
  vm.runInContext(
    questionWrapperCode + '\n' +
    'let subagentView = null;\n' +
    'let side = null;\n' +
    'let branchComposing = false;\n' +
    closeSubagentCode + '\n' +
    openSubagentCode + '\n' +
    closeBranchCode + '\n' +
    openBranchCode + '\n' +
    `this.__ui = {
      openSubagent,
      closeSubagent,
      openBranch,
      closeBranch,
      openQuestionQuickSheet: (...a) => openQuestionQuickSheet(...a),
      closeQuestionQuickSheet: (...a) => closeQuestionQuickSheet(...a),
      getSubagentView: () => subagentView,
      getSide: () => side,
    };`,
    context
  );

  return {
    context,
    history,
    location,
    initialUrl,
    elements,
    getEl,
    overlay: context.__overlay,
    sheet: context.__sheet,
    ui: context.__ui,
    legacyOverlayNav,
    fakeWindow,
  };
}

async function testThreeLayerPopstate() {
  const h = createHarness();
  const {overlay, sheet, ui, history, location, getEl} = h;

  // 1) 主弹层
  sheet.open('设置', '<div>settings</div>', true);
  assert.equal(getEl('sheetOverlay').hidden, false, '主弹层应打开');
  assert.deepEqual(Array.from(overlay.stackIds()), ['sheet-overlay']);
  assert.equal(history.state.__tailaiOverlay, 'sheet-overlay');
  assert.equal(history.state.depth, 1);
  assert.equal(location.href, h.initialUrl, '主弹层压栈不得修改 URL');

  // 2) 子代理抽屉
  await ui.openSubagent('run-1');
  assert.equal(getEl('subagentPane').hidden, false, '子代理抽屉应打开');
  assert.deepEqual(Array.from(overlay.stackIds()), ['sheet-overlay', 'subagent-pane']);
  assert.equal(history.state.__tailaiOverlay, 'subagent-pane');
  assert.equal(history.state.depth, 2);
  assert.equal(location.href, h.initialUrl, '子代理抽屉压栈不得修改 URL');

  // 3) 问题快跳列表
  ui.openQuestionQuickSheet();
  assert.equal(getEl('questionQuickSheet').hidden, false, '问题快跳列表应打开');
  assert.deepEqual(Array.from(overlay.stackIds()), ['sheet-overlay', 'subagent-pane', 'question-quick-sheet']);
  assert.equal(history.state.__tailaiOverlay, 'question-quick-sheet');
  assert.equal(history.state.depth, 3);
  assert.equal(location.href, h.initialUrl, '问题快跳压栈不得修改 URL');
  assert.equal(history.entries.length, 4, '三层浮层应只压入 3 条历史项');

  // 第 1 次系统返回：只关闭栈顶问题快跳
  history.back();
  assert.equal(getEl('questionQuickSheet').hidden, true, '第 1 次 popstate 应关闭问题快跳');
  assert.equal(getEl('subagentPane').hidden, false, '第 1 次 popstate 不应关闭子代理抽屉');
  assert.equal(getEl('sheetOverlay').hidden, false, '第 1 次 popstate 不应关闭主弹层');
  assert.deepEqual(Array.from(overlay.stackIds()), ['sheet-overlay', 'subagent-pane']);
  assert.equal(location.href, h.initialUrl, '第 1 次返回 URL 不变');

  // 第 2 次系统返回：只关闭子代理抽屉
  history.back();
  assert.equal(getEl('subagentPane').hidden, true, '第 2 次 popstate 应关闭子代理抽屉');
  assert.equal(getEl('sheetOverlay').hidden, false, '第 2 次 popstate 不应关闭主弹层');
  assert.deepEqual(Array.from(overlay.stackIds()), ['sheet-overlay']);
  assert.equal(location.href, h.initialUrl, '第 2 次返回 URL 不变');

  // 第 3 次系统返回：关闭主弹层，回到页面初始历史
  history.back();
  assert.equal(getEl('sheetOverlay').hidden, true, '第 3 次 popstate 应关闭主弹层');
  assert.deepEqual(Array.from(overlay.stackIds()), []);
  assert.equal(history.state, null, '全部退出后历史状态应回到页面初始态');
  assert.equal(location.href, h.initialUrl, '第 3 次返回 URL 不变');
  assert.equal(history.index, 0, '连续 3 次返回应回到初始历史位置');
}

async function testActiveCloseCleansStack() {
  const h = createHarness();
  const {overlay, sheet, ui, history, location, getEl} = h;

  sheet.open('设置', '<div>settings</div>', true);
  await ui.openSubagent('run-1');
  ui.openQuestionQuickSheet();
  assert.equal(history.index, 3);

  // 主动点击问题快跳关闭按钮：仅移除顶层并回退自身历史项，不误伤下层。
  ui.closeQuestionQuickSheet();
  assert.equal(getEl('questionQuickSheet').hidden, true, '主动关闭问题快跳应隐藏自身');
  assert.equal(getEl('subagentPane').hidden, false, '主动关闭问题快跳不得连带关闭子代理抽屉');
  assert.equal(getEl('sheetOverlay').hidden, false, '主动关闭问题快跳不得连带关闭主弹层');
  assert.deepEqual(Array.from(overlay.stackIds()), ['sheet-overlay', 'subagent-pane']);
  assert.equal(history.index, 2, '主动关闭应回退自身压入的历史项');
  assert.equal(history.state.__tailaiOverlay, 'subagent-pane');
  assert.equal(location.href, h.initialUrl, '主动关闭 URL 不变');

  // 主动关闭子代理抽屉：同步清理栈项与历史项，主弹层仍保持打开。
  ui.closeSubagent();
  assert.equal(getEl('subagentPane').hidden, true, '主动关闭子代理抽屉应隐藏自身');
  assert.equal(getEl('sheetOverlay').hidden, false, '主动关闭子代理抽屉不得关闭主弹层');
  assert.deepEqual(Array.from(overlay.stackIds()), ['sheet-overlay']);
  assert.equal(history.index, 1, '主动关闭子代理应回退自身历史项');
  assert.equal(history.state.__tailaiOverlay, 'sheet-overlay');
  assert.equal(location.href, h.initialUrl, '主动关闭子代理 URL 不变');

  // 主动关闭主弹层：清空栈并回到初始历史，不留脏 history 项。
  sheet.close();
  assert.equal(getEl('sheetOverlay').hidden, true, '主动关闭主弹层应隐藏自身');
  assert.deepEqual(Array.from(overlay.stackIds()), []);
  assert.equal(history.index, 0, '主动关闭主弹层应回到初始历史位置');
  assert.equal(history.state, null, '主动关闭全部浮层后不应残留历史状态');
  assert.equal(location.href, h.initialUrl, '主动关闭主弹层 URL 不变');
}

async function testLegacyAndBranchUnified() {
  const h = createHarness();
  const {overlay, sheet, ui, history, location, getEl, legacyOverlayNav} = h;

  // 既有 5 子浮层通过 CrewDeckOverlayNav 桥接到同一栈，可与新浮层混合逐层出栈。
  let closedFromPop = 0;
  legacyOverlayNav.push('meter-popover', () => { closedFromPop += 1; });
  assert.deepEqual(Array.from(overlay.stackIds()), ['meter-popover']);
  sheet.open('设置', '<div>settings</div>', true);
  ui.openQuestionQuickSheet();
  assert.deepEqual(Array.from(overlay.stackIds()), ['meter-popover', 'sheet-overlay', 'question-quick-sheet']);

  history.back();
  assert.equal(getEl('questionQuickSheet').hidden, true, '混合栈第 1 次返回应只关闭问题快跳');
  assert.equal(getEl('sheetOverlay').hidden, false, '混合栈第 1 次返回不应关闭主弹层');
  assert.equal(closedFromPop, 0, '既有子浮层不应被提前消费');
  assert.deepEqual(Array.from(overlay.stackIds()), ['meter-popover', 'sheet-overlay']);

  history.back();
  assert.equal(getEl('sheetOverlay').hidden, true, '混合栈第 2 次返回应关闭主弹层');
  assert.equal(closedFromPop, 0, '既有子浮层仍不应被提前消费');
  assert.deepEqual(Array.from(overlay.stackIds()), ['meter-popover']);

  history.back();
  assert.equal(closedFromPop, 1, '第 3 次返回应关闭既有子浮层');
  assert.deepEqual(Array.from(overlay.stackIds()), []);
  assert.equal(location.href, h.initialUrl, '混合栈逐层返回 URL 不变');

  // 侧边对话切换为子代理抽屉时复用同一历史层级，避免同步 back+push 造成历史错位。
  assert.equal(history.index, 0, '前置返回后应位于初始历史位置');
  ui.openBranch({id: 'branch-1', title: '侧边对话'});
  assert.equal(getEl('branchPane').hidden, false, '侧边对话应打开');
  assert.deepEqual(Array.from(overlay.stackIds()), ['branch-pane']);
  const historyAfterBranch = history.entries.length;
  assert.equal(history.index, 1, '侧边对话应压入一层历史');
  assert.equal(historyAfterBranch, 2, '侧边对话应只保留初始项与自身一层历史');
  await ui.openSubagent('run-1');
  assert.equal(getEl('branchPane').hidden, true, '打开子代理抽屉应关闭侧边对话');
  assert.equal(getEl('subagentPane').hidden, false, '子代理抽屉应打开');
  assert.deepEqual(Array.from(overlay.stackIds()), ['subagent-pane']);
  assert.equal(history.entries.length, historyAfterBranch, '侧边对话→子代理抽屉应复用历史项而非额外压栈');
  history.back();
  assert.equal(getEl('subagentPane').hidden, true, '返回应关闭子代理抽屉');
  assert.deepEqual(Array.from(overlay.stackIds()), []);
  assert.equal(location.href, h.initialUrl, '侧边对话/子代理切换返回 URL 不变');
}

function testRegexBackticksEscaped() {
  const bridge = read('static/src/82_native_client_bridge.js');
  const events = read('static/src/90_events_init.js');
  assert.ok(bridge.includes("text = text.replace(/\\x60+/g, '')"), '82_native_client_bridge.js 反引号正则须使用 \\x60 转义');
  assert.ok(events.includes(".replace(/\\x60+([^\\x60]+)\\x60+/g,'$1')"), '90_events_init.js 反引号正则须使用 \\x60 转义');
  assert.doesNotMatch(bridge, /replace\(\/`/, '82_native_client_bridge.js 不得残留裸反引号正则');
  assert.doesNotMatch(events, /replace\(\/`/, '90_events_init.js 不得残留裸反引号正则');
  // 语义等价校验：转义后的正则与原始正则匹配行为一致。
  const stripAll = new RegExp('\\x60+', 'g');
  const stripWrap = new RegExp('\\x60+([^\\x60]+)\\x60+', 'g');
  assert.equal('a`b``c'.replace(stripAll, ''), 'abc');
  assert.equal('**`code`**'.replace(stripWrap, '$1'), '**code**');
}

(async () => {
  await testThreeLayerPopstate();
  await testActiveCloseCleansStack();
  await testLegacyAndBranchUnified();
  testRegexBackticksEscaped();
  console.log('PASS mobile_history_stack_ui: 3 层逐级 popstate、主动关闭清理、5 子浮层桥接与正则反引号转义全部通过');
})().catch(error => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
