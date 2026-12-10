'use strict';
// 全站耗时分钟/小时换算专项契约：直接挂载最终 static/app.js，不触碰费用逻辑或存量费用断言。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appJs = fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf8');
const nodes = new Map();
function node(id) {
  if (!nodes.has(id)) nodes.set(id, {
    id, hidden: false, value: '', textContent: '', innerHTML: '', title: '', dataset: {}, style: {setProperty() {}},
    children: [], childNodes: [], classList: {add() {}, remove() {}, toggle() {}, contains: () => false},
    addEventListener() {}, setAttribute(key, value) { this[key] = value; }, removeAttribute(key) { delete this[key]; },
    getAttribute() { return null; }, hasAttribute() { return false; }, querySelector() { return null; },
    querySelectorAll() { return []; }, append() {}, appendChild(child) { this.children.push(child); this.lastElementChild = child; },
    replaceWith() {}, remove() {}, focus() {}, scrollTo() {}, getBoundingClientRect() { return {top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0}; },
  });
  return nodes.get(id);
}
const document = Object.assign(node('document'), {
  readyState: 'complete', hidden: false,
  documentElement: {dataset: {}, style: {setProperty() {}}, getAttribute() { return null; }},
  getElementById: node, querySelector: () => null, querySelectorAll: () => [], createElement: () => node('el' + nodes.size),
});
const speedChip = node('speedChip');
const speedText = node('speedText');
speedChip.lastElementChild = speedText;
const storage = new Map();
const ctx = {
  window: node('window'), navigator: {}, document, Node: {ELEMENT_NODE: 1, TEXT_NODE: 3},
  localStorage: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value))},
  innerWidth: 1280, innerHeight: 800, console, setTimeout, clearTimeout, performance: {now: () => 0},
  requestAnimationFrame() {}, cancelAnimationFrame() {},
};
// 跳过启动初始化；只替换与本专项无关的 Markdown/网络副作用，耗时与渲染函数保持构建产物原样。
const injected = `apiFetch=async()=>({});renderMarkdown=text=>'<p>'+escapeHtml(text)+'</p>';enhanceRichContent=()=>{};
  Object.assign(globalThis,{state,fmtZhDuration,fmtDuration,fmtThinkDuration,timelineTime,statsTime,cliDiagSeconds,
    compactElapsed,renderCard,buildTurnTimeline,renderTurnTimeline,renderSubagentDetail,updateConversationMeters,
    setMeterFixture:fixture=>{computeActiveContextStats=()=>fixture.ctx;latestSpeed=()=>fixture.speed;
      renderContextChip=()=>{};renderContextAlertBanner=()=>{};drawMeter=()=>{};mergeLiveMessages=messages=>messages;},
    setClock:value=>{Date.now=()=>value;}});`;
assert.ok(appJs.includes('  init();'), '构建产物启动标记缺失');
vm.runInNewContext(appJs.replace('  init();', injected), ctx, {filename: 'static/app.js'});
for (const name of ['state', 'fmtZhDuration', 'fmtDuration', 'fmtThinkDuration', 'timelineTime', 'statsTime',
  'cliDiagSeconds', 'compactElapsed', 'renderCard', 'buildTurnTimeline', 'renderTurnTimeline',
  'renderSubagentDetail', 'updateConversationMeters']) {
  assert.ok(ctx[name] != null, '未挂载 ' + name);
}

// 1. 中文通用格式、思考与时间线共用毫秒/秒/分/小时边界；亚秒保留 ms，59.95 秒为四舍五入门槛。
const zhCases = [
  [600, '600 ms'], [999, '999 ms'], [1200, '1.2 秒'], [13700, '13.7 秒'],
  [59940, '59.9 秒'], [59960, '1 分'], [60000, '1 分'], [125000, '2 分 5 秒'],
  [296400, '4 分 56 秒'], [3599600, '1 小时'], [3600000, '1 小时'],
  [3605000, '1 小时 0 分 5 秒'], [3720000, '1 小时 2 分'], [3725000, '1 小时 2 分 5 秒'],
];
for (const [ms, expected] of zhCases) {
  assert.equal(ctx.fmtZhDuration(ms, {subSecondMs: true}), expected, `fmtZhDuration(${ms})`);
  assert.equal(ctx.fmtThinkDuration(ms), expected, `fmtThinkDuration(${ms})`);
  assert.equal(ctx.timelineTime(ms), expected, `timelineTime(${ms})`);
  // 统计卡不启用亚秒 ms；600/999ms 分别按默认小数秒格式显示 0.6/1.0 秒。
  assert.equal(ctx.statsTime(ms), ms < 1000 ? `${(ms / 1000).toFixed(1)} 秒` : expected, `statsTime(${ms})`);
}
assert.equal(ctx.fmtZhDuration(600), '0.6 秒');
assert.equal(ctx.fmtZhDuration(999), '1.0 秒');

