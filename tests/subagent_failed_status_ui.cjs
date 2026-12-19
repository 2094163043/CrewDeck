'use strict';
// 子代理 status='failed' 状态兼容单元测试：仅在内存中拼接执行 static/src 源码并校验 static/app.css。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const sourceDir = path.join(root, 'static', 'src');
const cssPath = path.join(root, 'static', 'app.css');
// 与打包脚本一致按文件名排序拼接源码，不依赖或改动 static/app.js 构建产物。
const files = fs.readdirSync(sourceDir).filter(name => name.endsWith('.js')).sort();
const bundle = files.map(name => fs.readFileSync(path.join(sourceDir, name), 'utf8')).join('\n');
const css = fs.readFileSync(cssPath, 'utf8');

const noop = () => {};
const element = new Proxy({}, {
  get(target, key) {
    if (key === 'classList') return {toggle: noop, contains: () => false, add: noop, remove: noop};
    if (key === 'dataset') return {};
    if (key === 'style') return {setProperty: noop};
    if (key === 'children' || key === 'childNodes') return [];
    if (key === 'addEventListener' || key === 'removeEventListener') return noop;
    return element;
  },
  set() { return true; },
});
const document = new Proxy({}, {
  get(target, key) {
    if (key === 'documentElement') return element;
    if (key === 'readyState') return 'loading';
    if (key === 'querySelectorAll') return () => [];
    if (key === 'querySelector') return () => element;
    if (key === 'getElementById') return () => element;
    if (key === 'createElement' || key === 'createDocumentFragment') return () => element;
    if (key === 'addEventListener') return noop;
    return element;
  },
});
const storage = new Map();
const sandbox = {
  console,
  document,
  navigator: {userAgent: 'node', platform: 'Linux'},
  location: {protocol: 'http:', host: 'localhost', pathname: '/', search: '', hash: ''},
  history: {replaceState: noop, pushState: noop},
  localStorage: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
  },
  sessionStorage: {getItem: () => null, setItem: noop, removeItem: noop},
  setTimeout: () => 0,
  clearTimeout: noop,
  setInterval: () => 0,
  clearInterval: noop,
  requestAnimationFrame: () => 0,
  queueMicrotask: noop,
  cancelAnimationFrame: noop,
  fetch: async () => ({ok: true, status: 200, json: async () => ({}), headers: {get: () => null}}),
  performance: {now: () => 0},
  URL,
  URLSearchParams,
  TextEncoder,
  TextDecoder,
  AbortController,
  MutationObserver: class {observe() {} disconnect() {}},
  ResizeObserver: class {observe() {} disconnect() {}},
  WebSocket: class {close() {}},
  Event: class {},
  CustomEvent: class {},
  atob: value => Buffer.from(value, 'base64').toString('binary'),
  btoa: value => Buffer.from(value, 'binary').toString('base64'),
  crypto: require('node:crypto').webcrypto,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.addEventListener = noop;
sandbox.removeEventListener = noop;
sandbox.innerWidth = 1280;
sandbox.innerHeight = 800;
sandbox.matchMedia = () => ({matches: false, addEventListener: noop, removeEventListener: noop});
sandbox.getComputedStyle = () => ({getPropertyValue: () => ''});
sandbox.IntersectionObserver = class {observe() {} disconnect() {}};

const context = vm.createContext(sandbox);
const expose = `
globalThis.__subagentFailedStatusTest = {
  state,
  visualRunStatus,
  subagentFailureInfo,
  runStatus,
  subagentCards,
  renderSubagentBatch,
  renderSubagentDetail,
  streamCardMeta,
  mainMessageView,
};
`;
vm.runInContext(bundle.replace('  init();', expose), context, {filename: 'static/src/bundle.js'});
const ui = sandbox.__subagentFailedStatusTest;
assert.ok(ui && ui.state, '源码 bundle 必须可执行并暴露子代理测试接口');

const {
  state,
  visualRunStatus,
  subagentFailureInfo,
  runStatus,
  subagentCards,
  renderSubagentBatch,
  renderSubagentDetail,
  streamCardMeta,
  mainMessageView,
} = ui;
state.traceOpenOverrides = new Map();
state.messages = [];
state.engines = [{id: 'codex', name: 'Codex', models: ['test-model'], default_model: 'test-model'}];
state.exits = [];
state.thinkTranslations = new Map();
state.thinkTranslatePending = new Set();
state.compactingThreads = new Map();
state.compactEvents = [];

