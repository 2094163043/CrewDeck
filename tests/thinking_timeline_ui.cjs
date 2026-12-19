'use strict';
// 思考时序交错与四档显示模式独立契约测试；直接加载源码，不依赖静态构建产物。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const modules = ['00_state_markdown', '10_shell_threads', '20_messages_modes', '21_thinking_view', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap', '90_events_init'];
const source = "(() => {\n'use strict';\n" + modules
  .map(name => fs.readFileSync(path.join(root, 'static/src', name + '.js'), 'utf8')).join('') +
  `\nreturn {state, ICONS, saveUiPrefs, applyRemoteUiPrefs, extractThinkingHeadline, fmtZhDuration, fmtDuration, fmtThinkDuration,
    getThinkingDisplayMode, renderCard, thinkingSummary, liveThinkingPhase, thinkingTraceSignature,
    shouldAutoTranslateOpen, shouldReadDeferredTrace, maybeAutoTranslateThink, readTrace,
    streamCardMeta, updateCard, cards, settingsContent, renderCoworkSettingsCards,
    mergeLiveMessages, toggleTraceItemDom, worklogRenderMd,
    summarizeShellCommand, renderToolStep, updateStreamingThinkingSlot, buildTurnSegments,
    ensureStageMetrics, connectThreadWs, worklogSpanMs};})();`;
const prefsKey = 'tailai_ui_prefs_v1';
const tick = () => new Promise(resolve => setImmediate(resolve));