// 2. 阶段估算与 CLI 诊断的紧凑英文格式：59.95 秒以内保留一位小数，之后自动换算。
for (const [ms, zh, en, diag] of [
  [45000, '45.0 秒', '45s', '45.0s'], [296400, '4 分 56 秒', '4m 56s', '4m 56s'],
  [3600000, '1 小时', '1h', '1h'], [3720000, '1 小时 2 分', '1h 2m', '1h 2m'],
  [3725000, '1 小时 2 分 5 秒', '1h 2m 5s', '1h 2m 5s'],
]) {
  assert.equal(ctx.fmtDuration(ms), en);
  assert.equal(ctx.cliDiagSeconds(ms), diag);
  assert.equal(ctx.fmtZhDuration(ms), zh);
}
assert.equal(ctx.cliDiagSeconds(0), '—');

ctx.state.activeThreadId = 'duration-contract';
ctx.state.activeThread = null;
ctx.state.messages = [];
ctx.state.uiPrefs.thinking_display = 'expanded';
ctx.state.uiPrefs.auto_translate_thinking = false;
function reply(id, duration, first, tps, toolCount = 0) {
  const toolEvents = Array.from({length: toolCount}, (_, index) => ({
    id: `tool-${index + 1}`, name: 'shell', title: 'Shell', detail: 'pwd', output: '/tmp', status: 'done', duration_ms: 1000,
  }));
  return {
    id, role: 'assistant', engine: 'codex', model: 'test-model', status: 'done', content: '耗时换算完成。',
    thinking: '**耗时核对**\n逐项核对分钟与小时。', tool_events: toolEvents, duration_ms: duration,
    created_at: 1796774391, done_at: 1796774391 + duration / 1000,
    stage_metrics: {
      current_phase: 'answer', first_body_ms: first, estimated_body_tps: tps,
      thinking_ms: first, phases: {
        thinking: {duration_ms: first}, tools: {duration_ms: toolCount * 1000, step_count: toolCount},
        answer: {duration_ms: 5000, chars: 7},
      },
      trace_stream: [
        {kind: 'thinking', text: '**耗时核对**\n逐项核对分钟与小时。', ts_ms: 10},
        {kind: 'answer', text: '耗时换算完成。', ts_ms: first},
      ],
    },
  };
}
function reportSummary(html) {
  const match = html.match(/<details[^>]*class="trace-item turn-report"[^>]*><summary>([\s\S]*?)<\/summary>/);
  assert.ok(match, '完成回复缺少底部摘要');
  return match[1].replace(/<[^>]+>/g, '');
}

// 3. 回复底部摘要三档：秒级保留一位小数；分钟/小时级必须中文换算且不回退总秒数。
const second = ctx.renderCard(reply(2, 18000, 1200, 32.5), 1, '<p>耗时换算完成。</p>');
assert.match(reportSummary(second), /总耗时 18\.0 秒/);
const minute = ctx.renderCard(reply(3, 296400, 13700, 101.7, 8), 2, '<p>耗时换算完成。</p>');
assert.match(reportSummary(minute), /^▸?首字 13\.7 秒 · ≈101\.7 tok\/s · 工具 8 次 · 总耗时 4 分 56 秒$/);
assert.doesNotMatch(minute, /296\.4 秒/);
const hourMsg = reply(4, 3725000, 75000, 101.7);
hourMsg.stage_metrics.thinking_ms = 3720000;
hourMsg.stage_metrics.phases.thinking.duration_ms = 3720000;
const hour = ctx.renderCard(hourMsg, 3, '<p>耗时换算完成。</p>');
assert.match(reportSummary(hour), /^▸?首字 1 分 15 秒 · ≈101\.7 tok\/s · 总耗时 1 小时 2 分 5 秒$/);
assert.doesNotMatch(hour, /3725\.0 秒/);

