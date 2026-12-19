'use strict';
// 首字等待提示「思考中，已 xx 秒」专项：直接读生产源码做静态与 VM 行为测试，不依赖构建产物。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const modules = ['00_state_markdown', '10_shell_threads', '20_messages_modes', '21_thinking_view',
  '30_usage_analytics', '40_settings_history', '50_live_sessions', '60_composer_commands',
  '70_pty_bootstrap', '90_events_init'];
const source = "(() => {\n'use strict';\n" + modules
  .map(name => fs.readFileSync(path.join(root, 'static/src', name + '.js'), 'utf8')).join('') +
  `\nreturn {state, renderCard, renderLiveStatusSlot, computeLiveStatusModel, thinkingSummary,
    formatThinkingWaitingText, formatThinkingWaitingHtml, thinkingWaitingElapsedMs,
    updateThinkingWaitingClocks, ensureStageMetrics, extractInlineThink, cards};})();`;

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

function boot() {
  const ctx = {
    window: {}, navigator: {}, Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    localStorage: { getItem: () => null, setItem() {} }, innerWidth: 1280, innerHeight: 800,
    location: { protocol: 'https:', host: 'example.test' },
    document: { hidden: false, visibilityState: 'visible', documentElement: { dataset: {}, style: { setProperty() {} }, getAttribute: () => null },
      getElementById: () => element(), querySelector: () => null, querySelectorAll: () => [], createElement: () => element() },
    console, setTimeout, clearTimeout, performance: { now: () => 0 },
  };
  const runtime = vm.runInNewContext(
    source.replace('  init();', '').replace(
      "'use strict';",
      "'use strict';apiFetch=async()=>({ok:true});showToast=()=>{};renderMarkdown=(text)=>`<p>${escapeHtml(text)}</p>`;enhanceRichContent=()=>{};"
    ),
    ctx
  );
  Object.assign(ctx, runtime);
  return ctx;
}

function makeMsg(overrides = {}) {
  return {
    id: 9001, role: 'assistant', engine: 'codex', model: 'test-model',
    status: 'streaming', created_at: Date.now() / 1000, content: '', thinking: '',
    tool_events: [], stage_metrics: {}, ...overrides,
  };
}

