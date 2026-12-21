'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const read = name => fs.readFileSync(require.resolve('../static/' + name), 'utf8');
const html = read('index.html');
const css = read('app.css');
const app = read('app.js');

// 1. 静态 HTML / CSS 与零阻塞弹窗契约核验
function checkStaticAndCss() {
  assert.match(html, /metaThemeColor/);
  assert.match(html, /__tailaiBootstrapPreload/);
  assert.match(html, /static\/app\.js\?v=/);
  // 严禁残留原生 alert / prompt 调用（业务删除确认使用 window.confirm 属于既有交互）
  const stripped = app.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, '');
  assert.doesNotMatch(stripped, /\b(?:window\.)?(?:alert|prompt)\s*\(/);

  // 模式胶囊底色规则必须位于 .composer-bar .pill-trigger 之后
  const baseIdx = css.search(/\.composer-bar \.pill-trigger\s*\{[^}]*background:transparent/);
  const planIdx = css.lastIndexOf('.composer-bar .pill-trigger.is-plan-mode');
  const delIdx = css.lastIndexOf('.composer-bar .pill-trigger.is-delegate-mode');
  assert.ok(baseIdx > 0 && planIdx > baseIdx && delIdx > baseIdx, '模式胶囊底色样式顺序错误');

  // Toast 层级高于内联批注浮层
  const toastZ = Number(css.match(/\.ux-toast\s*\{[^}]*z-index:\s*(\d+)/)?.[1] || 0);
  const quoteZ = Number(css.match(/#inlineQuotePopover\s*\{[^}]*z-index:\s*(\d+)/)?.[1] || 0);
  assert.ok(toastZ > quoteZ, `Toast z-index(${toastZ}) 应高于批注浮层(${quoteZ})`);

  // 拉取本机防双转圈、苹果触屏 16px 隔离、补齐缺失组件类
  assert.match(css, /\.pc-pull-btn\.is-busy::after[^{]*\{[^}]*display:\s*none/);
  assert.match(css, /:root\.is-apple-touch[\s\S]{0,600}?font-size:\s*16px\s*!important/);
  assert.match(css, /@media\s*\(pointer:\s*coarse\)[\s\S]*?:root:not\(\.is-apple-touch\)[\s\S]*?font-size:\s*13\.5px\s*!important/);
  for (const cls of ['.turn-input-receipt', '.msg-interrupted', '.md-prose', '.mini-seg.is-radio-pill', '.diff-filter-row', '.usage-bill-details']) {
    assert.ok(css.includes(cls), 'app.css 缺少样式 ' + cls);
  }
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length);
}

// 2. 流式遥测更新不击穿 updateCard 增量快速路径，且 turn_update 不调用全量 syncControlsUI
function checkStreamingFastPath() {
  let fullSyncCalls = 0, meterCalls = 0, scheduled = 0;
  const sockets = [];
  const env = {
    navigator: {}, window: {}, location: { protocol: 'https:', host: 'local.test' },
    localStorage: { getItem: () => null },
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], documentElement: { dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } }, addEventListener() {} },
    performance: { now: () => 100 },
    WebSocket: class { constructor(url) { this.url = url; sockets.push(this); } close() {} },
    setTimeout: fn => { return fn; }, clearTimeout() {}
  };
  vm.runInNewContext(app.replace('  init();', `
    syncControlsUI = () => { fullSyncCalls++; };
    syncStreamingMeters = () => { meterCalls++; };
    scheduleTurn = () => { scheduled++; };
    Object.assign(globalThis, { state, connectThreadWs, streamCardMeta, renderDiffView, branchHistory, extractInlineThink });
  `), Object.assign(env, { fullSyncCalls: 0, meterCalls: 0, scheduled: 0 }));

  // 验证 streamCardMeta 忽略纯遥测/token 变化、感知正文/思考/工具变化
  const baseMsg = { id: 10, role: 'assistant', engine: 'codex', model: 'gpt-6.2-astra', status: 'streaming', content: '段落一\n\n', thinking: '思路', tool_events: [{ name: 'read_file', status: 'done', output: 'ok' }], output_tokens: 10, stage_metrics: { total_tokens: 10 } };
  const sig1 = env.streamCardMeta(baseMsg, env.extractInlineThink(baseMsg.content, baseMsg.thinking), true, 0);
  baseMsg.output_tokens = 999;
  baseMsg.stage_metrics = { total_tokens: 999, estimated_body_tps: 42.1 };
  const sig2 = env.streamCardMeta(baseMsg, env.extractInlineThink(baseMsg.content, baseMsg.thinking), true, 0);
  assert.equal(sig1.fastMeta, sig2.fastMeta, '纯遥测字段变化不应击穿 streamCardMeta 快速签名');
  assert.equal(sig1.meta, sig2.meta, '纯遥测字段变化不应击穿 streamCardMeta 完整签名');
  baseMsg.tool_events = [...baseMsg.tool_events, { name: 'run_command', status: 'running', output: '' }];
  const sig3 = env.streamCardMeta(baseMsg, env.extractInlineThink(baseMsg.content, baseMsg.thinking), true, 0);
  assert.notEqual(sig1.toolSig, sig3.toolSig, '工具事件新增必须使 streamCardMeta 工具签名变更');

  // 验证 WS turn_update（含稀疏字段省略与 turn_heartbeat）走 syncStreamingMeters 而非全量 syncControlsUI
  let syncCalls = 0, mCalls = 0, schedCalls = 0;
  const wsEnv = {
    navigator: {}, window: {}, location: { protocol: 'https:', host: 'local.test' },
    localStorage: { getItem: () => null },
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], documentElement: { dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false } }, addEventListener() {} },
    performance: { now: () => 100 },
    WebSocket: class { constructor(url) { this.url = url; this.closed = false; sockets.push(this); } close() { this.closed = true; } },
    setTimeout: fn => fn, clearTimeout() {},
    onSync() { syncCalls++; }, onMeter() { mCalls++; }, onSched() { schedCalls++; }
  };
  vm.runInNewContext(app.replace('  init();', `
    syncControlsUI = onSync; syncStreamingMeters = onMeter; scheduleTurn = onSched;
    Object.assign(globalThis, { state, connectThreadWs });
  `), wsEnv);
  wsEnv.state.activeThreadId = 't1';
  const msg = { id: 42, role: 'assistant', status: 'streaming', content: 'A', thinking: 'T', tool_events: [{ name: 'x' }] };
  wsEnv.state.messages = [msg];
  wsEnv.connectThreadWs('t1');
  const ws = sockets.at(-1);
  // 稀疏更新：仅传 content 与 telemetry，不传 thinking/tool_events
  ws.onmessage({ data: JSON.stringify({ type: 'turn_update', thread_id: 't1', message_id: 42, content: 'AB', telemetry: { output_tokens: 55 } }) });
  assert.equal(msg.content, 'AB');
  assert.equal(msg.thinking, 'T');
  assert.equal(msg.tool_events.length, 1);
  assert.equal(msg.output_tokens, 55);
  assert.equal(syncCalls, 0, 'turn_update 不应调用全量 syncControlsUI');
  assert.equal(mCalls, 1);
  assert.equal(schedCalls, 1);
  // 心跳帧：仅更新遥测
  ws.onmessage({ data: JSON.stringify({ type: 'turn_heartbeat', thread_id: 't1', message_id: 42, telemetry: { output_tokens: 60 } }) });
  assert.equal(msg.output_tokens, 60);
  assert.equal(syncCalls, 0);
  assert.equal(mCalls, 2);
}

