'use strict';
// 分支侧栏共享投影回归：从真实源码装配纯函数，用轻量 DOM 桩只验证渲染契约。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const {FRONTEND_MODULES} = require('../scripts/build_app_js.mjs');

function element() {
  return {
    nodeName: 'DIV', nodeType: 1, nodeValue: null, childNodes: [], childElementCount: 0,
    attributes: [], hidden: false, value: '', textContent: '', innerHTML: '', dataset: {},
    style: {setProperty() {}}, classList: {add() {}, remove() {}, toggle() {}, contains: () => false},
    content: {firstElementChild: null, childNodes: []}, addEventListener() {}, setAttribute() {},
    getAttribute: () => null, removeAttribute() {}, hasAttribute: () => false, matches: () => false,
    isEqualNode: () => false, replaceWith() {}, querySelector() { return null; },
    querySelectorAll() { return []; }, remove() {}, append() {},
    getBoundingClientRect: () => ({top: 0, bottom: 0, left: 0, right: 0}),
  };
}

function boot({brokenProjection = false, onEnhance = null, onRenderMarkdown = null} = {}) {
  const log = Object.assign(element(), {scrollTop: 0, scrollHeight: 1000, clientHeight: 400});
  const requests = [];
  const moduleSource = FRONTEND_MODULES.map(name => fs.readFileSync(path.join(root, 'static/src', name), 'utf8')).join('\n');
  const ctx = {
    window: {}, navigator: {}, Node: {ELEMENT_NODE: 1, TEXT_NODE: 3},
    localStorage: {getItem: () => null, setItem() {}}, innerWidth: 1280, innerHeight: 800,
    location: {protocol: 'https:', host: 'example.test'},
    document: {
      hidden: false, readyState: 'loading', documentElement: {dataset: {}, style: {setProperty() {}}, getAttribute: () => null},
      body: element(), addEventListener() {},
      getElementById: id => id === 'branchLog' ? log : element(),
      querySelector: () => null, querySelectorAll: () => [], createElement: () => element(),
    },
    console, setTimeout, clearTimeout, queueMicrotask: () => {}, performance: {now: () => 0}, requestAnimationFrame: () => 0,
    __apiFetch: async url => { requests.push(url); return {}; },
    __onEnhance: onEnhance,
    __onRenderMarkdown: onRenderMarkdown,
  };
  const source = `(() => {
    'use strict';
    ${moduleSource}
    // Markdown 渲染器不在本单范围；桩函数保留转义与加粗语义，供共享卡片契约断言。
    renderMarkdown = (md, id) => { if (__onRenderMarkdown) __onRenderMarkdown(md, id); return '<p>' + escapeHtml(String(md || '')).replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>').replace(/\\n/g, '<br>') + '</p>'; };
    apiFetch = __apiFetch;
    enhanceRichContent = node => { if (__onEnhance) __onEnhance(node); };
    ${brokenProjection ? 'effectiveTurnOutcome=()=>{throw new Error("outcome unavailable");};projectStreamMessage=()=>{throw new Error("projection unavailable");};' : ''}
    return {renderBranchHistory, createBranchMessageView, destroyBranchMessageView, effectiveTurnOutcome, projectStreamMessage, renderCard, state};
  })();`;
  const runtime = vm.runInNewContext(source.replace('  init();', ''), ctx, {filename: 'branch_projection_ui.cjs'});
  return {...ctx, ...runtime, log, requests};
}

function makeMessage(overrides = {}) {
  return {id: 42, role: 'assistant', engine: 'codex', status: 'done', content: '', thinking: '', tool_events: [], stage_metrics: {}, ...overrides};
}

function render(rt, messages, thread = {id: 'branch', running: false}) {
  const branch = {thread, messages};
  rt.createBranchMessageView(branch);
  rt.renderBranchHistory(branch);
  return rt.log.innerHTML;
}

const cases = [];
function test(name, fn) { cases.push([name, fn]); }

