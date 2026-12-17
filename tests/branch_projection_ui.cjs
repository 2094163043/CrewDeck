'use strict';
// 分支侧栏共享投影回归：从真实源码装配纯函数，用轻量 DOM 桩只验证渲染契约。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const eventSource = fs.readFileSync(path.join(root, 'static/src/90_events_init.js'), 'utf8');
const branchStart = eventSource.indexOf('  function branchOutcomeFallback(');
const branchEnd = eventSource.indexOf('  function connectBranch(', branchStart);
assert.ok(branchStart >= 0 && branchEnd > branchStart, '应能定位分支侧栏投影渲染片段');
const branchSource = eventSource.slice(branchStart, branchEnd);
assert.doesNotMatch(branchSource, /\/trace\b/, '分支侧栏不得引入 /trace 懒加载');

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

function boot({brokenProjection = false} = {}) {
  const log = Object.assign(element(), {scrollTop: 0, scrollHeight: 1000, clientHeight: 400});
  const ctx = {
    window: {}, navigator: {}, Node: {ELEMENT_NODE: 1, TEXT_NODE: 3},
    localStorage: {getItem: () => null, setItem() {}}, innerWidth: 1280, innerHeight: 800,
    location: {protocol: 'https:', host: 'example.test'},
    document: {
      hidden: false, documentElement: {dataset: {}, style: {setProperty() {}}, getAttribute: () => null},
      getElementById: id => id === 'branchLog' ? log : element(),
      querySelector: () => null, querySelectorAll: () => [], createElement: () => element(),
    },
    console, setTimeout, clearTimeout, performance: {now: () => 0}, requestAnimationFrame: () => 0,
  };
  const modules = ['00_state_markdown', '10_shell_threads', '20_messages_modes'];
  const moduleSource = modules.map(name => fs.readFileSync(path.join(root, 'static/src', `${name}.js`), 'utf8')).join('\n');
  const source = `(() => {
    'use strict';
    ${moduleSource}
    // Markdown 渲染器不在本单范围；桩函数保留转义与加粗语义，供分支 HTML 契约断言。
    renderMarkdown = md => '<p>' + escapeHtml(String(md || '')).replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>').replace(/\\n/g, '<br>') + '</p>';
    ${brokenProjection ? 'effectiveTurnOutcome=()=>{throw new Error("outcome unavailable");};projectStreamMessage=()=>{throw new Error("projection unavailable");};' : ''}
    ${branchSource}
    return {branchHistory, branchMessageHtml, branchEffectiveOutcome, effectiveTurnOutcome, projectStreamMessage};
  })();`;
  const runtime = vm.runInNewContext(source, ctx, {filename: 'branch_projection_ui.cjs'});
  return {...ctx, ...runtime, log};
}

function makeMessage(overrides = {}) {
  return {id: 42, role: 'assistant', engine: 'codex', status: 'done', content: '', thinking: '', tool_events: [], stage_metrics: {}, ...overrides};
}

function render(rt, messages, thread = {id: 'branch', running: false}) {
  rt.branchHistory({thread, messages});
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
  assert.match(html, /data-branch-body="1"/);
  assert.match(html, /<details class="branch-thinking"[^>]*><summary>思考过程<\/summary>/);
  assert.doesNotMatch(html, /<details class="branch-thinking"[^>]*open/);
  assert.doesNotMatch(html, /data-branch-outcome="(?:interrupted|failed|awaiting_input|streaming)"/);
  assert.equal(rt.branchEffectiveOutcome(makeMessage({content: '已经完成。'})).isEffectiveDone, true);
  assert.equal(rt.window.TailAIStreamProjection.projectStreamMessage, rt.projectStreamMessage, '共享投影应继续挂在 window 契约上');
});

test('done + 看门狗自动结束显示已中断及原因，不误标完成', () => {
  const rt = boot();
  const msg = makeMessage({content: '已经处理。', stage_metrics: {silence_watchdog: {state: 'auto_ended'}}});
  const html = render(rt, [msg]);
  assert.equal(rt.branchEffectiveOutcome(msg).outcome, 'interrupted');
  assert.match(html, /已中断 · 看门狗自动结束/);
  assert.doesNotMatch(html, /data-branch-outcome="streaming"|等待回答|执行异常/);
});

test('done + 未完成计划显示已中断，不误标完成', () => {
  const rt = boot();
  const msg = makeMessage({content: '先处理到这里。', tool_events: [{name: 'update_plan', detail: {steps: [{status: 'completed'}, {status: 'pending'}]}}]});
  const html = render(rt, [msg]);
  assert.equal(rt.branchEffectiveOutcome(msg).reason, 'plan_unfinished');
  assert.match(html, /已中断 · 计划未完成/);
});

test('done + 失败计划同样归入中断态', () => {
  const rt = boot();
  const msg = makeMessage({content: '计划停止。', stored_plans: [{name: 'update_plan', detail: {steps: [{status: 'failed'}]}}]});
  const html = render(rt, [msg]);
  assert.equal(rt.branchEffectiveOutcome(msg).reason, 'plan_failed');
  assert.match(html, /已中断 · 计划执行失败/);
});