function storage(initial) {
  const map = new Map(initial ? [[prefsKey, JSON.stringify(initial)]] : []);
  return { map, getItem: key => map.has(key) ? map.get(key) : null, setItem: (key, value) => map.set(key, String(value)) };
}
function element() {
  return {
    nodeName: 'ARTICLE', nodeType: 1, nodeValue: null, childNodes: [], childElementCount: 0, attributes: [],
    hidden: false, value: '', textContent: '', innerHTML: '', dataset: {},
    style: { setProperty() {} }, classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    content: { firstElementChild: null, childNodes: [] },
    addEventListener() {}, setAttribute() {}, getAttribute: () => null, removeAttribute() {},
    hasAttribute: () => false, matches: () => false, isEqualNode: () => false, replaceWith() {},
    querySelector() { return null; },
    querySelectorAll() { return []; }, remove() {}, append() {}, getBoundingClientRect() { return { top: 0, bottom: 0 }; },
  };
}
function boot(initialPrefs, remote = {}) {
  const calls = [];
  const ctx = {
    window: { addEventListener() {} }, navigator: {}, Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, localStorage: storage(initialPrefs), innerWidth: 1280, innerHeight: 800,
    location: { protocol: 'https:', host: 'example.test' },
    document: { hidden: false, addEventListener() {}, documentElement: { dataset: {}, style: { setProperty() {} }, getAttribute() { return null; } }, getElementById: () => element(), querySelector: () => null, querySelectorAll: () => [], createElement: () => element() },
    console, setTimeout, clearTimeout, requestAnimationFrame: () => 0, queueMicrotask: fn => Promise.resolve().then(fn), performance: { now: () => 0 },
    __remote: remote,
    __apiFetch: async (url, options = {}) => {
      calls.push({ url, body: options.body ? JSON.parse(options.body) : null });
      if (url.endsWith('/trace')) return remote;
      if (url.endsWith('/translate-thinking')) return { ok: true, translated: '中文思考译文' };
      return { ok: true, ui_prefs: {} };
    },
  };
  // 避免 Markdown 引擎与 DOM 依赖，契约只验证正文被渲染且顺序保持。
  // IIFE 的返回值需显式挂载到沙箱；不能依赖 vm 自动写入 globalThis。
  const runtime = vm.runInNewContext(source.replace('  init();', '').replace("'use strict';", "'use strict';apiFetch=__apiFetch;showToast=(message)=>{throw Error(message)};renderMarkdown=(text)=>`<p>${escapeHtml(text)}</p>`;enhanceRichContent=()=>{};").replaceAll('renderStream();', 'if (typeof __renderStream === "function") __renderStream();'), ctx);
  Object.assign(ctx, runtime);
  ctx.calls = calls;
  return ctx;
}
function message(overrides = {}) {
  return { id: 7, role: 'assistant', engine: 'codex', model: 'test', status: 'streaming', content: '', thinking: '**检查接口**\nNeed inspect the API.', tool_events: [], ...overrides };
}
function traceMessage(overrides = {}) {
  return message({
    stage_metrics: {
      current_phase: 'tools', thinking_ms: 2500, thinking_headline: '检查接口',
      phases: { thinking: { duration_ms: 2500 } },
      trace_stream: [
        { kind: 'thinking', text: '**检查接口**\nFirst thought.', ts_ms: 10 },
        { kind: 'commentary', text: '正在读取项目配置', ts_ms: 500 },
        { kind: 'tool', tool_id: 't1', ts_ms: 700 },
        { kind: 'thinking', text: '**验证边界**\nSecond thought.', ts_ms: 900 },
        { kind: 'tool', tool_id: 't2', ts_ms: 1200 },
      ],
    },
    tool_events: [
      { id: 't1', title: 'Shell', status: 'done', detail: 'pwd', output: '/workspace' },
      { id: 't2', title: 'read_file', status: 'running', detail: '{"file_path":"/workspace/a.js"}', output: '' },
    ],
    ...overrides,
  });
}
function thinkDetails(html) {
  return html.match(/<details class="trace-item is-thinking[^>]*>/)?.[0] || '';
}
function subagentRun(id, overrides = {}) {
  return { id, harness: 'codex', harness_name: 'Codex', task: '核对实现', status: 'done', ts_ms: 400, end_ts_ms: 2000, ...overrides };
}
function worklogKeys(html) {
  return [...html.matchAll(/data-trace-key="[^"]+:(think(?:_\d+)?)"/g)].map(match => match[1]);
}

async function main() {
  // 1. 偏好初始化、旧开关迁移、本地保存和远端同步始终成对。
  const prefs = boot({ hide_thinking: true });
  assert.equal(prefs.state.uiPrefs.thinking_display, 'hidden');
  assert.equal(prefs.state.uiPrefs.hide_thinking, true);
  prefs.saveUiPrefs({ thinking_display: 'compact' }, false);
  assert.equal(prefs.state.uiPrefs.hide_thinking, false);
  assert.equal(JSON.parse(prefs.localStorage.getItem(prefsKey)).thinking_display, 'compact');
  prefs.saveUiPrefs({ hide_thinking: true }, false);
  assert.equal(prefs.state.uiPrefs.thinking_display, 'hidden');
  prefs.applyRemoteUiPrefs({ thinking_display: 'expanded' });
  assert.equal(prefs.state.uiPrefs.thinking_display, 'expanded');
  assert.equal(prefs.state.uiPrefs.hide_thinking, false);
  prefs.applyRemoteUiPrefs({ hide_thinking: true });
  assert.equal(prefs.state.uiPrefs.thinking_display, 'hidden');
  prefs.applyRemoteUiPrefs({ thinking_display: 'invalid', hide_thinking: false });
  assert.equal(prefs.state.uiPrefs.thinking_display, 'auto');
  assert.equal(boot().state.uiPrefs.thinking_display, 'auto');
  assert.match(prefs.ICONS.puzzle, /<svg/);

  // 2. 标题与耗时格式覆盖优先级和边界。
  const tools = boot();
  assert.equal(tools.extractThinkingHeadline('**旧标题**\n# 新标题\n**最终标题**'), '最终标题');
  assert.equal(tools.extractThinkingHeadline('# 项目标题\n正文'), '项目标题');
  assert.equal(tools.extractThinkingHeadline('第一行\n最后短句'), '最后短句');
  assert.equal(tools.extractThinkingHeadline('x'.repeat(61)), '');
  assert.equal(tools.fmtThinkDuration(999), '999 ms');
  assert.equal(tools.fmtThinkDuration(2500), '2.5 秒');
  assert.equal(tools.fmtThinkDuration(125000), '2 分 5 秒');
  // 分钟与小时边界必须同时覆盖思考摘要和通用中文耗时格式。
  for (const [ms, expected] of [
    [59960, '1 分'], [60000, '1 分'], [296400, '4 分 56 秒'],
    [3600000, '1 小时'], [3605000, '1 小时 0 分 5 秒'],
    [3720000, '1 小时 2 分'], [3725000, '1 小时 2 分 5 秒'],
  ]) {
    assert.equal(tools.fmtThinkDuration(ms), expected);
    assert.equal(tools.fmtZhDuration(ms), expected);
  }
  assert.equal(tools.fmtZhDuration(999, {subSecondMs: true}), '999 ms');
  assert.equal(tools.fmtZhDuration(600, {subSecondMs: true}), '600 ms');
  assert.equal(tools.fmtZhDuration(2500, {integerUnderMin: true}), '3 秒');
  assert.equal(tools.fmtDuration(3600000), '1h');
  assert.equal(tools.fmtDuration(3720000), '1h 2m');
  assert.equal(tools.fmtDuration(3725000), '1h 2m 5s');

  // 3. 四档模式：流式自动展开且带正文不提前收起、完成后收起；展开模式始终展开；紧凑与隐藏保留阶段汇报。
  const live = message();
  const expectedOpen = { auto: true, expanded: true, compact: false, hidden: false };
  for (const mode of Object.keys(expectedOpen)) {
    tools.state.uiPrefs.thinking_display = mode;
    assert.equal(tools.getThinkingDisplayMode(), mode);
    const html = tools.renderCard(live, 0);
    assert.equal(thinkDetails(html).includes(' open>'), expectedOpen[mode], mode + ' 流式展开状态');
    if (mode === 'compact' || mode === 'hidden') assert.match(html, /worklog-compact-feed/);
    const done = tools.renderCard({ ...live, status: 'done' }, 0);
    assert.equal(thinkDetails(done).includes(' open>'), mode === 'expanded', mode + ' 完成展开状态');
  }
  tools.state.uiPrefs.thinking_display = 'auto';
  assert.equal(thinkDetails(tools.renderCard({ ...live, content: '最终正文' }, 0)).includes(' open>'), true, '流式带正文时不得提前收起');
  assert.equal(thinkDetails(tools.renderCard(traceMessage(), 0)).includes(' open>'), true, '工具交错期间自动模式保持展开');
  tools.state.uiPrefs.thinking_display = 'hidden';
  assert.match(tools.renderCard(traceMessage({ status: 'done' }), 0), /worklog-compact-feed[\s\S]*is-tool-seg/, '隐藏模式仍展示工具步骤');

  // 4. 时序严格保持 thinking -> commentary -> tool -> thinking，未引用工具追加且不重复 timeline。
  tools.state.uiPrefs.thinking_display = 'expanded';
  const traced = traceMessage({ status: 'done' });
  tools.state.traceOpenOverrides.set('null_7:report', true);
  const html = tools.renderCard(traced, 0);
  assert.match(html, /is-thinking is-worklog codex-worklog/);
  assert.match(html, /data-trace-key="[^"]+:think"/);
  assert.match(html, /think-toolbar[\s\S]*data-translate-think/);
  assert.match(html, /worklog-body/);
  const order = [...html.matchAll(/data-worklog-kind="(thinking|commentary|tool)"/g)].map(match => match[1]);
  assert.deepEqual(order, ['thinking', 'commentary', 'tool', 'thinking', 'tool']);
  assert.ok(html.indexOf('正在读取项目配置') > html.indexOf('First thought.'));
  assert.ok(html.indexOf('Second thought.') > html.indexOf('正在读取项目配置'));
  assert.doesNotMatch(html, /class="trace-item timeline"/, '内联工具后不得重复 timeline');
  // 无插话时优先使用阶段总时长，避免漏算最后一步工具的运行时间。
  assert.match(html, /<span class="worklog-sum-label trace-turn-summary">已处理 2\.5 秒 · 2 个工具<\/span>/);
  assert.doesNotMatch(html, /2\.5 秒 · 工具 2 步 · 1 条进展 · 检查接口/);
  assert.match(html, /turn-report[\s\S]*is-stages[\s\S]*is-exec-timeline/, '底部报告保留阶段与执行信息');
  const extra = traceMessage({ tool_events: [...traced.tool_events, { id: 't3', title: 'grep', status: 'done', detail: '{"pattern":"x"}', output: '' }] });
  assert.equal((tools.renderCard(extra, 0).match(/data-worklog-kind="tool"/g) || []).length, 3, '未引用工具不得遗漏');

  // 5. 工具运行中绝不误报“正在思考”，连接、思考、正文阶段可区分。
  const running = tools.renderCard(traceMessage(), 0);
  assert.match(running, /thinking-dot is-tool/);
  assert.match(running, /正在执行工具（2 步）<\/span><\/span><span class="worklog-sum-timer"[^>]*>2 秒<\/span>/);
  assert.doesNotMatch(running, /正在执行工具（2 步） · 已思考/);
  assert.doesNotMatch(running, /正在思考…/);
  assert.equal(tools.liveThinkingPhase(traceMessage(), traced.stage_metrics, ''), 'tools');
  assert.equal(tools.liveThinkingPhase(message(), { current_phase: 'connecting' }, ''), 'connecting');
  assert.equal(tools.liveThinkingPhase(message(), { current_phase: 'thinking' }, ''), 'thinking');
  assert.equal(tools.liveThinkingPhase(message({ content: '答案' }), { current_phase: 'thinking' }, '答案'), 'answer');

  // 6. 无 trace_stream 的老消息降级为单块 Markdown 思考，并优先展示耗时与标题。
  const legacy = tools.renderCard(message({ status: 'done', stage_metrics: { thinking_ms: 800, phases: { thinking: { duration_ms: 800 } } } }), 0);
  assert.match(legacy, /codex-worklog/);
  assert.equal((legacy.match(/worklog-step is-thinking-seg/g) || []).length, 0);
  assert.match(legacy, /worklog-body[\s\S]*trace-content md-prose/);
  assert.match(legacy, /<span class="worklog-sum-label trace-turn-summary">已处理 800 ms<\/span>/);
  assert.doesNotMatch(legacy, /已思考 800 ms · 检查接口/);
  const legacyLong = tools.renderCard(message({ status: 'done', stage_metrics: { thinking_ms: 2500, phases: { thinking: { duration_ms: 2500 } } } }), 0);
  assert.match(legacyLong, /<span class="worklog-sum-label trace-turn-summary">已处理 2\.5 秒<\/span>/);
  // 老消息即使带工具，也只渲染一份：思考块保留原文，工具仅出现在 timeline。
  const legacyToolEvents = [
    { id: 'lt1', title: 'Shell', status: 'done', detail: 'pwd', output: '/workspace' },
    { id: 'lt2', title: 'read_file', status: 'done', detail: '{"file_path":"/workspace/a.js"}', output: '' },
  ];
  tools.state.traceOpenOverrides.set('null_7:think', true);
  tools.state.traceOpenOverrides.set('null_7:tools', true);
  // 已完成卡片将 timeline 收入底部报告，须展开报告后才能验证内部工具只渲染一次。
  tools.state.traceOpenOverrides.set('null_7:report', true);
  const legacyWithTools = tools.renderCard(message({ status: 'done', tool_events: legacyToolEvents }), 0);
  assert.match(legacyWithTools, /worklog-body[\s\S]*trace-content md-prose/);
  assert.equal((legacyWithTools.match(/data-worklog-kind="tool"/g) || []).length, 0, '老消息思考块不得内联工具');
  assert.equal((legacyWithTools.match(/class="trace-item tool-step\b[^"]*"/g) || []).length, 2, '老消息工具仅在 timeline 渲染一次');
  // 已完成的纯工具老消息没有思考内容，不应生成空的思考块。
  const legacyToolOnly = tools.renderCard(message({ status: 'done', thinking: '', content: '已完成', tool_events: legacyToolEvents }), 0);
  assert.doesNotMatch(legacyToolOnly, /is-thinking is-worklog/);
  assert.equal((legacyToolOnly.match(/class="trace-item tool-step\b[^"]*"/g) || []).length, 2, '纯工具老消息仍由 timeline 正常渲染工具');

  // 7. 自动翻译仅作用于展开的完成消息，缓存与中文占比阈值阻止重复请求。
  const translating = boot({ auto_translate_thinking: true });
  translating.state.uiPrefs.thinking_display = 'expanded';
  const english = message({ status: 'done', thinking: '**Inspect API**\nNeed inspect every boundary carefully.' });
  translating.renderCard(english, 0);
  translating.renderCard(english, 0);
  await tick();
  assert.equal(translating.calls.filter(call => call.url.endsWith('/translate-thinking')).length, 1, '并发与重绘不得重复翻译');
  translating.state.uiPrefs.thinking_display = 'auto';
  translating.renderCard({ ...english, id: 8 }, 0);
  await tick();
  assert.equal(translating.calls.filter(call => call.url.endsWith('/translate-thinking')).length, 1, '收起状态不得自动翻译');
  translating.maybeAutoTranslateThink(message({ id: 9, status: 'done', thinking: '这是一段完整的中文思考内容，不需要再次翻译。' }));
  await tick();
  assert.equal(translating.calls.filter(call => call.url.endsWith('/translate-thinking')).length, 1, '中文占比超过阈值不得请求');
  assert.equal(translating.shouldAutoTranslateOpen(english, 'scope_7'), false);

  // 8. readTrace 拉回明细后，展开状态下自动补译；默认展开仅预取末尾三条历史消息。
  const history = boot({ auto_translate_thinking: true }, {
    thinking: '**Remote trace**\nNeed translate this remote reasoning.', tool_events: [],
    stage_metrics: { thinking_ms: 1500, trace_stream: [{ kind: 'thinking', text: 'Remote reasoning' }] },
  });
  history.state.activeThreadId = 'thread';
  history.state.uiPrefs.thinking_display = 'expanded';
  const deferred = message({ id: 11, status: 'done', trace_deferred: true, thinking_chars: 10, tool_count: 3 });
  history.state.messages = [0, 1, 2, 3, 4].map(id => message({ id, status: 'done', trace_deferred: true }));
  assert.deepEqual(history.state.messages.map((msg, index) => history.shouldReadDeferredTrace(msg, index)), [false, false, true, true, true]);
  history.state.messages[2]._traceReadRequested = true;
  assert.equal(history.shouldReadDeferredTrace(history.state.messages[2], 2), false, '同一消息只自动读取一次');
  history.state.messages = [deferred];
  // 明细拉取前，历史摘要只保留落库计数，不虚构思考耗时。
  deferred.stage_metrics = { commentary_count: 2 };
  history.state.uiPrefs.thinking_display = 'auto';
  const deferredSummary = history.renderCard(deferred, 0);
  assert.match(deferredSummary, /<span class="worklog-sum-label trace-turn-summary">3 个工具<\/span>/);
  assert.doesNotMatch(deferredSummary, /已思考 10 字 · 工具 3 步 · 2 条进展|已思考 0 字/);
  // 真实后端 slim 消息没有思考原文，但落库计数必须仍生成可展开的工作日志，而不是漏掉整段。
  const slimDone=message({id:15,status:'done',thinking:'',content:'完成',trace_deferred:true,has_thinking:true,thinking_chars:120});
  const slimHtml=history.renderCard(slimDone,0);
  assert.match(slimHtml, /is-thinking is-worklog codex-worklog/);
  assert.match(slimHtml, /思考过程 · 120 字/);
  // 纯工具无思考的 slim 消息继续走 timeline，不生成空工作日志。
  assert.doesNotMatch(history.renderCard(message({id:16,status:'done',thinking:'',content:'完成',trace_deferred:true,tool_count:1,tool_events:[{id:'slim-tool',title:'Shell',status:'done'}]}),0), /is-thinking is-worklog/);
  assert.equal(history.calls.filter(call => call.url.endsWith('/trace')).length, 0, '摘要展示不得触发明细拉取');
  history.state.uiPrefs.thinking_display = 'expanded';
  await history.readTrace(deferred);
  await tick();
  assert.equal(deferred.trace_deferred, false);
  assert.equal(history.calls.filter(call => call.url.endsWith('/trace')).length, 1);
  assert.equal(history.calls.filter(call => call.url.endsWith('/translate-thinking')).length, 1);
  await history.readTrace(deferred);
  await tick();
  assert.equal(history.calls.filter(call => call.url.endsWith('/translate-thinking')).length, 1, '明细与译文缓存均去重');

  // 9. 流式签名纳入阶段、模式、轨迹与耗时；设置页和事件分发生成对应入口。
  tools.state.uiPrefs.thinking_display = 'auto';
  const snap = tools.streamCardMeta(traceMessage(), { thinking: 'x', content: '' }, true, 0);
  assert.equal(snap.livePhase, 'tools');
  assert.equal(snap.displayMode, 'auto');
  assert.match(snap.traceStreamSig, /^5:tool:0:2500$/);
  assert.match(snap.meta, /5:tool:0:2500/);
  assert.match(snap.meta, /auto/);
  const general = tools.settingsContent('general');
  for (const [value, label] of [['auto', '自动收起'], ['expanded', '默认展开'], ['compact', '紧凑阶段'], ['hidden', '隐藏']]) {
    assert.ok(general.includes(`data-setting="thinking_display" data-value="${value}"`), '缺少四档选项 ' + value);
    assert.ok(general.includes('>' + label + '</span>'));
  }
  const settingsSource = fs.readFileSync(path.join(root, 'static/src/40_settings_history.js'), 'utf8');
  assert.match(settingsSource, /saveUiPrefs\(\{thinking_display:value,hide_thinking:value==='hidden'\}\);[\s\S]*?for\(const key of state\.traceOpenOverrides\.keys\(\)\)if\(key\.endsWith\(':think'\)\)state\.traceOpenOverrides\.delete\(key\);[\s\S]*?renderStream\(\)/);
  assert.match(settingsSource, /for\(const key of state\.traceOpenOverrides\.keys\(\)\)if\(key\.endsWith\(':think'\)\)state\.traceOpenOverrides\.delete\(key\);\n        for\(const key of state\.traceOpenOverrides\.keys\(\)\)if\(\/:think_\\d\+\$\/\.test\(key\)\)state\.traceOpenOverrides\.delete\(key\);\n        for\(const key of state\.traceOpenOverrides\.keys\(\)\)if\(\/:\(\?:plan\|subagents\(\?:_\\d\+\)\?\)\$\/\.test\(key\)\)state\.traceOpenOverrides\.delete\(key\);/);
  const cowork = tools.renderCoworkSettingsCards();
  assert.match(cowork, /扩展中心（Skill · 市场 · MCP · 插件）[\s\S]*data-open-ext-hub="skills"/);
  const events = fs.readFileSync(path.join(root, 'static/src/90_events_init.js'), 'utf8');
  assert.match(events, /coworkOpen === 'plugins' && typeof openPluginsCenterSheet === 'function'\) openPluginsCenterSheet\(\)/);
  assert.match(events, /setBoundedMap\(view\.traceOpenOverrides, tkey, opening, 300\)/);

  // 10. streaming 消息首次 updateCard 不得引用块外 snap，且必须缓存快速路径签名。
  const streaming = boot();
  const streamingMsg = message({ id: 12, content: '第一段流式正文' });
  streaming.state.messages = [streamingMsg];
  const parsedStreaming = { content: streamingMsg.content, thinking: streamingMsg.thinking };
  const expectedFastMeta = streaming.streamCardMeta(streamingMsg, parsedStreaming, true, 0).fastMeta;
  assert.doesNotThrow(() => streaming.updateCard(streamingMsg, 0), '首次流式渲染不得抛出 ReferenceError');
  assert.equal(streaming.cards.get(streamingMsg.id)?.fastMeta, expectedFastMeta, '首次流式卡片必须缓存 fastMeta');

  // 11. 已完成卡片切换显示模式必须绕过缓存重绘；流式卡片同样立即响应四档切换。
  function captureCardRenders(runtime) {
    const renders = [], createElement = runtime.document.createElement;
    runtime.document.createElement = tag => {
      const node = createElement(tag);
      if (tag !== 'template') return node;
      let html = '';
      Object.defineProperty(node, 'innerHTML', {
        get: () => html,
        set: value => { html = value; if (value) renders.push(value); node.content.firstElementChild = element(); },
      });
      return node;
    };
    return renders;
  }
  const completedModes = boot();
  completedModes.state.messages = [traceMessage({ id: 13, status: 'done' })];
  const completedRenders = captureCardRenders(completedModes);
  completedModes.updateCard(completedModes.state.messages[0], 0);
  assert.equal(completedModes.cards.get(13).thinkingDisplay, 'auto');
  assert.doesNotMatch(completedRenders[0], /worklog-compact-feed/);
  completedModes.state.uiPrefs.thinking_display = 'compact';
  completedModes.updateCard(completedModes.state.messages[0], 0);
  assert.equal(completedRenders.length, 2, '同一已完成消息切换模式后不得被缓存短路');
  assert.match(completedRenders[1], /worklog-compact-feed/);
  assert.equal(completedModes.cards.get(13).thinkingDisplay, 'compact');
  completedModes.updateCard(completedModes.state.messages[0], 0);
  assert.equal(completedRenders.length, 2, '模式未变化时完成卡片仍应命中缓存');

  const streamingModes = boot();
  const modeMsg = traceMessage({ id: 14, status: 'streaming' });
  streamingModes.state.messages = [modeMsg];
  const streamingRenders = captureCardRenders(streamingModes);
  for (const mode of ['auto', 'expanded', 'compact', 'hidden']) {
    streamingModes.state.uiPrefs.thinking_display = mode;
    const renderStart = streamingRenders.length;
    streamingModes.updateCard(modeMsg, 0);
    assert.equal(streamingModes.cards.get(14).thinkingDisplay, mode);
    assert.ok(streamingRenders.length > renderStart, '流式卡片切换 ' + mode + ' 必须立即重绘');
    const cardHtml = streamingRenders.slice(renderStart).find(html => html.includes('<article '));
    assert.ok(cardHtml, '必须捕获本次 updateCard 的完整卡片 HTML');
    if (mode === 'compact' || mode === 'hidden') assert.match(cardHtml, /worklog-compact-feed/);
  }

  // 12. 插话按 steer 轨迹切段：前段自动收起，右对齐气泡原位呈现，缩略图与失败取回入口保留。
  const steered = boot();
  steered.state.uiPrefs.thinking_display = 'auto';
  const steerId = 'steer-1';
  const steerMsg = traceMessage({
    status: 'streaming',
    tool_events: [
      { id: 't1', title: 'Shell', status: 'done', detail: 'pwd', output: '/workspace' },
      { id: 't2', title: 'read_file', status: 'running', detail: '{"file_path":"/workspace/a.js"}', output: '' },
    ],
    instructions: [{ id: steerId, text: '改为检查失败态', status: 'failed',
      attachments: [{ name: '失败截图.png', is_image: true, preview: 'data:image/png;base64,AAAA' }] }],
    stage_metrics: { current_phase: 'thinking', thinking_ms: 1200, trace_stream: [
      { kind: 'thinking', text: '插话前思考', ts_ms: 10 },
      { kind: 'tool', tool_id: 't1', ts_ms: 100 },
      { kind: 'steer', instruction_id: steerId, ts_ms: 500 },
      { kind: 'thinking', text: '插话后思考', ts_ms: 600 },
      { kind: 'tool', tool_id: 't2', ts_ms: 650 },
      { kind: 'commentary', text: '继续检查', ts_ms: 700 },
    ] },
  });
  const steerSegments = steered.buildTurnSegments(steerMsg, steered.ensureStageMetrics(steerMsg), { thinking: '', content: '' });
  assert.deepEqual(Array.from(steerSegments, seg => seg.type), ['worklog', 'steer', 'worklog']);
  assert.equal(steerSegments[0].closedBySteer, true);
  assert.equal(steerSegments[0].final, false);
  assert.equal(steerSegments[2].closedBySteer, false);
  assert.equal(steerSegments[0].startMs, 0);
  assert.equal(steerSegments[0].endMs, 500);
  assert.equal(steerSegments[2].startMs, 500);
  assert.equal(steered.worklogSpanMs(steerMsg, steered.ensureStageMetrics(steerMsg), steerSegments[0]), 500);
  // 末步工具运行 20 分钟时，尾段按事件开始时刻加自身时长计算，不能只减时间戳跨度。
  const longTailMsg = traceMessage({ status: 'done', instructions: [{ id: steerId, text: '检查长任务', status: 'accepted' }],
    stage_metrics: { trace_stream: [
      { kind: 'thinking', text: '插话前思考', ts_ms: 10 },
      { kind: 'steer', instruction_id: steerId, ts_ms: 500 },
      { kind: 'tool', tool_id: 'long-tool', ts_ms: 600, duration_ms: 1200000 },
    ] } });
  const longTailSegments = steered.buildTurnSegments(longTailMsg, steered.ensureStageMetrics(longTailMsg), { thinking: '', content: '' });
  assert.equal(steered.worklogSpanMs(longTailMsg, steered.ensureStageMetrics(longTailMsg), longTailSegments[2]), 1200100);
  const longSingleMsg = message({ status: 'done', stage_metrics: { thinking_ms: 2500,
    phases: { thinking: { duration_ms: 2500 }, tools: { duration_ms: 1200000 } },
    trace_stream: [{ kind: 'tool', tool_id: 'long-tool', ts_ms: 1000 }] } });
  const longSingleSegments = steered.buildTurnSegments(longSingleMsg, steered.ensureStageMetrics(longSingleMsg), { thinking: '', content: '' });
  assert.equal(steered.worklogSpanMs(longSingleMsg, steered.ensureStageMetrics(longSingleMsg), longSingleSegments[0]), 1202500);
  const steerHtml = steered.renderCard(steerMsg, 0);
  const worklogs = [...steerHtml.matchAll(/<details class="trace-item is-thinking is-worklog codex-worklog[^>]*>[\s\S]*?<\/details>/g)].map(match => match[0]);
  assert.equal(worklogs.length, 2, '插话切出多段独立思考卡');
  assert.doesNotMatch(worklogs[0], / open>/, '自动模式下插话前段必须收起');
  assert.doesNotMatch(worklogs[0], /worklog-body|worklog-step/, '收起的前段不得生成内部重 DOM');
  assert.match(worklogs[1], / open>[\s\S]*插话后思考/, '插话后流式思考段继续展开');
  assert.ok(steerHtml.indexOf('插话前思考') < steerHtml.indexOf('class="turn-user turn-steer-user"'));
  assert.ok(steerHtml.indexOf('class="turn-user turn-steer-user"') < steerHtml.indexOf('插话后思考'));
  steered.state.uiPrefs.thinking_display='expanded';
  const expandedSteerHtml=steered.renderCard(steerMsg,0);
  assert.ok(expandedSteerHtml.indexOf('插话前思考') < expandedSteerHtml.indexOf('class="turn-user turn-steer-user"') && expandedSteerHtml.indexOf('class="turn-user turn-steer-user"') < expandedSteerHtml.indexOf('插话后思考'));
  assert.equal((expandedSteerHtml.match(/class="trace-item tool-step\b[^"]*"/g) || []).length, 2, '插话分段的 t1、t2 在整张卡片中合计只渲染 2 次');
  assert.equal((expandedSteerHtml.match(/data-tool-index="0"/g) || []).length, 1, '插话前段工具 t1 不得在尾段重复渲染');
  assert.equal((expandedSteerHtml.match(/data-tool-index="1"/g) || []).length, 1, '插话后段工具 t2 只渲染 1 次');
  steered.state.uiPrefs.thinking_display='auto';
  const steerBubble = steerHtml.match(/<div class="turn-user turn-steer-user"[\s\S]*?<\/div><\/div><\/div>/)?.[0] || '';
  assert.match(steerBubble, /data-steer-id="steer-1"/);
  assert.match(steerBubble, /data-steer-status="failed"/);
  assert.match(steerBubble, /class="thumb"/);
  assert.match(steerBubble, /data-recover-input="steer-1"/);
  assert.doesNotMatch(steerHtml, /turn-input-receipt/, '插话不得再输出顶部回执');

  // 13. commentary 必须经过 Markdown 渲染，且整张交错卡不出现独立耗时标签。
  steered.state.uiPrefs.thinking_display = "expanded";
  const commentaryHtml = steered.renderCard(traceMessage({ status: 'done', stage_metrics: {
    thinking_ms: 800, trace_stream: [{ kind: 'commentary', text: '**正在读取项目配置**', ts_ms: 100 }],
  } }), 0);
  assert.match(commentaryHtml, /data-worklog-kind="commentary"[\s\S]*<p>\*\*正在读取项目配置\*\*<\/p>/);
  assert.doesNotMatch(commentaryHtml, /worklog-time/);
  steered.state.uiPrefs.thinking_display = "auto";

  // 14. Shell 摘要兼容 heredoc 参数与 print 标题，并保留 toolSummary 和 cancelled 状态。
  assert.equal(steered.summarizeShellCommand("python3 - <<'PY'\nprint(\"=== 检查活跃线程 ===\")\nprint('ok')"), '检查活跃线程');
  assert.equal(steered.summarizeShellCommand("python3 - <<'PY'\nprint('ok')"), 'python3 内联脚本');
  const summaryTool = { title: 'run_command', status: 'done', detail: JSON.stringify({ CommandLine: 'pwd', toolSummary: '<toolSummary>' }), output: 'Command exited with code 0.' };
  const summaryHtml = steered.renderToolStep({ tool: summaryTool, index: 0 }, () => '', '', {});
  assert.match(summaryHtml, /^<details class="trace-item tool-step is-clean-tool"/);
  assert.match(summaryHtml, /已运行 &lt;toolSummary&gt;/);
  assert.doesNotMatch(summaryHtml, /exit 0/);
  steered.state.traceOpenOverrides.set("null_7:report", true);
  steered.state.traceOpenOverrides.set("null_7:tools", true);
  const heredocHtml = steered.renderCard(message({ status: 'done', thinking: '', content: '完成', tool_events: [
    { id: 'hd', title: 'Shell', status: 'done', detail: "python3 - <<'PY'\nprint(\"=== 检查活跃线程 ===\")\nprint('ok')", output: 'ok' },
  ] }), 0);
  assert.match(heredocHtml, /已运行 检查活跃线程/);
  assert.doesNotMatch(heredocHtml, /exit 0/);
  const cancelledHtml = steered.renderCard(message({ status: 'done', thinking: '', content: '完成', tool_events: [
    { id: 'cancel', title: 'Shell', status: 'cancelled', detail: "python3 - <<'PY'\nprint('ok')", output: '' },
  ] }), 0);
  assert.match(cancelledHtml, /已取消 python3 内联脚本/);
  assert.doesNotMatch(cancelledHtml, /exit 0/);

  // 15. 流式卡片主干不裸露阶段估算与执行时间线，完成后的底部报告仍保留两者。
  const streamingTrunk = steered.renderCard(traceMessage(), 0);
  assert.doesNotMatch(streamingTrunk, /<details class="trace-item is-(?:stages|exec-timeline)"/);
  const completedTrunk = steered.renderCard(traceMessage({ status: 'done' }), 0);
  assert.match(completedTrunk, /turn-report[\s\S]*is-stages[\s\S]*is-exec-timeline/);

  // 16. 多轮派单必须切入真实思考位置，卡片编号跨段保持全局递增且顶部不重复堆叠。
  const inline = boot();
  inline.state.uiPrefs.thinking_display = 'expanded';
  const inlineMsg = message({ status: 'done', content: '最终正文', thinking: '',
    subagent_runs: [subagentRun('sa_1'), subagentRun('sa_2', { ts_ms: 2600, end_ts_ms: 3000 })],
    tool_events: [
      { id: 'dispatch-1', title: 'tailai-subagent', status: 'done', detail: '核对实现', output: '会话：sa_1' },
      { id: 'verify', title: 'Shell', status: 'done', detail: 'pwd', output: '/workspace' },
      { id: 'dispatch-2', title: 'tailai-subagent', status: 'done', detail: '核对实现', output: '会话：sa_2' },
    ],
    stage_metrics: { thinking_ms: 8000, first_body_ms: 5000, trace_stream: [
      { kind: 'thinking', text: '思考1', ts_ms: 100, duration_ms: 200 },
      { kind: 'tool', tool_id: 'dispatch-1', ts_ms: 400, duration_ms: 1000 },
      { kind: 'tool', tool_id: 'verify', ts_ms: 2200, duration_ms: 100 },
      { kind: 'thinking', text: '思考2', ts_ms: 2400, duration_ms: 100 },
      { kind: 'tool', tool_id: 'dispatch-2', ts_ms: 2600, duration_ms: 1000 },
      { kind: 'thinking', text: '思考3', ts_ms: 4000, duration_ms: 200 },
    ] },
  });
  const inlineSegments = inline.buildTurnSegments(inlineMsg, inline.ensureStageMetrics(inlineMsg), { thinking: '', content: '' });
  assert.deepEqual(Array.from(inlineSegments, seg => seg.type), ['worklog']);
  assert.deepEqual(Array.from(inlineSegments[0].inlineSubagentBatches, batch => Array.from(batch.runs, run => run.id)),
    [['sa_1'], ['sa_2']], '子代理批次按真实时间线原位内联进同一思考框');
  assert.deepEqual(Array.from(inlineSegments[0].inlineSubagentBatches, batch => batch.offset), [2, 5]);
  const inlineHtml = inline.renderCard(inlineMsg, 0);
  const inlineOrder = ['思考1', 'data-subagent-id="sa_1"', '思考2', 'data-subagent-id="sa_2"', '思考3', '最终正文'].map(text => inlineHtml.indexOf(text));
  assert.ok(inlineOrder.every((pos, index) => pos >= 0 && (!index || pos > inlineOrder[index - 1])), JSON.stringify(inlineOrder));
  assert.equal((inlineHtml.match(/class="subagent-list"/g) || []).length, 2, '每个原位边界各有一个卡片列表，顶部不得重复堆叠');
  assert.equal((inlineHtml.match(/<small class="subagent-level">子代理1<\/small>/g) || []).length, 1);
  assert.equal((inlineHtml.match(/<small class="subagent-level">子代理2<\/small>/g) || []).length, 1);
  assert.deepEqual(worklogKeys(inlineHtml), ['think']);
  const inlineSpans = inlineSegments.filter(seg => seg.type === 'worklog').map(seg => inline.worklogSpanMs(inlineMsg, inlineMsg.stage_metrics, seg));
  assert.deepEqual(Array.from(inlineSpans), [8000], '单段思考框沿用整轮阶段总时长');

  // 17. 连续并行派单与单工具一对多均归并成组，不产生空碎片思考段。
  const parallelCases = [
    { tools: [
      { id: 'p1', title: 'tailai-subagent', status: 'done', detail: '核对实现', output: '会话：sa_1' },
      { id: 'p2', title: 'tailai-subagent', status: 'done', detail: '核对实现', output: '会话：sa_2' },
    ], traceTools: ['p1', 'p2'] },
    { tools: [{ id: 'batch', title: 'Shell', status: 'done', detail: 'pwd', output: '会话：sa_1\n会话：sa_2' }], traceTools: ['batch'] },
  ];
  for (const [caseIndex, parallel] of parallelCases.entries()) {
    const parallelMsg = message({ id: 30 + caseIndex, status: 'done', thinking: '', content: '正文',
      subagent_runs: [subagentRun('sa_1', { ts_ms: 200, end_ts_ms: 2000 }), subagentRun('sa_2', { ts_ms: 300, end_ts_ms: 2100 })],
      tool_events: parallel.tools,
      stage_metrics: { trace_stream: [
        { kind: 'thinking', text: '并行前思考', ts_ms: 100 },
        ...parallel.traceTools.map((tool_id, index) => ({ kind: 'tool', tool_id, ts_ms: 200 + index * 100 })),
        { kind: 'thinking', text: '并行后接着思考', ts_ms: 5000 },
      ] },
    });
    const parallelSegments = inline.buildTurnSegments(parallelMsg, inline.ensureStageMetrics(parallelMsg), { thinking: '', content: '' });
    assert.deepEqual(Array.from(parallelSegments, seg => seg.type), ['worklog']);
    assert.deepEqual(Array.from(parallelSegments[0].inlineSubagentBatches, batch => Array.from(batch.runs, run => run.id)), [['sa_1', 'sa_2']]);
    assert.equal(parallelSegments[0].items.filter(item => item.kind === 'tool').length, parallel.traceTools.length, '派单工具须留在思考框时间线内');
    const parallelHtml = inline.renderCard(parallelMsg, 0);
    assert.equal((parallelHtml.match(/class="subagent-list"/g) || []).length, 1, '同批卡片只渲染一个列表');
    assert.match(parallelHtml, /子代理1[\s\S]*子代理2/);
    assert.ok(parallelHtml.indexOf('并行前思考') < parallelHtml.indexOf('data-subagent-id="sa_1"'));
    assert.ok(parallelHtml.indexOf('data-subagent-id="sa_2"') < parallelHtml.indexOf('并行后接着思考'));
    assert.equal(inline.worklogSpanMs(parallelMsg, parallelMsg.stage_metrics, parallelSegments[0]), 4900, '思考框跨度覆盖最末时间轨迹');
  }

  // 18. 流式派出后前段立即封口显示耗时，后续新思考通过拓扑签名创建 :think_1 新槽位。
  const evolving = boot();
  evolving.state.uiPrefs.thinking_display = 'auto';
  const evolvingMsg = message({ id: 40, thinking: '', tool_events: [
    { id: 'dispatch-live', title: 'tailai-subagent', status: 'running', detail: '核对实现', output: '' },
  ], subagent_runs: [subagentRun('sa_live', { status: 'running', ts_ms: 200, end_ts_ms: undefined, duration_ms: 5800 })],
    stage_metrics: { current_phase: 'tools', trace_stream: [
      { kind: 'thinking', text: '派出前思考', ts_ms: 100, duration_ms: 100 },
      { kind: 'tool', tool_id: 'dispatch-live', ts_ms: 200, duration_ms: 0 },
    ] },
  });
  const liveParsed = { thinking: '', content: '' };
  const liveBefore = evolving.renderCard(evolvingMsg, 0);
  const liveBeforeSegments = evolving.buildTurnSegments(evolvingMsg, evolving.ensureStageMetrics(evolvingMsg), liveParsed);
  assert.deepEqual(Array.from(liveBeforeSegments, seg => seg.type), ['worklog']);
  assert.deepEqual(Array.from(liveBeforeSegments[0].inlineSubagentBatches, batch => Array.from(batch.runs, run => run.id)), [['sa_live']]);
  assert.match(liveBefore, /data-trace-key="null_40:think" open>[\s\S]*正在运行子代理/);
  assert.ok(liveBefore.indexOf('data-subagent-id="sa_live"') > liveBefore.indexOf('data-trace-key="null_40:think"'));
  const beforeMeta = evolving.streamCardMeta(evolvingMsg, liveParsed, true, 0).fastMeta;
  evolvingMsg.subagent_runs[0] = { ...evolvingMsg.subagent_runs[0], status: 'done', end_ts_ms: 6000 };
  evolvingMsg.stage_metrics.trace_stream.push({ kind: 'thinking', text: '子代理完成后接着思考', ts_ms: 6100, duration_ms: 300 });
  evolvingMsg.stage_metrics.current_phase = 'thinking';
  evolvingMsg.tool_events[0].status = 'done';
  evolvingMsg.tool_events[0].output = '会话：sa_live';
  const afterMeta = evolving.streamCardMeta(evolvingMsg, liveParsed, true, 0).fastMeta;
  assert.notEqual(afterMeta, beforeMeta, '新增后段思考必须改变快速拓扑签名');
  const liveAfter = evolving.renderCard(evolvingMsg, 0);
  const liveAfterSegments = evolving.buildTurnSegments(evolvingMsg, evolving.ensureStageMetrics(evolvingMsg), liveParsed);
  assert.deepEqual(Array.from(liveAfterSegments, seg => seg.type), ['worklog']);
  assert.deepEqual(worklogKeys(liveAfter), ['think']);
  assert.match(liveAfter, /data-trace-key="null_40:think" open>[\s\S]*子代理完成后接着思考/);
  assert.equal(evolving.worklogSpanMs(evolvingMsg, evolvingMsg.stage_metrics, liveAfterSegments[0]), 400);

  // 19. 历史瘦身骨架无需先拉 trace 即可原位切段，且与完整轨迹的 data-trace-key 完全一致。
  const deferredInline = boot();
  deferredInline.state.uiPrefs.thinking_display = 'auto';
  const skeletonMsg = message({ id: 50, status: 'done', thinking: '', content: '骨架正文', trace_deferred: true, thinking_chars: 30,
    subagent_runs: inlineMsg.subagent_runs, stage_metrics: { trace_skeleton: inlineMsg.stage_metrics.trace_stream },
  });
  const skeletonHtml = deferredInline.renderCard(skeletonMsg, 0);
  assert.equal(deferredInline.calls.filter(call => call.url.endsWith('/trace')).length, 0, '骨架首屏不得先拉明细');
  assert.deepEqual(worklogKeys(skeletonHtml), worklogKeys(inlineHtml));
  assert.doesNotMatch(skeletonHtml, /data-subagent-id=/, '已完成收起态不得裸露子代理卡片');
  const skeletonSegments = deferredInline.buildTurnSegments(skeletonMsg, deferredInline.ensureStageMetrics(skeletonMsg), { thinking: '', content: '' });
  assert.deepEqual(Array.from(skeletonSegments, seg => seg.type), ['worklog']);
  assert.deepEqual(Array.from(skeletonSegments[0].inlineSubagentBatches, batch => Array.from(batch.runs, run => run.id)),
    [['sa_1'], ['sa_2']]);
  deferredInline.state.uiPrefs.thinking_display = 'expanded';
  const skeletonExpanded = deferredInline.renderCard({ ...skeletonMsg, trace_deferred: false }, 0);
  assert.equal((skeletonExpanded.match(/class="subagent-list"/g) || []).length, 2);
  assert.ok(skeletonExpanded.indexOf('data-trace-key="null_50:think"') < skeletonExpanded.indexOf('data-subagent-id="sa_1"'));
  assert.ok(skeletonExpanded.indexOf('data-subagent-id="sa_1"') < skeletonExpanded.indexOf('data-subagent-id="sa_2"'));
  assert.ok(skeletonExpanded.indexOf('data-subagent-id="sa_2"') < skeletonExpanded.indexOf('骨架正文'));
  deferredInline.state.uiPrefs.thinking_display = 'auto';
  // 骨架省略 tool_events 时，同批三路并发派单也须连续归并为一个卡片列表。
  const skeletonBatchMsg = message({ id: 51, status: 'done', thinking: '', content: '正文', trace_deferred: true,
    subagent_runs: [1, 2, 3].map(num => subagentRun(`sa_b${num}`, { ts_ms: 200 + num * 100, end_ts_ms: 3000 + num * 100 })),
    stage_metrics: { trace_skeleton: [
      { kind: 'thinking', text: '派单前思考', ts_ms: 100 },
      { kind: 'tool', tool_id: 'skeleton-b1', ts_ms: 400 },
      { kind: 'tool', tool_id: 'skeleton-b2', ts_ms: 500 },
      { kind: 'tool', tool_id: 'skeleton-b3', ts_ms: 600 },
      { kind: 'thinking', text: '派单后思考', ts_ms: 5000 },
    ] },
  });
  const skeletonBatchSegments = deferredInline.buildTurnSegments(skeletonBatchMsg, deferredInline.ensureStageMetrics(skeletonBatchMsg), { thinking: '', content: '' });
  assert.deepEqual(Array.from(skeletonBatchSegments, seg => seg.type), ['worklog']);
  assert.deepEqual(Array.from(skeletonBatchSegments[0].inlineSubagentBatches, batch => Array.from(batch.runs, run => run.id)),
    [['sa_b1', 'sa_b2', 'sa_b3']]);
  deferredInline.state.uiPrefs.thinking_display = 'expanded';
  const skeletonBatchHtml = deferredInline.renderCard({ ...skeletonBatchMsg, trace_deferred: false }, 0);
  assert.equal((skeletonBatchHtml.match(/class="subagent-list"/g) || []).length, 1, '三路骨架并发派单归并为一个卡片列表');
  assert.match(skeletonBatchHtml, /子代理1[\s\S]*子代理2[\s\S]*子代理3/);
  assert.equal(deferredInline.calls.filter(call => call.url.endsWith('/trace')).length, 0, '骨架批量派单首屏仍不得拉取明细');
  deferredInline.state.uiPrefs.thinking_display = 'auto';

  // 20. 工具交错的阶段汇报不提前收起活跃思考，纯单步正文仍按原规则收起。
  const interleaved = boot();
  interleaved.state.uiPrefs.thinking_display = 'auto';
  const stageReport = '已完成配置核对，继续检查边界。';
  const interleavedCases = [
    message({ content: stageReport, tool_events: [{ id: 's1', title: 'Shell', status: 'done' }] }),
    message({ content: stageReport, subagent_runs: [subagentRun('sa_stage', { status: 'running' })] }),
    message({ content: stageReport, stage_metrics: { trace_stream: [{ kind: 'commentary', text: stageReport, ts_ms: 10 }] } }),
    message({ content: stageReport, instructions: [{ id: 'steer-stage', text: '继续检查', status: 'accepted' }],
      stage_metrics: { trace_stream: [{ kind: 'thinking', text: '检查前思考', ts_ms: 10 }, { kind: 'steer', instruction_id: 'steer-stage', ts_ms: 20 }, { kind: 'thinking', text: '检查后思考', ts_ms: 30 }] } }),
  ];
  for (const phaseMsg of interleavedCases) {
    const liveWorklogs = [...interleaved.renderCard(phaseMsg, 0).matchAll(/<details class="trace-item is-thinking is-worklog codex-worklog[^>]*>/g)].map(match => match[0]);
    const doneWorklogs = [...interleaved.renderCard({ ...phaseMsg, status: 'done' }, 0).matchAll(/<details class="trace-item is-thinking is-worklog codex-worklog[^>]*>/g)].map(match => match[0]);
    assert.match(liveWorklogs.at(-1) || '', / open>/, '含交错过程时阶段汇报不得收起活跃思考');
    assert.doesNotMatch(doneWorklogs.at(-1) || '', / open>/, '整轮完成后活跃思考自动收起');
  }
  assert.match(thinkDetails(interleaved.renderCard(message({ content: stageReport }), 0)), / open>/, '运行中出现正文后仍保持展开');

  // 21. 步骤与思考解耦：流式有步骤时以执行步骤为主默认展开，思考收起为单行动态摘要，结束后双收起。
  const stepsRuntime = boot();
  stepsRuntime.state.uiPrefs.thinking_display = 'auto';
  for (const toolName of ['update_steps', 'TodoWrite']) {
    const stepMsg = traceMessage({ id: 60, content: stageReport, tool_events: [
      { id: `plan-${toolName}`, title: toolName, status: 'done', detail: JSON.stringify(toolName === 'TodoWrite'
        ? { todos: [{ content: '核对配置', status: 'completed' }, { content: '检查边界', status: 'completed' }] }
        : { steps: [{ title: '核对配置', status: 'done' }, { title: '检查边界', status: 'done' }] }) },
    ] });
    const liveStepsHtml = stepsRuntime.renderCard(stepMsg, 0);
    const liveSteps = liveStepsHtml.match(/<details class="trace-item is-steps-worklog codex-steps-worklog"[^>]*>[\s\S]*?<\/details>/)?.[0] || '';
    assert.match(liveSteps, /data-trace-key="null_60:plan" open>/, toolName + ' 使用固定消息级步骤 key 且流式默认展开');
    assert.doesNotMatch(thinkDetails(liveStepsHtml), / open>/, '有步骤时自动模式思考默认收起');
    assert.match(liveSteps, /class="worklog-sum-label">执行步骤<\/span><span class="worklog-plan-pill">⊙ 2\/2 步/, '流式全完成仍展示执行中摘要');
    assert.match(liveSteps, /<li class="plan-done"><b>✓<\/b><span>核对配置<\/span><\/li>/, '独立步骤块保留完成列表');
    const liveWorklog = liveStepsHtml.match(/<details class="trace-item is-thinking is-worklog codex-worklog[^>]*>[\s\S]*?<\/details>/)?.[0] || '';
    assert.doesNotMatch(liveWorklog, /worklog-plan-list|worklog-plan-pill/, '思考块不得内嵌步骤');
    assert.equal((liveStepsHtml.match(/class="worklog-plan-list"/g) || []).length, 1, '步骤列表不得重复');
    assert.doesNotMatch(liveStepsHtml, /steps-card/, '底部报告不得重复渲染步骤卡');
    assert.ok(liveStepsHtml.indexOf('codex-steps-worklog') > liveStepsHtml.indexOf('codex-worklog'));
    assert.ok(liveStepsHtml.indexOf('data-prose-idx') > liveStepsHtml.indexOf('codex-steps-worklog'), '步骤块位于思考之后、正文之前');
    const doneSteps = stepsRuntime.renderCard({ ...stepMsg, status: 'done' }, 0).match(/<details class="trace-item is-steps-worklog codex-steps-worklog"[^>]*>[\s\S]*?<\/details>/)?.[0] || '';
    assert.doesNotMatch(doneSteps, / open>/, '自动模式整轮结束后步骤块收起');
    assert.match(doneSteps, /执行步骤 · 已完成 2\/2/, '结束后显示完成摘要');
  }
  // 仅含步骤工具的首帧不得凭空生成空思考块，步骤仍由独立工作日志展示。
  const planOnlyMsg = message({ id: 62, thinking: '', content: '', tool_events: [
    { id: 'plan-only', title: 'update_steps', status: 'done', detail: JSON.stringify({ steps: [{ title: '检查边界', status: 'in_progress' }] }) },
  ] });
  const planOnlyHtml = stepsRuntime.renderCard(planOnlyMsg, 0);
  assert.match(planOnlyHtml, /class="trace-item is-steps-worklog codex-steps-worklog"/, '纯步骤首帧仍渲染独立步骤块');
  assert.doesNotMatch(planOnlyHtml, /class="trace-item is-thinking is-worklog codex-worklog/, '纯步骤首帧不得生成空思考块');
  const activeStepMsg = traceMessage({ id: 61, tool_events: [{ id: 'plan-active', title: 'update_steps', status: 'done',
    detail: JSON.stringify({ steps: [{ title: '核对配置', status: 'done' }, { title: '<检查边界>', status: 'in_progress' }] }) }] });
  const activeStepsHtml = stepsRuntime.renderCard(activeStepMsg, 0);
  assert.match(activeStepsHtml, /class="worklog-sum-label">执行步骤 · &lt;检查边界&gt;<\/span><span class="worklog-plan-pill">⊙ 1\/2 步/, '进行中步骤标题转义并进入摘要');
  const oldPlanMeta = stepsRuntime.streamCardMeta(activeStepMsg, { thinking: '', content: '' }, true, 0);
  activeStepMsg.tool_events[0].detail = JSON.stringify({ steps: [{ title: '核对配置', status: 'done' }, { title: '<检查边界>', status: 'done' }] });
  const newPlanMeta = stepsRuntime.streamCardMeta(activeStepMsg, { thinking: '', content: '' }, true, 0);
  assert.notEqual(newPlanMeta.planSig, oldPlanMeta.planSig, '步骤状态与标题变化必须进入 planSig 并立即刷新独立步骤块');
  assert.equal(newPlanMeta.fastMeta, oldPlanMeta.fastMeta, '步骤状态与标题变化不得踢出 fast 路径触发整卡重绘');
  stepsRuntime.state.uiPrefs.thinking_display = 'auto';
  assert.doesNotMatch(thinkDetails(stepsRuntime.renderCard(activeStepMsg, 0)), / open>/, '有执行步骤时 auto 模式思考默认收起');
  stepsRuntime.state.traceOpenOverrides.set('null_61:think', true);
  assert.match(thinkDetails(stepsRuntime.renderCard(activeStepMsg, 0)), / open>/, '用户手动展开覆盖有步骤时的自动收起');
  stepsRuntime.state.traceOpenOverrides.delete('null_61:think');
  assert.match(thinkDetails(stepsRuntime.renderCard(message({ id: 63 }), 0)), / open>/, '无步骤的交错任务保持思考展开规则');
  stepsRuntime.state.uiPrefs.thinking_display = 'expanded';
  assert.match(stepsRuntime.renderCard({ ...activeStepMsg, status: 'done' }, 0), /data-trace-key="null_61:plan" open>/, '展开模式完成后仍保持步骤展开');

  // 22. 子代理批次运行、异常与回交时展开，整批正常完成后自动折叠，且点击零重绘。
  const batches = boot();
  batches.state.uiPrefs.thinking_display = 'auto';
  const batchStart = html => html.match(/<details class="trace-item is-subagent-group codex-subagent-group[^>]*>/)?.[0] || '';
  for (const status of ['running', 'queued', 'error', 'cancelled', 'interrupted']) {
    assert.match(batchStart(batches.renderCard(message({ subagent_runs: [subagentRun('sa_status', { status })] }), 0)), / open>/, status + ' 子代理批次保持展开');
  }
  for (const metrics of [{ replan: { needed: true } }, { checkpoint: { stopped: true } }]) {
    assert.match(batchStart(batches.renderCard(message({ subagent_runs: [subagentRun('sa_replan', { stage_metrics: metrics })] }), 0)), / open>/, '回交主审批次保持展开');
  }
  const doneBatchMsg = message({ subagent_runs: [
    subagentRun('sa_batch_1', { tool_count: 2 }),
    subagentRun('sa_batch_2', { ts_ms: 500, end_ts_ms: 2500, tool_count: 3 }),
  ] });
  const closedBatch = batchStart(batches.renderCard(doneBatchMsg, 0));
  assert.doesNotMatch(closedBatch, / open>/, '整批正常完成后自动折叠');
  assert.match(batches.renderCard(doneBatchMsg, 0), /已完成 2 个子代理（子代理1–子代理2） · 5 步工具 · 2\.1 秒/, '批次摘要汇总工具数与同批墙钟耗时');
  const oldBatchMeta = batches.streamCardMeta(doneBatchMsg, { thinking: '', content: '' }, true, 0);
  doneBatchMsg.subagent_runs[0].stage_metrics = { replan: { needed: true } };
  const newBatchMeta = batches.streamCardMeta(doneBatchMsg, { thinking: '', content: '' }, true, 0);
  assert.notEqual(newBatchMeta.thinkSig, oldBatchMeta.thinkSig, '回交标记必须进入局部思考签名');
  batches.state.uiPrefs.thinking_display = 'expanded';
  assert.match(batchStart(batches.renderCard(message({ subagent_runs: [subagentRun('sa_done')] }), 0)), / open>/, '展开模式完成后仍保持子代理展开');
  batches.state.uiPrefs.thinking_display = 'auto';
  for (const className of ['codex-steps-worklog', 'codex-subagent-group']) {
    for (const opening of [true, false]) {
      const child = {};
      const attributes = new Map(), det = {
        childNodes: [child], open: !opening,
        classList: { contains: name => name === className },
        querySelector: () => ({}),
        setAttribute: (name, value) => attributes.set(name, value),
        removeAttribute: name => attributes.delete(name),
        replaceChildren() { throw Error('零重绘不得替换子树'); },
        insertAdjacentHTML() { throw Error('零重绘不得插入子树'); },
      };
      assert.equal(batches.toggleTraceItemDom(det, message(), 0, `null_7:${className === 'codex-steps-worklog' ? 'plan' : 'subagents'}`, opening), true, className + ' 点击走原地快路径');
      assert.equal(det.open, opening, className + ' 同步 open 状态');
      assert.equal(det.childNodes[0], child, className + ' 原样保留子节点');
      assert.equal(attributes.has('open'), opening, className + ' 同步 open 属性');
    }
  }

  console.log('思考时序交错、四档显示、工具阶段、耗时标题、历史降级、自动翻译、首次流式渲染、模式切换重绘、插话分段、Markdown 评论、工具摘要、流式主干、子代理原位切入、步骤解耦与子代理自动折叠契约通过');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