function makeRun(overrides = {}) {
  return {
    id: 'sa_failed_case',
    depth: 1,
    status: 'failed',
    harness: 'codex',
    harness_name: 'Codex',
    model: 'test-model',
    permission_mode: 'plan',
    task: '执行只读审查任务',
    duration_ms: 1500,
    tool_count: 2,
    activity_kind: 'stopped',
    activity_text: '最后一步：写入 illegal.txt',
    error_text: '',
    ...overrides,
  };
}

// a) status='failed'（含大小写与空白变体）+ 只读越权文案，含复合错误优先级检查。
const readonlyErrors = [
  '⚠ 只读越权写入告警：只读/plan 子代理运行期间检测到工作区写入或变更：illegal.txt；该只读运行已标记失败，请立即核查工作区。',
  '只读模式检测到 2 项越权写入，已阻止并发豁免',
  '只读子代理触发写工具 write_file，已终止运行',
  '工作区核验失败：白名单越界\n⚠ 只读越权写入告警：检测到工作区写入 illegal.txt',
  '子任务超时\n⚠ 只读越权写入告警：检测到工作区写入 src/connection.js',
];
for (const status of ['failed', 'FAILED', ' Failed ']) {
  for (const errorText of readonlyErrors) {
    const run = makeRun({status, error_text: errorText});
    assert.equal(visualRunStatus(run), 'failed', `visualRunStatus 应将 ${JSON.stringify(status)} 归一化为 failed`);
    const failure = subagentFailureInfo(run);
    assert.ok(failure, '只读越权失败必须返回 failure 对象');
    assert.equal(failure.code, 'readonly_violation');
    assert.equal(failure.label, '只读越权');
    assert.equal(failure.showDetail, true);
    assert.equal(runStatus(status, run), '失败 · 只读越权');
    assert.ok(!runStatus(status, run).includes('未知'));

    const cardHtml = subagentCards([run], new Map());
    assert.match(cardHtml, /class="subagent-card" data-status="failed"/);
    assert.match(cardHtml, /class="run-status" data-status="failed"[^>]*>失败 · 只读越权</);
    assert.match(cardHtml, /class="subagent-error-hint"/);
    assert.ok(!cardHtml.includes('未知'), '子代理卡片不得出现「未知」');
  }
}

// b) status='failed' 与 'error' + 普通错误/空错误保持一致且绝不返回「未知」。
const generalCases = [
  ['Permission denied: /workspace/private/report.txt', 'permission', '权限不足', true, '失败 · 权限不足'],
  ['子任务超时', 'timeout', '执行超时', false, '失败 · 执行超时'],
  ['模型接口返回异常负载', 'other', '', true, '失败'],
  ['', null, '', false, '失败'],
];
for (const [errorText, expectedCode, expectedLabel, expectedShowDetail, expectedBadge] of generalCases) {
  const failedRun = makeRun({status: 'failed', error_text: errorText});
  const errorRun = makeRun({status: 'error', error_text: errorText});
  assert.equal(runStatus('failed', failedRun), expectedBadge);
  assert.equal(runStatus('FAILED', failedRun), expectedBadge);
  assert.equal(runStatus('failed', failedRun), runStatus('error', errorRun));
  assert.ok(!runStatus('failed', failedRun).includes('未知'));

  const failedInfo = subagentFailureInfo(failedRun);
  const errorInfo = subagentFailureInfo(errorRun);
  assert.deepEqual(failedInfo, errorInfo, 'failed 与 error 的 failureInfo 必须完全一致');
  if (expectedCode === null) {
    assert.equal(failedInfo, null);
  } else {
    assert.equal(failedInfo.code, expectedCode);
    assert.equal(failedInfo.label, expectedLabel);
    assert.equal(failedInfo.showDetail, expectedShowDetail);
  }
}
assert.equal(runStatus('failed'), '失败');
assert.equal(runStatus('FAILED'), '失败');
assert.equal(runStatus('error'), '失败');

// c) renderSubagentBatch 对包含 status='failed' / 'FAILED' 的批次附加 has-error 类并默认展开。
const readonlyRun = makeRun({id: 'sa_ro', status: 'failed', error_text: readonlyErrors[0]});
const doneRun = makeRun({id: 'sa_done', status: 'done', error_text: '', activity_kind: 'done', activity_text: '已完成'});
const batchMsg = {id: 1, role: 'assistant', created_at: 1700000000, subagent_runs: [doneRun, readonlyRun]};
const batchHtml = renderSubagentBatch([doneRun, readonlyRun], 'm1', 0, new Map([[doneRun.id, 1], [readonlyRun.id, 2]]), batchMsg);
assert.match(batchHtml, /codex-subagent-group has-error/, '含 failed 的多卡批次必须附加 has-error 类');
assert.match(batchHtml, /\bopen\b/, '含 failed 的批次默认应展开');
assert.ok(!batchHtml.includes('未知'));