// 4. 执行时间线：工具累计、总耗时、子代理与阶段估算都使用同一换算规则。
const timelineMsg = reply(3, 296400, 13700, 101.7, 8);
timelineMsg.tool_events[0].title = 'Shell: tailai-subagent';
timelineMsg.tool_events[0].duration_ms = 296400;
timelineMsg.stage_metrics.phases.tools.duration_ms = 280000;
timelineMsg.stage_metrics.phases.tools.steps = timelineMsg.tool_events.map((tool, index) => ({
  id: tool.id, title: tool.title, duration_ms: tool.duration_ms, arg_tokens: 10, output_tokens: 20,
  index: index + 1,
}));
const rows = ctx.buildTurnTimeline(timelineMsg.stage_metrics, timelineMsg);
assert.deepEqual(Array.from(rows, row => row.name), ['连接', '思考', '工具执行', '正文生成', '完成']);
assert.equal(rows[1].ms, 13700);
assert.match(rows[2].detail, /工具累计 4 分 40 秒/);
assert.match(rows[4].detail, /总耗时 4 分 56 秒/);
const timeline = ctx.renderTurnTimeline(timelineMsg.stage_metrics, timelineMsg);
const timelineText = timeline.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
assert.match(timelineText, /工具执行 · 完成 · 4 分 40 秒/);
assert.match(timelineText, /总耗时 4 分 56 秒/);
assert.match(timelineText, /子代理 · Shell: tailai-subagent/);
assert.doesNotMatch(timelineText, /296\.4 秒/);
const hourRows = ctx.buildTurnTimeline(hourMsg.stage_metrics, hourMsg);
assert.equal(hourRows[1].ms, 3720000);
const hourTimelineText = ctx.renderTurnTimeline(hourMsg.stage_metrics, hourMsg)
  .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
assert.match(hourTimelineText, /思考 · 完成 · 1 小时 2 分/);
assert.match(hourTimelineText, /总耗时 1 小时 2 分 5 秒/);

// 5. 子代理详情：总耗时与阶段检查点均自动换算，125 秒不显示为 125 秒。
const detail = ctx.renderSubagentDetail({
  id: 'sa_duration_minute', status: 'done', harness: 'codex', harness_name: 'Codex', model: 'test-model',
  permission_mode: 'auto', task: '核对耗时', duration_ms: 296400, tool_count: 4,
  children: [], tool_events: [], changed_files: [], stage_metrics: {checkpoint: {step_count: 3, elapsed_sec: 125}},
});
assert.match(detail, /<dt>耗时<\/dt><dd[^>]*>4 分 56 秒<\/dd>/);
assert.match(detail, /<dt>阶段检查点<\/dt><dd[^>]*>已执行 3 步 · 耗时 2 分 5 秒<\/dd>/);
assert.doesNotMatch(detail, /296\.4 秒|125 秒/);

// 6. 压缩等待时钟与底栏运行秒表：125 秒与 75 秒分别显示分钟和分秒。
ctx.setClock(1800000000000);
assert.equal(ctx.compactElapsed({started_at: 1799999875}), '2 分 5 秒');
assert.equal(ctx.compactElapsed({started_at: 1800000001}), '0 秒');
ctx.setMeterFixture({speed: 101.7, ctx: {liveMsg: {phase: '思考中', phaseKey: 'thinking', liveSec: 125, tools: 0, ttft: null}}});
ctx.state.messages = [{id: 'live-duration-contract'}];
ctx.updateConversationMeters();
assert.equal(speedChip.hidden, false);
assert.equal(speedText.textContent, '101.7 tok/s · 2m 5s');
assert.equal(speedChip.title, '思考中 · 已运行 2 分 5 秒');
ctx.setMeterFixture({speed: 0, ctx: {liveMsg: {phase: '思考中', phaseKey: 'thinking', liveSec: 75, tools: 2, ttft: 13700}}});
ctx.updateConversationMeters();
assert.equal(speedText.textContent, '思考中 1m 15s');
assert.match(speedChip.title, /已运行 1 分 15 秒 · 工具 2 步 · 首字 13\.7 秒/);

console.log('耗时单位专项契约通过：14 组中文边界 × 4 入口、紧凑格式、三档回复摘要、执行时间线、子代理详情、压缩时钟与底栏秒表');