function main() {
  const rt = boot();

  // 1. 统一格式化函数：0~59 秒严格输出「思考中，已 N 秒」，且带等宽 time 节点。
  assert.equal(rt.formatThinkingWaitingText(0), '思考中，已 0 秒');
  assert.equal(rt.formatThinkingWaitingText(999), '思考中，已 0 秒');
  assert.equal(rt.formatThinkingWaitingText(1000), '思考中，已 1 秒');
  assert.equal(rt.formatThinkingWaitingText(5000), '思考中，已 5 秒');
  assert.equal(rt.formatThinkingWaitingText(12000), '思考中，已 12 秒');
  assert.equal(rt.formatThinkingWaitingText(59000), '思考中，已 59 秒');
  const waitingHtml = rt.formatThinkingWaitingHtml(5000);
  assert.match(waitingHtml, /思考中，已 <time class="pulse-wait-sec"[^>]*>5<\/time> 秒/);

  // 2. 运行中无正文：thinkingSummary / computeLiveStatusModel 默认展示秒表文案，不再长期停留连接中。
  const msg = makeMsg({ _liveElapsedMs: 5000, stage_metrics: { current_phase: 'connecting' } });
  const sm = rt.ensureStageMetrics(msg);
  const parsed = rt.extractInlineThink('', '');
  const summary = rt.thinkingSummary(msg, sm, parsed);
  assert.match(summary, /思考中，已 5 秒/);
  assert.doesNotMatch(summary, /正在连接|连接中|等待模型首字/);

  const model = rt.computeLiveStatusModel(msg, sm, parsed, '', 0);
  assert.equal(model.tone, 'wait');
  assert.equal(model.label, '思考中，已 5 秒');
  assert.equal(model.thinkingWait, true);

  const dispatched = makeMsg({ _liveElapsedMs: 5000, _promptDispatched: true });
  const dispatchedSummary = rt.thinkingSummary(dispatched, rt.ensureStageMetrics(dispatched), parsed);
  assert.match(dispatchedSummary, /思考中，已 5 秒/);
  assert.doesNotMatch(dispatchedSummary, /等待模型首字/);
  const phaseAnswer = makeMsg({ _liveElapsedMs: 12000, stage_metrics: { current_phase: 'answer' } });
  assert.match(rt.thinkingSummary(phaseAnswer, rt.ensureStageMetrics(phaseAnswer), parsed), /思考中，已 12 秒/);
  assert.equal(rt.computeLiveStatusModel(phaseAnswer, rt.ensureStageMetrics(phaseAnswer), parsed, '', 0).label, '思考中，已 12 秒');

  // 3. 运行中无正文卡片渲染 pulse-wait「思考中，已 5 秒」，且含等宽秒数节点。
  rt.state.messages = [msg];
  const html = rt.renderCard(msg, 0);
  assert.match(html, /class="pulse-wait"/);
  assert.match(html, /思考中，已 <time class="pulse-wait-sec"[^>]*>5<\/time> 秒/);
  assert.doesNotMatch(html, /正在连接…|连接中|已发送 · 等待模型首字/);

  // 4. 秒表推进 1s -> 5s -> 12s：心跳只原地更新秒数节点文本，不重建等待条。
  const waitSec = { textContent: '0', classList: { contains: name => name === 'pulse-wait-sec' } };
  const article = {
    querySelector(selector) { return selector === '.pulse-wait-sec' ? waitSec : null; },
    querySelectorAll() { return []; },
  };
  for (const [elapsedMs, expected] of [[1000, '1'], [5000, '5'], [12000, '12']]) {
    rt.updateThinkingWaitingClocks(article, elapsedMs);
    assert.equal(waitSec.textContent, expected, `秒表应更新为 ${expected}`);
  }
  // 带思考轨迹的等待文案同样按秒刷新前缀，保留后续摘要。
  const liveLabel = { textContent: '思考中，已 0 秒 · 核对接口' };
  const labelArticle = {
    querySelector(selector) { return selector === '[data-live-thinking-wait="1"] .turn-live-label' ? liveLabel : null; },
    querySelectorAll() { return []; },
  };
  rt.updateThinkingWaitingClocks(labelArticle, 12000);
  assert.equal(liveLabel.textContent, '思考中，已 12 秒 · 核对接口');

  // 5. 出现非空正文后首字等待条立即消失，交由原有实时工具/状态栏接管。
  const bodyText = '正式回复内容。'.repeat(100);
  const bodyMsg = makeMsg({ id: 9002, content: bodyText, created_at: Date.now() / 1000 });
  rt.state.messages = [bodyMsg];
  const bodyHtml = rt.renderCard(bodyMsg, 0);
  assert.doesNotMatch(bodyHtml, /class="pulse-wait"/, '正文出现后等待条必须消失');
  assert.match(bodyHtml, /class="turn-live-bar/);

  const directSlot = rt.renderLiveStatusSlot(bodyMsg, rt.ensureStageMetrics(bodyMsg),
    rt.extractInlineThink(bodyText, ''), bodyText, 0, '', 'Codex', '', '1s', null);
  assert.doesNotMatch(directSlot, /class="pulse-wait"/);
  assert.match(directSlot, /class="turn-live-bar/);

  // 6. 工具运行中优先展示原有工具状态栏，不被首字等待条覆盖。
  const toolMsg = makeMsg({
    id: 9003,
    tool_events: [{ id: 't1', title: 'read_file', status: 'running', detail: JSON.stringify({ Path: '/a/b.js' }) }],
  });
  rt.state.messages = [toolMsg];
  const toolHtml = rt.renderCard(toolMsg, 0);
  assert.doesNotMatch(toolHtml, /class="pulse-wait"/);
  assert.match(toolHtml, /class="turn-live-bar is-tool"/);

  // 7. 侧栏胶囊与底栏阶段文案：connecting 阶段自然显示「思考中」而非「连接中」。
  const shellSource = fs.readFileSync(path.join(root, 'static/src/10_shell_threads.js'), 'utf8');
  assert.match(shellSource, /connecting:'思考中'/);
  assert.doesNotMatch(shellSource, /connecting:'连接中'/);
  assert.match(shellSource, /updateThinkingWaitingClocks\(article, elapsedMs\)/);
  assert.match(shellSource, /ticker=setInterval\(tick,1000\)/);

  // 8. CSS 使用 tabular-nums 等宽数字防按秒抖动，去掉固定占位宽避免「已」与秒数间出现大段空白，并隐藏空操作栏。
  const css = fs.readFileSync(path.join(root, 'static/app.css'), 'utf8');
  assert.match(css, /\.pulse-wait\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
  assert.match(css, /\.pulse-wait time,\s*\.pulse-wait-sec\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
  assert.match(css, /\.pulse-wait\s*\{[^}]*min-width:\s*0/);
  assert.doesNotMatch(css, /\.pulse-wait-sec\s*\{[^}]*min-width:\s*3ch/, '秒数节点不再设 3ch 固定最小宽度，避免一位数前裂出大段空白');
  assert.match(css, /\.turn-actions:empty\s*\{[^}]*display:\s*none/);

  console.log('思考中已 xx 秒等待提示测试全部通过');
}

main();