test('真完成消息渲染完整 Markdown 正文与默认折叠的可选思考区', () => {
  const rt = boot();
  const html = render(rt, [makeMessage({content: '**完整回复**。\n\n- 项目一\n- 项目二', thinking: '先核对上下文。'})]);
  assert.match(html, /<strong>完整回复<\/strong>/);
  assert.match(html, /项目一/);
  assert.match(html, /项目二/);
  assert.match(html, /data-prose-idx="0"/);
  const thinking = /<details class="trace-item is-thinking is-worklog codex-worklog[^"]*"[^>]*data-trace-key="[^"]+"[^>]*>/.exec(html)?.[0] || '';
  assert.match(thinking, /codex-worklog/);
  assert.doesNotMatch(thinking, /\sopen(?:\s|>)/);
  assert.doesNotMatch(html, /data-branch-outcome="(?:interrupted|failed|awaiting_input|streaming)"/);
  assert.equal(rt.effectiveTurnOutcome(makeMessage({content: '已经完成。'})).isEffectiveDone, true);
  assert.equal(rt.window.TailAIStreamProjection.projectStreamMessage, rt.projectStreamMessage, '共享投影应继续挂在 window 契约上');
});

test('done + 看门狗自动结束显示已中断及原因，不误标完成', () => {
  const rt = boot();
  const msg = makeMessage({content: '已经处理。', stage_metrics: {silence_watchdog: {state: 'auto_ended'}}});
  const html = render(rt, [msg]);
  assert.equal(rt.effectiveTurnOutcome(msg).outcome, 'interrupted');
  assert.equal(rt.effectiveTurnOutcome(msg).reason, 'watchdog_auto_ended');
  assert.match(html, /class="trace-item turn-report"/);
  assert.doesNotMatch(html, /class="msg-error"|等待回答|执行异常|class="msg-done-time/);
});

test('done + 未完成计划显示已中断，不误标完成', () => {
  const rt = boot();
  const msg = makeMessage({content: '先处理到这里。', tool_events: [{name: 'update_plan', detail: {steps: [{status: 'completed'}, {status: 'pending'}]}}]});
  const html = render(rt, [msg]);
  assert.equal(rt.effectiveTurnOutcome(msg).reason, 'plan_unfinished');
  assert.match(html, /class="trace-item turn-report"/);
});

test('done + 失败计划同样归入中断态', () => {
  const rt = boot();
  const msg = makeMessage({content: '计划停止。', stored_plans: [{name: 'update_plan', detail: {steps: [{status: 'failed'}]}}]});
  const html = render(rt, [msg]);
  assert.equal(rt.effectiveTurnOutcome(msg).reason, 'plan_failed');
  assert.match(html, /class="trace-item turn-report"/);
});

test('done + inbox_kind=interrupted 显示已中断，不误标完成', () => {
  const rt = boot();
  const msg = makeMessage({content: '部分结果。', inbox_kind: 'interrupted'});
  const html = render(rt, [msg]);
  assert.equal(rt.effectiveTurnOutcome(msg).outcome, 'interrupted');
  assert.equal(rt.effectiveTurnOutcome(msg).reason, 'inbox_kind');
  assert.match(html, /class="trace-item turn-report"/);
});

test('cancelled 显示已中断', () => {
  const rt = boot();
  const html = render(rt, [makeMessage({status: 'cancelled', content: '半句回复'})]);
  assert.match(html, /class="msg-interrupted"/);
  assert.match(html, /中断/);
  assert.doesNotMatch(html, /class="msg-error"|等待回答|生成中/);
});

test('error 显示执行异常', () => {
  const rt = boot();
  const html = render(rt, [makeMessage({status: 'error', content: '', error_text: '引擎退出'})]);
  assert.match(html, /class="msg-error"/);
  assert.match(html, /执行失败|引擎退出/);
  assert.doesNotMatch(html, /class="msg-interrupted"|等待回答|生成中/);
});

test('awaiting_input 显示等待回答', () => {
  const rt = boot();
  const pending = {id: 'q1', questions: [{id: 'q1', question: '请选择执行范围。', options: []}]};
  const msg = makeMessage({status: 'awaiting_input', content: '请选择执行范围。', thinking: '等待用户选择。', awaiting_input: true, pending_question: pending});
  const html = render(rt, [msg], {id: 'branch', running: false, awaiting_input: true, pending_question: pending});
  assert.equal(rt.effectiveTurnOutcome(msg, {awaiting_input: true}).outcome, 'awaiting_input');
  assert.match(html, /待你回答|等待你回答/);
  assert.doesNotMatch(html, /class="msg-interrupted"|class="msg-error"|生成中/);
});

test('流式 provisionalBody 展示过程提示而非正式正文或空气泡', () => {
  const rt = boot();
  const msg = makeMessage({status: 'streaming', content: '正在读取配置并核对依赖。'});
  const projection = rt.projectStreamMessage(msg, {index: 0, thread: {running: true}});
  assert.equal(projection.body, '');
  assert.equal(projection.provisionalBody, msg.content);
  assert.equal(projection.isPromoted, false);
  const html = render(rt, [msg]);
  assert.match(html, /正在整理回复|正在读取配置并核对依赖/);
  assert.match(html, /data-prose-idx="0"[^>]*hidden/);
  assert.match(html, /class="turn-live-bar/);
  assert.doesNotMatch(html, /data-branch-body="1"|（无正文）|class="msg-interrupted"|class="msg-error"/);
});

test('流式仅 thinking 展示折叠思考提示而非空气泡', () => {
  const rt = boot();
  const html = render(rt, [makeMessage({status: 'streaming', content: '', thinking: '先定位相关实现。'})]);
  assert.match(html, /codex-worklog[^>]*data-trace-key/);
  assert.match(html, /正在思考…/);
  assert.match(html, /先定位相关实现/);
  assert.doesNotMatch(html, /（无正文）|正在生成回复…|data-prose-idx="0"(?![^>]*hidden)|class="msg-interrupted"|class="msg-error"/);
});

test('流式无正文无思考也显示克制的过程提示', () => {
  const rt = boot();
  const html = render(rt, [makeMessage({status: 'streaming', content: ''})]);
  assert.match(html, /class="pulse-wait"/);
  assert.match(html, /data-thinking-wait="1"[\s\S]*思考中，已[\s\S]*0[\s\S]*秒/);
  assert.doesNotMatch(html, /（无正文）|data-prose-idx="0"(?![^>]*hidden)/);
});

test('流式正式正文晋升后优先展示 body，不再展示 provisional', () => {
  const rt = boot();
  const content = '正式回复内容。'.repeat(80);
  const projection = rt.projectStreamMessage(makeMessage({status: 'streaming', content}), {index: 0, thread: {running: true}});
  assert.ok(projection.body.length >= 480);
  assert.equal(projection.provisionalBody, '');
  assert.equal(projection.isPromoted, true);
  const html = render(rt, [makeMessage({status: 'streaming', content})]);
  assert.match(html, /data-prose-idx="0"/);
  assert.doesNotMatch(html, /data-prose-idx="0"[^>]*hidden|正在整理回复/);
});

test('共享投影抛错时主侧行为一致，不保留第二套降级渲染器', () => {
  const rt = boot({brokenProjection: true});
  const msg = makeMessage({status: 'cancelled', content: '中断前的回复。'});
  assert.throws(() => render(rt, [msg]), /projection unavailable/);
  assert.throws(() => rt.renderCard(msg, 0), /projection unavailable/);
});

test('用户正文、状态原因和思考内容均保持 XSS 转义', () => {
  const rt = boot();
  rt.state.uiPrefs.thinking_display = 'expanded';
  const html = render(rt, [
    makeMessage({id: 1, role: 'user', content: '<img src=x onerror=alert(1)>'}),
    makeMessage({id: 2, content: '正常回复。', thinking: '<script>alert(2)</script>'}),
  ]);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<img src=x|<script>alert\(2\)/);
});

test('侧聊接入按需 readTrace：收起态不请求 /trace，调用时请求分支自身 trace 路径', async () => {
  const rt = boot();
  rt.state.uiPrefs.thinking_display = 'auto';
  const msg = makeMessage({status: 'done', content: '完成', trace_deferred: true, has_thinking: true, thinking_chars: 88});
  const branch = {thread: {id: 'branch', running: false}, messages: [msg]};
  const view = rt.createBranchMessageView(branch);
  assert.equal(typeof view.readTrace, 'function');
  assert.equal(view.tracePath, '/api/threads/branch');
  rt.renderBranchHistory(branch);
  assert.match(rt.log.innerHTML, /data-prose-idx="0"/);
  assert.equal(rt.requests.some(url => String(url).includes('/trace')), false);
  await view.readTrace(msg, view);
  assert.equal(rt.requests.includes('/api/threads/branch/messages/42/trace'), true);
  assert.equal(msg.trace_deferred, false);
});

test('折叠态继承历史仅渲染占位容器，不解析全部继承消息 Markdown', () => {
  const mdInputs = [];
  const rt = boot({onRenderMarkdown: md => mdInputs.push(String(md || ''))});
  const html = render(rt, [
    makeMessage({id: 1, role: 'user', inherited: true, content: '继承提问'}),
    makeMessage({id: 2, role: 'assistant', inherited: true, content: '**继承回复正文**'}),
    makeMessage({id: 3, role: 'assistant', content: '**当前回复正文**'}),
  ]);
  assert.match(html, /<details class="branch-inherited" data-inherited-rendered="0"><summary>继承的上下文 · 本页 2 条<\/summary><div class="branch-inherited-body" data-inherited-body="1" data-inherited-rendered="0"><\/div><\/details>/);
  assert.doesNotMatch(html, /继承提问|继承回复正文/);
  assert.match(html, /<strong>当前回复正文<\/strong>/);
  assert.equal(mdInputs.some(text => text.includes('继承回复正文')), false);
  assert.equal(mdInputs.some(text => text.includes('当前回复正文')), true);
});

test('主对话卡片按新口径渲染：无内滚窗与展开按钮，运行中展开、完成收起', () => {
  const rt = boot();
  const fixtures = [
    {id: 1, role: 'user', content: '主对话用户原文'},
    {id: 2, role: 'assistant', engine: 'codex', status: 'done', content: '**主对话完成回复**', thinking: '完成前的思考', tool_events: [{id: 't1', name: 'shell', title: 'Shell', detail: 'pwd', output: '/workspace', status: 'done'}], duration_ms: 1234},
    {id: 3, role: 'assistant', engine: 'codex', status: 'streaming', content: '', thinking: '流式思考内容', tool_events: [], duration_ms: 500},
  ];
  for (const mode of ['auto', 'compact', 'expanded', 'hidden']) {
    rt.state.activeThreadId = 'main';
    rt.state.activeThread = {id: 'main', parent_thread_id: null};
    rt.state.messages = JSON.parse(JSON.stringify(fixtures));
    rt.state.uiPrefs.thinking_display = mode;
    const [userHtml, doneHtml, streamingHtml] = fixtures.map((_, index) => rt.renderCard(rt.state.messages[index], index));
    assert.match(userHtml, /class="turn-user" data-msg-id="1"/);
    assert.match(userHtml, /data-fork="1"/);
    for (const html of [doneHtml, streamingHtml]) {
      assert.doesNotMatch(html, /is-live-viewport|data-expand-live-think|worklog-expand-btn|is-folding/,
        `${mode} 模式不应出现旧内滚窗、展开按钮或折叠过渡结构`);
    }
    const doneDetails = /<details[^>]*codex-worklog[^>]*>/.exec(doneHtml)?.[0] || '';
    assert.match(doneDetails, /data-trace-key="main_2:think"/);
    assert.match(doneDetails, /is-compact-trace/);
    assert.match(doneHtml, /class="worklog-sum-label trace-turn-summary">已处理 [^<]+ · 1 个工具</);
    assert.match(doneHtml, /<div class="md-prose" data-prose-idx="1"><p><strong>主对话完成回复<\/strong><\/p><\/div>/);
    const streamingDetails = /<details[^>]*codex-worklog[^>]*>/.exec(streamingHtml)?.[0] || '';
    assert.match(streamingDetails, /data-trace-key="main_3:think"/);
    assert.match(streamingHtml, /class="turn-live-bar is-wait"[^>]*data-live-thinking-wait="1"/);
    if (mode === 'auto' || mode === 'expanded') {
      // 运行中自然展开：思考正文直接渲染在无高度限制的面板中。
      assert.match(streamingDetails, /\sopen(?:\s|>)/);
      assert.match(streamingHtml, /<div class="worklog-panel">[\s\S]*流式思考内容/);
    } else {
      // compact/hidden 沿用原紧凑 feed 规则，不渲染内滚视窗。
      assert.doesNotMatch(streamingDetails, /\sopen(?:\s|>)/);
      assert.match(streamingHtml, /class="worklog-compact-feed"/);
      assert.match(streamingHtml, /思考中，已 \d+ 秒/);
    }
    if (mode === 'expanded') {
      assert.match(doneDetails, /\sopen(?:\s|>)/);
      assert.match(doneHtml, /<div class="worklog-panel">[\s\S]*完成前的思考/);
    } else {
      // 整轮结束收起为单行摘要，过程正文不提前生成；compact/hidden 仍保留各自紧凑入口。
      assert.doesNotMatch(doneDetails, /\sopen(?:\s|>)/);
      assert.doesNotMatch(doneHtml, /完成前的思考/);
    }
  }
});

(async () => {
  for (const [name, fn] of cases) {
    await fn();
    console.log(`ok - ${name}`);
  }
  console.log(`BRANCH_PROJECTION_UI_OK (${cases.length} cases)`);
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
