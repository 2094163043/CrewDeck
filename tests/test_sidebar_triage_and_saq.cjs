'use strict';

// W2-F3 侧栏多会话批复流 + 子代理冒泡提问来源角标 的静态校验与轻量 DOM/VM 契约测试。
// 覆盖：语法与禁用项静态校验；折叠文件夹保留当前打开会话；多引擎重叠图标栈；
// 暂搁判定 isThreadSnoozed / snoozeThread 与收件箱过滤；连续批复跳转 getNextPendingTriageThread /
// jumpToNextPendingTriage（跳过已暂搁）；89_interactive_questions.js 渲染 source='subagent' 来源角标与跳转按钮。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'static/src');
const SHELL_PATH = path.join(ROOT, 'static/src/10_shell_threads.js');
const IQ_PATH = path.join(ROOT, 'static/src/89_interactive_questions.js');
const SHELL_SOURCE = fs.readFileSync(SHELL_PATH, 'utf8');
const IQ_SOURCE = fs.readFileSync(IQ_PATH, 'utf8');
const clone = (value) => JSON.parse(JSON.stringify(value));

// ---------------------------------------------------------------------------
// 一、静态校验：语法合法、无 backdrop-filter、无原生 <select>、关键实现齐备
// ---------------------------------------------------------------------------
function testStaticChecks() {
  // 与验收命令 1 等价的完整语法解析。
  new vm.Script(SHELL_SOURCE, { filename: '10_shell_threads.js' });
  new vm.Script(IQ_SOURCE, { filename: '89_interactive_questions.js' });

  for (const [name, source] of [['10_shell_threads.js', SHELL_SOURCE], ['89_interactive_questions.js', IQ_SOURCE]]) {
    assert.doesNotMatch(source, /backdrop-filter/i, name + ' 不得引入 backdrop-filter');
    assert.doesNotMatch(source, /<select[\s>]/i, name + ' 不得引入原生 <select>');
  }

  for (const marker of [
    'function renderEngineIconStack(', 'function isThreadSnoozed(', 'async function snoozeThread(',
    'function getNextPendingTriageThread(', 'async function jumpToNextPendingTriage(',
    'window.TailAISidebarTriage', 'is-collapsed-active', 'snooze-pill', 'engine-icon-stack',
    'data-unsnooze-tid', '已暂搁', '待处理会话已全部清零',
  ]) {
    assert.ok(SHELL_SOURCE.includes(marker), '10_shell_threads.js 缺少实现标记：' + marker);
  }
  for (const marker of [
    '.iq-subagent-origin', '.iq-subagent-jump', 'data-jump-subagent', '查看子代理',
    'subagentOriginInfo', 'engine-icon-stack', 'engine-stack-item', 'snooze-pill', 'is-collapsed-active',
  ]) {
    assert.ok(IQ_SOURCE.includes(marker), '89_interactive_questions.js 缺少实现标记：' + marker);
  }
  // 明暗双主题靠 CSS 变量适配：新增样式必须引用主题变量而非硬编码背景。
  assert.match(IQ_SOURCE, /\.iq-subagent-origin\{[^}]*var\(--/);
  assert.match(IQ_SOURCE, /\.snooze-pill\{[^}]*var\(--/);
  assert.match(IQ_SOURCE, /\.engine-stack-item[^{]*\{[^}]*transform:/);
}

// ---------------------------------------------------------------------------
// 二、10_shell_threads.js 集成沙箱：整包加载并暴露内部实现
// ---------------------------------------------------------------------------
function shellApp() {
  const nodes = new Map();
  function element(id) {
    if (!nodes.has(id)) nodes.set(id, {
      id, value: '', hidden: false, innerHTML: '', textContent: '', dataset: {}, style: {},
      classList: { toggle() {}, contains() { return false; }, add() {}, remove() {} },
      setAttribute(name, value) { this[name] = value; },
      addEventListener() {}, appendChild() {}, querySelector() { return null; }, querySelectorAll() { return []; },
    });
    return nodes.get(id);
  }
  const document = {
    hidden: false, visibilityState: 'visible', documentElement: element('html'), head: element('head'),
    getElementById: element, createElement: element,
    querySelector() { return null; }, querySelectorAll() { return []; }, addEventListener() {},
  };
  const window = { addEventListener() {} };
  const calls = { threads: [], selected: [], toasts: [], requests: [] };
  const parts = fs.readdirSync(SRC_DIR).filter(name => name.endsWith('.js')).sort()
    .map(name => fs.readFileSync(path.join(SRC_DIR, name), 'utf8'));
  const bundle = 'let follow = true;\n(() => {\n\'use strict\';\n' + parts.join('') + '\n})();\n';
  const bootstrap = `
    const realRenderThreads = renderThreads;
    Object.assign(globalThis, {__triage: {state, renderSidebarGroup, renderEngineIconStack, isThreadSnoozed,
      snoozeThread, getNextPendingTriageThread, jumpToNextPendingTriage, renderThreads: realRenderThreads,
      rowSub, inferredInbox, inboxSideBadge, inboxItems, currentThreadId, iconForEngine, snoozePillHtml,
      statusSidebarHtml, renderPcSidebarRow}, setReply: value => { __reply = value; }});
    renderThreads = rows => __calls.threads.push(rows ? Array.from(rows) : null);
    paintInbox = () => {};
    selectThread = async tid => { __calls.selected.push(tid); };
    showToast = text => __calls.toasts.push({text});
    apiFetch = async (path, opts) => { __calls.requests.push({path, opts}); if (__reply && typeof __reply === 'object' && typeof __reply.message === 'string' && typeof __reply.stack === 'string') throw __reply; return typeof __reply === 'function' ? __reply() : __reply; };
    refreshOverview = () => {}; syncPcStatusUI = () => {}; syncSideFilterUI = () => {};
    scheduleSidebarTimeRefresh = () => {}; syncComposerActions = () => {}; renderQueueTray = () => {};
    scrollBottom = () => {}; loadThread = async () => {}; closeSheet = () => {}; syncAppBadge = () => {};
  `;
  const context = {
    window, document, navigator: {}, console, setTimeout, clearTimeout, crypto: require('node:crypto').webcrypto,
    localStorage: { getItem() { return null; }, setItem() {} }, CSS: { escape: String },
    location: { protocol: 'https:', host: 'localhost' }, __calls: calls, __reply: {},
    WebSocket: class { constructor(url) { this.url = url; } close() {} },
  };
  vm.runInNewContext(bundle.replace('  init();', bootstrap), context, { filename: 'sidebar_triage_bundle.js' });
  assert.ok(context.__triage && typeof context.__triage.isThreadSnoozed === 'function', '集成沙箱必须暴露侧栏批复流内部实现');
  return {
    ...context.__triage, calls, document, window,
    setReply(value) { context.__reply = value; },
  };
}

function baseThread(id, workspace, updated) {
  return { id, title: '会话 ' + id, workspace_dir: workspace, updated_at: updated, last_status: 'done', unread_done: 0 };
}

// ---------------------------------------------------------------------------
// 三、折叠文件夹保留当前打开会话
// ---------------------------------------------------------------------------
function testCollapsedFolderKeepsActiveRow() {
  const app = shellApp();
  const { state } = app;
  state.sideScope = 'cloud';
  state.workspaces = [{ path: '/w/proj', name: 'proj' }];
  state.uiPrefs.sidebar_mode = 'folders';
  state.uiPrefs.sidebar_group_by = 'project';
  state.threads = [baseThread('t-active', '/w/proj', 200), baseThread('t-hidden', '/w/proj', 100)];

  // 场景一：真实 renderThreads 走云端文件夹分组分支，折叠组下方必须单独保留当前活跃行。
  state.activeThreadId = 't-active';
  state.uiPrefs.collapsed_folders = ['/w/proj'];
  app.renderThreads();
  const collapsedHtml = app.document.getElementById('threadList').innerHTML;
  assert.match(collapsedHtml, /is-collapsed-active/, '折叠组必须单独渲染当前打开的会话');
  assert.match(collapsedHtml, /data-tid="t-active"/);
  assert.doesNotMatch(collapsedHtml, /data-tid="t-hidden"/, '折叠组其余同组会话必须保持隐藏');
  assert.match(collapsedHtml, /aria-expanded="false"/, '组头保持折叠态');

  // 场景二：展开后恢复完整列表，不再出现折叠活跃标识。
  state.uiPrefs.collapsed_folders = [];
  app.renderThreads();
  const openHtml = app.document.getElementById('threadList').innerHTML;
  assert.doesNotMatch(openHtml, /is-collapsed-active/);
  assert.match(openHtml, /data-tid="t-active"/);
  assert.match(openHtml, /data-tid="t-hidden"/);

  // 场景三：renderSidebarGroup 直接单测——折叠时通过 row 渲染器补 is-collapsed-active。
  state.activeThreadId = 'a-active';
  const items = [{ id: 'a-active', title: '活跃' }, { id: 'b-other', title: '其他' }];
  const children = rows => rows.map(t => '<div class="thread-row" data-tid="' + t.id + '">' + t.title + '</div>').join('');
  const row = (t, extra) => '<div class="thread-row ' + extra + '" data-tid="' + t.id + '">' + t.title + '</div>';
  const collapsed = app.renderSidebarGroup(
    { key: 'status:inbox', label: '需处理', items, pc: false, children, row },
    new Set(['status:inbox']));
  assert.match(collapsed, /is-collapsed-active/);
  assert.match(collapsed, /data-tid="a-active"/);
  assert.doesNotMatch(collapsed, /data-tid="b-other"/, '折叠组内非活跃会话不渲染');

  // 场景四：未折叠的组不补折叠标识，正常渲染全部行。
  const expanded = app.renderSidebarGroup({ key: 'status:inbox', label: '需处理', items, pc: false, children, row }, new Set());
  assert.doesNotMatch(expanded, /is-collapsed-active/);
  assert.match(expanded, /data-tid="b-other"/);

  // 场景五：PC 分组折叠时同样保留当前本机会话行。
  state.activePcSessionId = 'pc-active';
  const pcCollapsed = app.renderSidebarGroup(
    { key: 'pc:/w/pc', label: '本机', items: [{ id: 'pc-active', title: 'P' }, { id: 'pc-other', title: 'Q' }], pc: true,
      children: rows => rows.map(s => '<div class="thread-row" data-pcsid="' + s.id + '"></div>').join(''),
      row: (s, extra) => '<div class="thread-row ' + extra + '" data-pcsid="' + s.id + '"></div>' },
    new Set(['pc:/w/pc']));
  assert.match(pcCollapsed, /is-collapsed-active/);
  assert.match(pcCollapsed, /data-pcsid="pc-active"/);
  assert.doesNotMatch(pcCollapsed, /data-pcsid="pc-other"/);
}

// ---------------------------------------------------------------------------
// 四、重叠引擎图标栈 renderEngineIconStack
// ---------------------------------------------------------------------------
function testEngineIconStack() {
  const { renderEngineIconStack, iconForEngine } = shellApp();

  // 单引擎：完全维持原 iconForEngine 图标结构（严格相等）。
  assert.equal(renderEngineIconStack({ engine: 'claude', engine_history: ['claude'] }), iconForEngine('claude'));
  assert.equal(renderEngineIconStack({ engine_history: ['agy', 'agy'] }), iconForEngine('agy'));
  assert.equal(renderEngineIconStack({ preferred_engine: 'agy', engine_history: [] }), iconForEngine('agy'));
  assert.equal(renderEngineIconStack({}), iconForEngine(''));

  // 多引擎：去重保序渲染层叠栈，标题按切换顺序排列（引擎名以 shortTabTitle 展示）。
  const stack = renderEngineIconStack({ engine: 'kimi', engine_history: ['claude', 'glm', 'claude', 'kimi'] });
  assert.match(stack, /<span class="engine-icon-stack" title="已切换引擎：/);
  assert.equal((stack.match(/class="engine-stack-item"/g) || []).length, 3, '去重后 3 个引擎渲染 3 个层叠项');
  const titleText = /title="([^"]*)"/.exec(stack)[1];
  const positions = ['claude', 'glm', 'kimi'].map(id => titleText.toLowerCase().indexOf(id));
  assert.ok(positions.every(pos => pos !== -1), '标题需包含全部去重后的引擎名：' + titleText);
  assert.ok(positions[0] < positions[1] && positions[1] < positions[2], '标题需按切换顺序排列：' + titleText);

  // 超过 4 个有效引擎：仅保留最近 4 个。
  const trimmed = renderEngineIconStack({ engine_history: ['eng-a', 'eng-b', 'eng-c', 'eng-d', 'eng-e'] });
  assert.equal((trimmed.match(/class="engine-stack-item"/g) || []).length, 4, '最多层叠最近 4 个引擎');
  assert.match(trimmed, /已切换引擎：eng-b → eng-c → eng-d → eng-e/);
  assert.doesNotMatch(trimmed, /eng-a/, '最早的引擎被截断');

  // 单引擎（重复历史）不产生层叠结构。
  const single = renderEngineIconStack({ engine: 'claude', engine_history: ['claude', 'claude', 'claude'] });
  assert.equal(single, iconForEngine('claude'));
  assert.doesNotMatch(single, /engine-icon-stack/);
}

// ---------------------------------------------------------------------------
// 五、暂搁 isThreadSnoozed / snoozeThread 与收件箱过滤
// ---------------------------------------------------------------------------
async function testSnooze() {
  const app = shellApp();
  const { isThreadSnoozed, snoozeThread, state, calls, rowSub, inboxSideBadge, inferredInbox, inboxItems, snoozePillHtml } = app;
  const now = Date.now() / 1000;

  // 判定口径与后端一致：is_snoozed 优先，其次 snooze_until < 0（无限期）或仍在未来。
  assert.equal(isThreadSnoozed(null), false);
  assert.equal(isThreadSnoozed({}), false);
  assert.equal(isThreadSnoozed({ is_snoozed: true }), true);
  assert.equal(isThreadSnoozed({ snooze_until: now + 60 }), true);
  assert.equal(isThreadSnoozed({ snooze_until: now - 60 }), false);
  assert.equal(isThreadSnoozed({ snooze_until: -1 }), true, '-1 表示无限期暂搁');
  assert.equal(isThreadSnoozed({ snooze_until: 0 }), false);

  // snoozeThread：1h 模式请求契约与本地状态更新。
  state.threads = [baseThread('t-a', '/w/proj', now), baseThread('t-b', '/w/proj', now - 1)];
  state.activeThread = null;
  app.setReply({ ok: true, thread_id: 't-a', snooze_until: now + 3600, is_snoozed: true });
  await snoozeThread('t-a', '1h');
  assert.equal(calls.requests.at(-1).path, '/api/threads/t-a/snooze');
  assert.equal(JSON.parse(calls.requests.at(-1).opts.body).mode, '1h');
  assert.equal(state.threads[0].snooze_until, now + 3600);
  assert.equal(state.threads[0].is_snoozed, true);
  assert.match(calls.toasts.at(-1).text, /已暂搁 1 小时/);

  // tomorrow 模式文案。
  app.setReply({ ok: true, snooze_until: now + 86400, is_snoozed: true });
  await snoozeThread('t-b', 'tomorrow');
  assert.equal(JSON.parse(calls.requests.at(-1).opts.body).mode, 'tomorrow');
  assert.match(calls.toasts.at(-1).text, /已暂搁至明早 09:00/);

  // clear 取消暂搁：状态复位 + 温和 Toast。
  app.setReply({ ok: true, snooze_until: 0, is_snoozed: false });
  await snoozeThread('t-a', 'clear');
  assert.equal(state.threads[0].is_snoozed, false);
  assert.equal(state.threads[0].snooze_until, 0);
  assert.match(calls.toasts.at(-1).text, /已取消暂搁/);

  // 失败路径：不抛出，仅 Toast 提示。
  app.setReply({ message: 'boom', stack: 'boom' });
  await snoozeThread('t-a', '1h');
  assert.match(calls.toasts.at(-1).text, /暂搁操作失败/);

  // 收件箱/徽标过滤：已暂搁会话退出待办与「需处理」徽标。
  const snoozedThread = { id: 't-s', snooze_until: now + 600, last_status: 'error', unread_done: 2, updated_at: now, last_preview: '失败' };
  assert.equal(inboxSideBadge(snoozedThread), '', '已暂搁会话不得显示需处理徽标');
  assert.equal(inferredInbox(snoozedThread), null, '已暂搁会话不得进入收件箱待办');
  state.threads = [snoozedThread, { id: 't-n', last_status: 'error', unread_done: 2, updated_at: now }];
  const items = inboxItems();
  assert.ok(items.every(item => item.thread_id !== 't-s'), 'inboxItems 必须跳过已暂搁会话');
  assert.ok(items.some(item => item.thread_id === 't-n'));

  // 会话行副信息徽标：暂搁态展示柔和徽标并支持一键取消（data-unsnooze-tid）。
  const sub = rowSub({ id: 't-s', snooze_until: now + 600, last_status: 'done', last_done_at: now - 30, unread_done: 0, updated_at: now });
  assert.match(sub, /class="snooze-pill"/);
  assert.match(sub, /data-unsnooze-tid="t-s"/);
  assert.match(sub, /已暂搁/);
  assert.equal(rowSub({ id: 't-x', last_status: 'done', last_done_at: now - 30, unread_done: 0, updated_at: now }).includes('snooze-pill'), false, '未暂搁会话不显示徽标');
  assert.match(snoozePillHtml({ id: 't-s', snooze_until: -1 }), /已暂搁<\/span>$/, '无限期暂搁只显示「已暂搁」');
}

// ---------------------------------------------------------------------------
// 六、连续批复跳转 getNextPendingTriageThread / jumpToNextPendingTriage
// ---------------------------------------------------------------------------
async function testSendAndNext() {
  const app = shellApp();
  const { getNextPendingTriageThread, jumpToNextPendingTriage, state, calls } = app;
  const now = Date.now() / 1000;
  state.threads = [
    { id: 'snoozed-await', awaiting_input: true, snooze_until: now + 600, updated_at: 5 },
    { id: 'await-1', awaiting_input: true, updated_at: 4 },
    { id: 'manual-confirm', inbox_manual: true, updated_at: 3 },
    { id: 'needs-confirm', last_status: 'done', unread_done: 0, updated_at: now, last_preview: '请确认后继续执行？' },
  ];

  // 优先待回答，且跳过已暂搁会话。
  assert.equal(getNextPendingTriageThread(null).id, 'await-1', '跳过已暂搁项，优先返回待回答会话');
  // 模拟 await-1 已批复完成，下一条候选应为手动待确认。
  state.threads[1].awaiting_input = false;
  state.threads[1].pending_question = null;
  assert.equal(getNextPendingTriageThread('await-1').id, 'manual-confirm', '排除当前项后返回手动待确认');
  // 模拟 manual-confirm 已处理，下一条候选应为推断的 needs_confirm 会话。
  state.threads[2].inbox_manual = false;
  assert.equal(getNextPendingTriageThread('manual-confirm').id, 'needs-confirm', '再次返回推断的 needs_confirm 会话');
  assert.equal(getNextPendingTriageThread('needs-confirm'), null, '全部排除后返回 null');

  // 仅剩已暂搁项：返回 null。
  state.threads = [{ id: 'snoozed-await', awaiting_input: true, snooze_until: now + 600 }];
  assert.equal(getNextPendingTriageThread(null), null, '已暂搁会话不参与连续批复候选');

  // jumpToNextPendingTriage：跳转调用 selectThread 并返回目标会话。
  state.threads = [
    { id: 'snoozed-await', awaiting_input: true, snooze_until: now + 600, updated_at: 5 },
    { id: 'await-1', awaiting_input: true, updated_at: 4 },
    { id: 'manual-confirm', inbox_manual: true, updated_at: 3 },
  ];
  const next = await jumpToNextPendingTriage(null);
  assert.equal(next.id, 'await-1');
  assert.deepEqual(calls.selected, ['await-1'], '必须调用 selectThread 跳转到下一条待办');

  // 无待办：返回 null 并弹温和 Toast。
  state.threads = [];
  const none = await jumpToNextPendingTriage(null);
  assert.equal(none, null);
  assert.match(calls.toasts.at(-1).text, /待处理会话已全部清零/);

  // —— Send & Next opts 接线：delayMs / sentNotice / toastMs / guard ——
  // ① 有下一条且 delayMs:150 + sentNotice:true：先立即弹「已发送，切至下一条…」轻提示，约 150ms 后才 selectThread。
  state.threads = [{ id: 'n1', awaiting_input: true }, { id: 'n2', awaiting_input: true }];
  calls.selected.length = 0; calls.toasts.length = 0;
  const t0 = Date.now();
  const pendingJump = jumpToNextPendingTriage('n1', { delayMs: 150, sentNotice: true, toastMs: 1000, guard: () => true });
  assert.equal(calls.selected.length, 0, '等待期间不得提前 selectThread');
  assert.match(calls.toasts.at(-1).text, /已发送，切至下一条…/, '轻提示必须在延迟等待前立即弹出');
  const jumped = await pendingJump;
  const elapsed = Date.now() - t0;
  assert.equal(jumped && jumped.id, 'n2', '延迟结束后应跳到下一条候选');
  assert.deepEqual(calls.selected, ['n2'], '延迟结束后才调用 selectThread');
  assert.ok(elapsed >= 130, 'selectThread 必须发生在约 150ms 延迟之后，实测 ' + elapsed + 'ms');

  // ② 150ms 期间 guard 返回 false：取消跳转，不调用 selectThread。
  state.threads = [{ id: 'g1', awaiting_input: true }, { id: 'g2', awaiting_input: true }];
  calls.selected.length = 0; calls.toasts.length = 0;
  const cancelled = await jumpToNextPendingTriage('g1', { delayMs: 150, sentNotice: true, toastMs: 1000, guard: () => false });
  assert.equal(cancelled, null, 'guard 不通过时返回 null');
  assert.deepEqual(calls.selected, [], 'guard 不通过时不得调用 selectThread');
  assert.match(calls.toasts.at(-1).text, /已发送，切至下一条…/, '轻提示在 guard 校验前已弹出，属预期');

  // ③ 无下一条且 sentNotice:true：立即提示「已发送，待处理会话已全部清零」，不空等 150ms。
  state.threads = [{ id: 'last', awaiting_input: true }];
  calls.selected.length = 0; calls.toasts.length = 0;
  const t1 = Date.now();
  const cleared = await jumpToNextPendingTriage('last', { delayMs: 150, sentNotice: true, toastMs: 1000 });
  assert.equal(cleared, null, '无候选时返回 null');
  assert.match(calls.toasts.at(-1).text, /已发送，待处理会话已全部清零/, '无候选必须立即给出已清零提示');
  assert.ok(Date.now() - t1 < 100, '无候选不得空等 delayMs，实测 ' + (Date.now() - t1) + 'ms');
  assert.deepEqual(calls.selected, [], '无候选不得调用 selectThread');
}

// ---------------------------------------------------------------------------
// 七、全局导出 window.TailAISidebarTriage
// ---------------------------------------------------------------------------
function testGlobalExport() {
  const app = shellApp();
  const exported = app.window.TailAISidebarTriage;
  assert.ok(exported && typeof exported === 'object', '必须挂载 window.TailAISidebarTriage');
  assert.deepEqual(
    Object.keys(exported).sort(),
    ['getNextPendingTriageThread', 'isThreadSnoozed', 'jumpToNextPendingTriage', 'renderEngineIconStack', 'snoozeThread']);
  assert.equal(exported.isThreadSnoozed({ snooze_until: -1 }), true);
  assert.equal(typeof exported.snoozeThread, 'function');
  assert.equal(exported.getNextPendingTriageThread(null), null);
  assert.match(exported.renderEngineIconStack({ engine_history: ['agy', 'agy'] }), /svg|agy|<i|span/);
}

// ---------------------------------------------------------------------------
// 八、89_interactive_questions.js：子代理冒泡提问来源角标（独立轻量 DOM 沙箱）
// ---------------------------------------------------------------------------
class FakeClassList {
  constructor(owner) { this.owner = owner; this.names = new Set(); }
  add(...names) { names.filter(Boolean).forEach((name) => this.names.add(name)); this.sync(); }
  remove(...names) { names.forEach((name) => this.names.delete(name)); this.sync(); }
  contains(name) { return this.names.has(name); }
  toggle(name, force) {
    const on = force === undefined ? !this.names.has(name) : Boolean(force);
    if (on) this.names.add(name); else this.names.delete(name);
    this.sync();
    return on;
  }
  sync() { this.owner._className = Array.from(this.names).join(' '); }
}

class FakeEvent {
  constructor(type, options = {}) {
    this.type = type;
    this.bubbles = Boolean(options.bubbles);
    this.cancelable = Boolean(options.cancelable);
    this.defaultPrevented = false;
    this.cancelBubble = false;
    this.key = options.key || '';
    this.keyCode = options.keyCode || 0;
    this.isComposing = Boolean(options.isComposing);
    this.shiftKey = Boolean(options.shiftKey);
    this.ctrlKey = Boolean(options.ctrlKey);
    this.metaKey = Boolean(options.metaKey);
    this.altKey = Boolean(options.altKey);
    this.repeat = Boolean(options.repeat);
  }
  preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  stopPropagation() { this.cancelBubble = true; }
  stopImmediatePropagation() { this.cancelBubble = true; }
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName || 'div').toUpperCase();
    this.nodeType = 1;
    this.ownerDocument = ownerDocument || null;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.dataset = {};
    this.listeners = new Map();
    this.style = {};
    this._className = '';
    this._text = '';
    this.id = '';
    this.value = '';
    this.type = '';
    this.placeholder = '';
    this.hidden = false;
    this.disabled = false;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.classList = new FakeClassList(this);
  }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.children.indexOf(this);
    return index >= 0 ? (this.parentNode.children[index + 1] || null) : null;
  }
  get isConnected() {
    let node = this;
    while (node) {
      if (node._isDocument) return true;
      node = node.parentNode;
    }
    return false;
  }
  append(...nodes) { nodes.forEach((node) => this.appendChild(node)); }
  insertBefore(node, reference) {
    if (!node) return node;
    if (node.parentNode) node.parentNode.removeChild(node);
    if (!reference) return this.appendChild(node);
    const index = this.children.indexOf(reference);
    if (index < 0) return this.appendChild(node);
    node.parentNode = this;
    this.children.splice(index, 0, node);
    return node;
  }
  replaceChildren(...nodes) {
    this.children.forEach((child) => { child.parentNode = null; });
    this.children = [];
    nodes.forEach((node) => this.appendChild(node));
  }
  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  get className() { return this._className; }
  set className(value) {
    this._className = String(value || '');
    this.classList.names = new Set(this._className.split(/\s+/).filter(Boolean));
  }
  get textContent() { return this._text + this.children.map((child) => child.textContent).join(''); }
  set textContent(value) {
    this.children.forEach((child) => { child.parentNode = null; });
    this.children = [];
    this._text = String(value == null ? '' : value);
  }
  appendChild(node) {
    if (!node) return node;
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.children.push(node);
    return node;
  }
  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) { this.children.splice(index, 1); node.parentNode = null; }
    return node;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = value;
  }
  getAttribute(name) {
    if (Object.prototype.hasOwnProperty.call(this.attributes, name)) return this.attributes[name];
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    return null;
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    event.currentTarget = this;
    const listeners = this.listeners.get(event.type) || [];
    listeners.slice().forEach((listener) => listener.call(this, event));
    if (event.bubbles && !event.cancelBubble && this.parentNode) return this.parentNode.dispatchEvent(event);
    return !event.defaultPrevented;
  }
  click() {
    if (this.disabled) return false;
    return this.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
  }
  matchesSimple(selector) {
    const rest = String(selector || '').trim();
    if (!rest) return false;
    const tag = rest.match(/^[a-zA-Z][\w-]*/);
    if (tag && this.tagName !== tag[0].toUpperCase()) return false;
    const id = rest.match(/#([\w-]+)/);
    if (id && this.id !== id[1]) return false;
    const classes = Array.from(rest.matchAll(/\.([\w-]+)/g)).map((match) => match[1]);
    return classes.every((name) => this.classList.contains(name));
  }
  matches(selector) { return String(selector).split(',').some((part) => this.matchesSimple(part.trim())); }
  closest(selector) {
    let node = this;
    while (node) {
      if (node.nodeType === 1 && node.matches(selector)) return node;
      node = node.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      node.children.forEach((child) => {
        if (child.nodeType !== 1) return;
        if (child.matches(selector)) found.push(child);
        walk(child);
      });
    };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

class FakeDocument {
  constructor() {
    this._isDocument = true;
    this.documentElement = new FakeElement('html', this);
    this.head = new FakeElement('head', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
    this.hidden = false;
    this.visibilityState = 'visible';
  }
  createElement(tag) { return new FakeElement(tag, this); }
  getElementById(id) { return this.documentElement.querySelector('#' + id); }
  querySelector(selector) { return this.documentElement.querySelector(selector); }
  querySelectorAll(selector) { return this.documentElement.querySelectorAll(selector); }
  addEventListener() {}
}

function bootQuestions() {
  const document = new FakeDocument();
  const composerInner = document.createElement('div');
  composerInner.className = 'composer-inner';
  const island = document.createElement('div');
  island.className = 'composer-island';
  composerInner.appendChild(island);
  document.body.appendChild(composerInner);
  const window = { document, console, setTimeout, clearTimeout, addEventListener() {} };
  const toasts = [];
  const sandbox = { window, document, console, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(IQ_SOURCE, sandbox, { filename: '89_interactive_questions.js' });
  const api = window.TailAIInteractiveQuestions;
  assert.ok(api && api.__interactiveQuestionsReady, '交互式提问模块必须自动挂载');
  api.configure({
    onSubmit() { return Promise.resolve(); },
    onSkip() { return Promise.resolve(); },
    onToast(text, kind) { toasts.push({ text, kind }); },
    getActiveThreadId() { return 'thread-sub'; },
  });
  return { api, document, window, toasts };
}

function questionPayload() {
  return {
    id: 'q-sub',
    title: '子代理需要补充信息',
    type: 'single',
    required: true,
    options: [{ value: 'yes', label: '确认' }, { value: 'no', label: '取消' }],
  };
}

function testSubagentOriginBadge() {
  const app = bootQuestions();
  const { api, document, window, toasts } = app;
  const opened = [];
  window.openSubagent = runId => opened.push(runId);
  const dock = () => document.getElementById('questionDock');

  // 1) source='subagent'：渲染来源条与跳转按钮，点击直接打开子代理详情。
  api.sync({ id: 'thread-sub', pending_question: {
    id: 'pq-sub', source: 'subagent', source_run_id: 'run-9', source_label: '探索代理',
    title: '[子代理] 探索代理', questions: [questionPayload()],
  } });
  assert.equal(dock().hidden, false);
  const origin = dock().querySelector('.iq-subagent-origin');
  assert.ok(origin, '子代理提问必须渲染来源条');
  assert.equal(origin.hidden, false);
  assert.match(origin.textContent, /来自子代理：探索代理/);
  const jump = dock().querySelector('.iq-subagent-jump');
  assert.ok(jump, '来源条必须包含「查看子代理」按钮');
  assert.equal(jump.getAttribute('data-jump-subagent'), 'run-9');
  assert.equal(jump.textContent, '查看子代理');
  assert.equal(jump.click(), true);
  assert.deepEqual(opened, ['run-9'], '点击查看子代理必须以 run_id 打开子代理详情');

  // 2) 切回普通提问：来源条隐藏、run_id 清空。
  api.sync({ id: 'thread-sub', pending_question: {
    id: 'pq-plain', title: '普通提问', questions: [{ id: 'q-plain', title: '普通问题', type: 'single', options: [{ value: 'a', label: '甲' }] }],
  } });
  assert.equal(dock().querySelector('.iq-subagent-origin').hidden, true, '非子代理提问不得显示来源条');

  // 3) 仅携带 source_run_id 也识别为子代理冒泡提问。
  api.sync({ id: 'thread-sub', pending_question: {
    id: 'pq-run', source_run_id: 'run-77', title: '运行内冒泡',
    questions: [{ id: 'q-run', title: '需要补充', type: 'text', options: [] }],
  } });
  assert.equal(dock().querySelector('.iq-subagent-origin').hidden, false);
  assert.equal(dock().querySelector('.iq-subagent-jump').getAttribute('data-jump-subagent'), 'run-77');

  // 4) 无 openSubagent 环境：点击给出温和提示而不抛错。
  window.openSubagent = undefined;
  api.sync({ id: 'thread-sub', pending_question: {
    id: 'pq-sub2', source: 'subagent', source_run_id: 'run-10', source_label: '',
    title: '[子代理] 补充信息请求', questions: [questionPayload()],
  } });
  assert.equal(dock().querySelector('.iq-subagent-origin-label').textContent, '来自子代理', 'source_label 为空时显示通用文案');
  dock().querySelector('.iq-subagent-jump').click();
  assert.match(toasts.at(-1).text, /暂不支持查看子代理/);

  // 5) 新增轻量样式随模块注入且不含 backdrop-filter。
  const style = document.querySelectorAll('style').find ?
    [...document.documentElement.querySelectorAll('style')].find(node => node.id === 'iq-dock-style') :
    document.getElementById('iq-dock-style');
  assert.ok(style, '模块必须自注入样式');
  for (const cls of ['.iq-subagent-origin', '.iq-subagent-jump', '.engine-icon-stack', '.engine-stack-item', '.snooze-pill', '.thread-row.is-collapsed-active']) {
    assert.ok(style.textContent.includes(cls), '注入样式缺少 ' + cls);
  }
  assert.doesNotMatch(style.textContent, /backdrop-filter/i, '注入样式不得使用 backdrop-filter');
}

// ---------------------------------------------------------------------------
// 运行入口
// ---------------------------------------------------------------------------
(async () => {
  testStaticChecks();
  testCollapsedFolderKeepsActiveRow();
  testEngineIconStack();
  await testSnooze();
  await testSendAndNext();
  testGlobalExport();
  testSubagentOriginBadge();
  console.log('tests/test_sidebar_triage_and_saq.cjs: 全部通过（静态校验 / 折叠保留当前会话 / 引擎图标栈 / 暂搁与收件箱过滤 / 连续批复跳转 / 全局导出 / 子代理来源角标）');
})().catch((error) => {
  console.error(error && error.stack || error);
  process.exit(1);
});