// 3. 验证 bootstrap 预拉取复用 & PTY 非授权关闭免刷新 & Diff/分支渲染
async function checkBootstrapPtyAndViews() {
  let apiCalls = [];
  const preloadPayload = { engines: [{ id: 'codex', name: 'Codex', logged_in: true }], threads: [], workspaces: [], exits: [] };
  const nodes = {};
  const node = id => (nodes[id] ??= {
    id: String(id), hidden: true, style: { setProperty() {}, removeProperty() {} }, dataset: {},
    innerHTML: '', textContent: '', value: '', title: '', scrollHeight: 0, scrollTop: 0, clientHeight: 0,
    children: [], childNodes: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    querySelector: () => null, querySelectorAll: () => [],
    setAttribute() {}, getAttribute: () => null, removeAttribute() {}, hasAttribute: () => false,
    addEventListener() {}, removeEventListener() {}, remove() {}, appendChild() {}, insertBefore() {},
    replaceChildren() {}, focus() {}, blur() {}, getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 })
  });
  const env = {
    navigator: {}, location: { protocol: 'https:', host: 'local.test', hash: '' },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: fn => fn, clearTimeout() {},
    document: { getElementById: node,
      documentElement: { dataset: {}, getAttribute: () => null, setAttribute() {}, removeAttribute() {},
        classList: { contains: () => false, add() {}, remove() {}, toggle() {} }, style: { setProperty() {}, removeProperty() {} } },
      querySelector: () => null, querySelectorAll: () => [], addEventListener() {} },
    window: { __tailaiBootstrapPreload: Promise.resolve({ ok: true, status: 200, json: async () => preloadPayload }) },
    recordCall: (url, opts) => { apiCalls.push([url, opts]); return Promise.resolve({ engines: [] }); }
  };
  vm.runInNewContext(app.replace('  init();', `
    apiFetch = recordCall;
    Object.assign(globalThis, { state, fetchBootstrapData, closePtyDrawer, renderDiffView, branchHistory });
  `), env);

  const boot = await env.fetchBootstrapData();
  assert.equal(boot.engines[0].id, 'codex');
  assert.equal(apiCalls.length, 0, '命中 <head> 预拉取后不应重复请求 /api/bootstrap');

  // 非授权 PTY 关闭不发 /api/engines/refresh
  env.state.ptyNeedsRefresh = false;
  await env.closePtyDrawer();
  assert.equal(apiCalls.length, 0, '普通终端关闭不应刷新全部引擎');
  // 授权 PTY 关闭则静默刷新（同时可能顺带刷新用量摘要，这里只核验引擎刷新调用）
  env.state.ptyNeedsRefresh = true;
  await env.closePtyDrawer();
  const engineRefreshCalls = apiCalls.filter(([url]) => url === '/api/engines/refresh');
  assert.equal(engineRefreshCalls.length, 1);
  assert.equal(engineRefreshCalls[0][0], '/api/engines/refresh');
  assert.equal(engineRefreshCalls[0][1].silent, true);

  // Diff 视图按钮与搜索框均具备样式类
  const diffHtml = env.renderDiffView({ branch: 'main', repo_root: '/r', files: [{ path: 'a.js', status: 'M' }], diff: 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-a\n+b\n' });
  assert.match(diffHtml, /class="soft-btn is-sm" data-diff-open="1"/);
  assert.match(diffHtml, /class="clean-input diff-filter-inp" data-diff-filter/);

  // 分支助手回复支持 Markdown 渲染，用户消息转义 HTML
  env.branchHistory({thread: {id: 'branch', running: false}, messages: [{ id: 1, role: 'user', content: '<x>' }, { id: 2, role: 'assistant', content: '**加粗** `code`' }]});
  assert.match(nodes.branchLog.innerHTML, /&lt;x&gt;/);
  assert.match(nodes.branchLog.innerHTML, /class="md-prose"[^>]*data-prose-idx="1"[\s\S]*<strong>加粗<\/strong>[\s\S]*<code class="inline-code">code<\/code>/);
}

(async () => {
  checkStaticAndCss();
  checkStreamingFastPath();
  await checkBootstrapPtyAndViews();
  console.log('TailAI 前端提速与柔光视觉专项回归通过');
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