const singleUpperHtml = renderSubagentBatch(
  [makeRun({id: 'sa_ro_upper', status: 'FAILED', error_text: readonlyErrors[0]})],
  'm2',
  0,
  new Map([['sa_ro_upper', 1]]),
  batchMsg,
);
assert.match(singleUpperHtml, /codex-subagent-group has-error/, '含 FAILED 的单卡批次必须附加 has-error 类');
assert.ok(singleUpperHtml.includes('失败 · 只读越权'), '单卡批次摘要应显示失败分类');
assert.ok(!singleUpperHtml.includes('未知'));

const doneBatchHtml = renderSubagentBatch([doneRun], 'm3', 0, new Map([[doneRun.id, 1]]), batchMsg);
assert.doesNotMatch(doneBatchHtml, /has-error/, '纯 done 批次不得附加 has-error 类');

// d) renderSubagentDetail 对 status='failed' 与 'FAILED' 渲染一致的状态徽章、失败原因行、最后停留行与操作按钮。
for (const status of ['failed', 'FAILED']) {
  const detailRun = makeRun({
    id: 'sa_detail_ro',
    status,
    error_text: readonlyErrors[0],
    file_changes: [{path: 'illegal.txt', change_type: 'added', added_lines: 1, removed_lines: 0, can_revert: true, reverted: false}],
  });
  const detailHtml = renderSubagentDetail(detailRun);
  assert.match(detailHtml, /<dd class="subagent-meta-status" data-status="failed">失败 · 只读越权<\/dd>/);
  assert.match(detailHtml, /<div class="is-full is-error-meta"><dt>失败原因<\/dt><dd>.*只读越权写入告警.*<\/dd><\/div>/);
  assert.match(detailHtml, /<div class="is-full is-activity-meta"><dt>最后停留<\/dt><dd[^>]*>最后一步：写入 illegal\.txt<\/dd><\/div>/);
  assert.match(detailHtml, /<section class="subagent-error-card" role="alert"><h3>失败 · 只读越权<\/h3>/);
  assert.match(detailHtml, /class="msg-error/);
  assert.match(detailHtml, /data-revert-ask="illegal\.txt"/);
  assert.doesNotMatch(detailHtml, /subagent-live-bar/);
  assert.ok(!detailHtml.includes('未知'), '详情抽屉不得出现「未知」');
}

// 流式渲染签名也必须感知 failed 任务的 error_text 变化。
const baseMsg = {id: 'm_sig', role: 'assistant', engine: 'codex', status: 'done', content: 'ok', tool_events: [], subagent_runs: [makeRun({status: 'failed', error_text: '错误A'})]};
const nextMsg = {...baseMsg, subagent_runs: [makeRun({status: 'failed', error_text: '错误B'})]};
const sigA = streamCardMeta(baseMsg, {content: 'ok', thinking: ''}, true, 0, mainMessageView);
const sigB = streamCardMeta(nextMsg, {content: 'ok', thinking: ''}, true, 0, mainMessageView);
assert.notEqual(sigA.thinkSig, sigB.thinkSig, 'failed 状态的 error_text 变更必须触发 thinkSig 更新');

// e) static/app.css 必须为 subagent-card / run-status / subagent-meta-status / tool-status 补齐 [data-status="failed"] 红色错误态。
const errorStatusRules = css
  .split('\n')
  .filter(line => line.includes('[data-status="error"]'));
assert.ok(errorStatusRules.length >= 1, 'static/app.css 应存在 [data-status="error"] 样式规则');
for (const line of errorStatusRules) {
  assert.ok(line.includes('[data-status="failed"]'), `发现遗漏 [data-status="failed"] 的错误态 CSS 规则：${line}`);
}
const errToneLine = errorStatusRules.find(line => line.includes('--run-tone:var(--err)'));
assert.ok(errToneLine, 'static/app.css 应定义红色错误态变量 --run-tone:var(--err)');
for (const selector of ['.subagent-card', '.run-status', '.subagent-meta-status', '.tool-status']) {
  assert.ok(errToneLine.includes(selector), `红色错误态 CSS 规则必须覆盖 ${selector}`);
}

console.log('subagent_failed_status_ui.cjs 全部断言通过');