test('done + inbox_kind=interrupted 显示已中断，不误标完成', () => {
  const rt = boot();
  const msg = makeMessage({content: '部分结果。', inbox_kind: 'interrupted'});
  const html = render(rt, [msg]);
  assert.equal(rt.branchEffectiveOutcome(msg).outcome, 'interrupted');
  assert.match(html, /已中断 · 会话中断/);
});

test('cancelled 显示已中断', () => {
  const rt = boot();
  const html = render(rt, [makeMessage({status: 'cancelled', content: '半句回复'})]);
  assert.match(html, /data-branch-outcome="interrupted"/);
  assert.match(html, /已中断 · 已停止/);
  assert.doesNotMatch(html, /执行异常|等待回答|生成中/);
});

test('error 显示执行异常', () => {
  const rt = boot();
  const html = render(rt, [makeMessage({status: 'error', content: '', error_text: '引擎退出'})]);
  assert.match(html, /data-branch-outcome="failed"/);
  assert.match(html, /执行异常/);
  assert.doesNotMatch(html, /已中断|等待回答|生成中/);
});

test('awaiting_input 显示等待回答', () => {
  const rt = boot();
  const html = render(rt, [makeMessage({status: 'awaiting_input', content: '请选择执行范围。'})]);
  assert.match(html, /data-branch-outcome="awaiting_input"/);
  assert.match(html, /等待回答/);
  assert.doesNotMatch(html, /已中断|执行异常|生成中/);
});

test('流式 provisionalBody 展示过程提示而非正式正文或空气泡', () => {
  const rt = boot();
  const msg = makeMessage({status: 'streaming', content: '正在读取配置并核对依赖。'});
  const projection = rt.projectStreamMessage(msg, {index: 0, thread: {running: true}});
  assert.equal(projection.body, '');
  assert.equal(projection.provisionalBody, msg.content);
  assert.equal(projection.isPromoted, false);
  const html = render(rt, [msg]);
  assert.match(html, /正在整理回复/);
  assert.match(html, /正在读取配置并核对依赖/);
  assert.match(html, /data-branch-provisional="1"/);
  assert.doesNotMatch(html, /data-branch-body="1"|（无正文）|已中断|执行异常|等待回答/);
});

test('流式仅 thinking 展示折叠思考提示而非空气泡', () => {
  const rt = boot();
  const html = render(rt, [makeMessage({status: 'streaming', content: '', thinking: '先定位相关实现。'})]);
  assert.match(html, /data-branch-thinking="1"/);
  assert.match(html, /<summary>正在思考…<\/summary>/);
  assert.match(html, /先定位相关实现/);
  assert.doesNotMatch(html, /（无正文）|正在生成回复…|data-branch-body="1"|已中断|执行异常|等待回答/);
});

test('流式无正文无思考也显示克制的过程提示', () => {
  const rt = boot();
  const html = render(rt, [makeMessage({status: 'streaming', content: ''})]);
  assert.match(html, /正在生成回复…/);
  assert.match(html, /data-branch-outcome="streaming"/);
  assert.doesNotMatch(html, /（无正文）|data-branch-body="1"/);
});

test('流式正式正文晋升后优先展示 body，不再展示 provisional', () => {
  const rt = boot();
  const content = '正式回复内容。'.repeat(80);
  const projection = rt.projectStreamMessage(makeMessage({status: 'streaming', content}), {index: 0, thread: {running: true}});
  assert.ok(projection.body.length >= 480);
  assert.equal(projection.provisionalBody, '');
  assert.equal(projection.isPromoted, true);
  const html = render(rt, [makeMessage({status: 'streaming', content})]);
  assert.match(html, /data-branch-body="1"/);
  assert.doesNotMatch(html, /data-branch-provisional="1"|正在整理回复/);
});

test('共享投影或有效终态原语抛错时安全回退，仍可渲染中断和流式过程', () => {
  const rt = boot({brokenProjection: true});
  const interrupted = render(rt, [makeMessage({status: 'cancelled', content: '中断前的回复。'})]);
  assert.match(interrupted, /已中断 · 已停止/);
  const streaming = render(rt, [makeMessage({status: 'streaming', content: '正在检查分支。'})]);
  assert.match(streaming, /data-branch-provisional="1"/);
  assert.match(streaming, /正在检查分支/);
  assert.doesNotMatch(streaming, /data-branch-body="1"|（无正文）/);
});

test('用户正文、状态原因和思考内容均保持 XSS 转义', () => {
  const rt = boot();
  const html = render(rt, [
    makeMessage({id: 1, role: 'user', content: '<img src=x onerror=alert(1)>'}),
    makeMessage({id: 2, content: '正常回复。', thinking: '<script>alert(2)</script>'}),
  ]);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<img src=x|<script>alert\(2\)/);
});

for (const [name, fn] of cases) {
  fn();
  console.log(`ok - ${name}`);
}
console.log(`BRANCH_PROJECTION_UI_OK (${cases.length} cases)`);
