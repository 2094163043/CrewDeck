'use strict';
// 阶段三 Dots 额度保护 UI + 阶段六右侧工作台观察窗 Dock 契约测试。
// 纯 Node VM 沙箱：直接读取真实前端源码，验证 Dots 表单/提交/状态与 Dock/WS/原生通知接线。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const shellPath = path.join(root, 'static', 'src', '10_shell_threads.js');
const livePath = path.join(root, 'static', 'src', '50_live_sessions.js');
const shellSource = fs.readFileSync(shellPath, 'utf8');
const liveSource = fs.readFileSync(livePath, 'utf8');

function skipQuoted(src, index, quote) {
  let i = index + 1;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === quote) return i + 1;
    i += 1;
  }
  return i;
}

function skipLineComment(src, index) {
  const end = src.indexOf('\n', index + 2);
  return end < 0 ? src.length : end + 1;
}

function skipBlockComment(src, index) {
  const end = src.indexOf('*/', index + 2);
  return end < 0 ? src.length : end + 2;
}

function skipTemplate(src, index) {
  let i = index + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '`') return i + 1;
    if (ch === '$' && src[i + 1] === '{') {
      i = skipBalancedBrace(src, i + 2);
      continue;
    }
    i += 1;
  }
  return i;
}

// 从 `{` 之后开始扫描，返回匹配闭括号后的下标。
function skipBalancedBrace(src, index) {
  let depth = 1;
  let i = index;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '"' || ch === "'") { i = skipQuoted(src, i, ch); continue; }
    if (ch === '`') { i = skipTemplate(src, i); continue; }
    if (ch === '/' && next === '/') { i = skipLineComment(src, i); continue; }
    if (ch === '/' && next === '*') { i = skipBlockComment(src, i); continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  throw new Error('未能匹配函数花括号');
}

function extractFunction(source, name) {
  const signature = `function ${name}(`;
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `源码中未找到函数 ${name}`);
  const actualStart = source.slice(Math.max(0, start - 6), start) === 'async ' ? start - 6 : start;
  let i = source.indexOf('(', start + signature.length - 1);
  let depth = 0;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) { i += 1; break; }
    }
  }
  const brace = source.indexOf('{', i);
  assert.ok(brace >= 0, `函数 ${name} 缺少函数体`);
  const end = skipBalancedBrace(source, brace + 1);
  return source.slice(actualStart, end);
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function createDotsSandbox() {
  const extracted = [
    'createDotsDraft',
    'formatDotsSchedule',
    'formatDotsEngineAccount',
    'dotsStatusVisual',
    'renderDotsFormHtml',
    'renderDotsRunsHtml',
    'renderDotsListHtml',
    'syncDotsDraftInputs',
    'saveDotsDraft'
  ].map((name) => extractFunction(shellSource, name)).join('\n');

  const calls = [];
  const toasts = [];
  const state = {
    workspaceDir: '/tmp/ws-default',
    workspaces: [{ name: '默认工作区', path: '/tmp/ws-default' }],
    selectedEngine: 'agy',
    selectedModel: '',
    engineAccounts: {},
    dotsFormOpen: true,
    dotsDraft: null,
    dotsRunsMap: {},
    dotsTasks: [],
    dotsSummary: { enabled: 1 },
    dotsLoading: false,
    dotsConfirmDeleteId: ''
  };

  const ctx = {
    state,
    console,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Math,
    Date,
    Set,
    Map,
    Promise,
    encodeURIComponent,
    decodeURIComponent,
    escapeHtml,
    DOTS_SCHED_META: {
      interval: { label: '固定间隔', placeholder: '60m', defaultExpr: '60m', quick: ['15m', '60m'] },
      daily: { label: '每日定时', placeholder: '09:00', defaultExpr: '09:00', quick: ['09:00'] },
      cron: { label: '定时表达式', placeholder: '5 段 Cron', defaultExpr: '0 */2 * * *', quick: ['0 */2 * * *'] },
      once: { label: '单次延时', placeholder: '+15m', defaultExpr: '+15m', quick: ['+15m'] }
    },
    restoreCliChoice: (engine) => ({ engine: engine || 'agy' }),
    isLegacyProvider: () => false,
    legacyCliTarget: () => null,
    engineGroup: () => ({ active: 'default', items: [] }),
    nativeCliEngines: () => [],
    cleanEngineTitle: (id) => String(id || ''),
    normWsPath: (value) => String(value || '').trim().replace(/\/+$/, ''),
    workspaceLabelForPath: (value) => String(value || ''),
    basenamePath: (value) => String(value || '').split('/').filter(Boolean).pop() || '',
    workspaceDisplayName: (value) => String(value || ''),
    fmtDuration: (ms) => `${Number(ms) || 0}ms`,
    fmtFullTime: (ts) => `T${Number(ts) || 0}`,
    showToast: (message) => { toasts.push(String(message)); },
    document: {
      querySelector: () => null,
      querySelectorAll: () => []
    },
    apiFetch: async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      return { summary: { enabled: 1 } };
    },
    loadDotsTasks: async () => {}
  };
  vm.runInNewContext(
    `let dotsSaving = false;\nconst dotsRunNowBusy = new Set();\n${extracted}\nObject.assign(globalThis, {
      createDotsDraft, dotsStatusVisual, renderDotsFormHtml, renderDotsRunsHtml,
      renderDotsListHtml, syncDotsDraftInputs, saveDotsDraft
    });`,
    ctx,
    { filename: 'dots_sandbox.js' }
  );
  return { ctx, state, calls, toasts };
}

function loadBrowserSyncSandbox() {
  const fnSource = extractFunction(liveSource, 'syncBrowserPreviewToThread');
  const events = [];
  const loaded = [];
  let closed = 0;
  let dockState = { mode: 'overview' };
  const api = {
    state: { threads: {} },
    hasActivity: (tid) => Boolean(api.state.threads[tid]),
    loadThread: (tid) => { loaded.push(tid); return Promise.resolve(null); },
    closeLightbox: () => { closed += 1; }
  };
  const window = {
    TailAIBrowserPreview: { ...api, state: api.state, hasActivity: api.hasActivity, loadThread: api.loadThread, closeLightbox: api.closeLightbox },
    TailAIRightDock: { getState: () => dockState },
    dispatchEvent: (event) => { events.push(event.detail && event.detail.threadId); }
  };
  const ctx = {
    window,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    Promise,
    String,
    Boolean
  };
  vm.runInNewContext(`${fnSource}\nObject.assign(globalThis, { syncBrowserPreviewToThread });`, ctx, { filename: 'browser_sync_sandbox.js' });
  return {
    sync: ctx.syncBrowserPreviewToThread,
    loaded,
    events,
    api,
    setDockMode: (mode) => { dockState = { mode }; },
    getClosed: () => closed
  };
}

const cases = [];
function test(name, fn) { cases.push([name, fn]); }

test('Dots 表单：默认 90、留空关闭、自定义数值与防缩放提示完整渲染', () => {
  const { ctx, state } = createDotsSandbox();
  const draft = ctx.createDotsDraft();
  assert.equal(draft.quota_guard_pct, 90, '新建草稿默认额度保护阈值应为 90');
  assert.equal(ctx.createDotsDraft({ quota_guard_pct: '' }).quota_guard_pct, '', '编辑关闭态草稿应保留空串');
  assert.equal(ctx.createDotsDraft({ quota_guard_pct: 85 }).quota_guard_pct, 85);

  state.dotsFormOpen = true;
  state.dotsDraft = ctx.createDotsDraft();
  const html = ctx.renderDotsFormHtml();
  assert.match(html, /额度保护阈值/);
  assert.match(html, /id="dotsQuotaGuardInp"[^>]*placeholder="默认 90，留空关闭"/);
  // 四个输入框统一使用 .clean-input 服从全局智能分端字号，不再写死内联 16px。
  assert.match(html, /id="dotsQuotaGuardInp"[^>]*class="clean-input mono"/);
  assert.doesNotMatch(html, /id="dotsQuotaGuardInp"[^>]*font-size:16px/);
  assert.match(html, /id="dotsTitleInp"[^>]*class="clean-input"/);
  assert.doesNotMatch(html, /id="dotsTitleInp"[^>]*font-size:16px/);
  assert.match(html, /id="dotsGoalInp"[^>]*class="clean-input"/);
  assert.doesNotMatch(html, /id="dotsGoalInp"[^>]*font-size:16px/);
  assert.match(html, /id="dotsSchedExprInp"[^>]*class="clean-input mono"/);
  assert.doesNotMatch(html, /id="dotsSchedExprInp"[^>]*font-size:16px/);
  assert.match(html, /id="dotsQuotaGuardInp"[^>]*value="90"/);
  assert.match(html, /min="1"/);
  assert.match(html, /max="100"/);
  assert.match(html, /留空或填 0 关闭额度保护/);

  state.dotsDraft = ctx.createDotsDraft({ quota_guard_pct: '' });
  const blankHtml = ctx.renderDotsFormHtml();
  assert.match(blankHtml, /id="dotsQuotaGuardInp"[^>]*value=""/, '关闭额度保护时输入框应为空');

  state.dotsDraft = ctx.createDotsDraft({ quota_guard_pct: 78 });
  assert.match(ctx.renderDotsFormHtml(), /id="dotsQuotaGuardInp"[^>]*value="78"/);
});

test('Dots 提交：默认 90 / 留空或 0 提交 null / 自定义整数校验并提交数字', async () => {
  const { ctx, state, calls, toasts } = createDotsSandbox();
  const save = async (quotaValue) => {
    calls.length = 0;
    state.dotsFormOpen = true;
    state.dotsDraft = ctx.createDotsDraft({
      title: '额度保护巡检',
      goal_prompt: '检查服务状态',
      schedule_expr: '30m',
      quota_guard_pct: quotaValue
    });
    await ctx.saveDotsDraft();
  };

  await save(90);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.quota_guard_pct, 90, '默认草稿应提交 90');
  assert.equal(calls[0].method, 'POST');

  await save('');
  assert.equal(calls[0].body.quota_guard_pct, null, '留空应提交 null 关闭');

  await save(0);
  assert.equal(calls[0].body.quota_guard_pct, null, '0 应提交 null 关闭');

  await save('0');
  assert.equal(calls[0].body.quota_guard_pct, null, '字符串 0 也应提交 null 关闭');

  await save('85');
  assert.equal(calls[0].body.quota_guard_pct, 85, '自定义合法整数应提交数字 85');

  toasts.length = 0;
  await save('120');
  assert.equal(calls.length, 0, '越界阈值应阻止提交');
  assert.ok(toasts.some((text) => text.includes('1–100')), '越界阈值应给出可读提示');

  toasts.length = 0;
  await save('-5');
  assert.equal(calls.length, 0, '负数阈值应阻止提交');
  assert.ok(toasts.some((text) => text.includes('1–100')));
});

test('Dots 状态与运行历史：skipped_near_limit 展示温和「额度已暂缓」与跳过原因，不用错误红', () => {
  const { ctx, state } = createDotsSandbox();
  const vis = ctx.dotsStatusVisual({ enabled: true, last_status: 'skipped_near_limit' }, false);
  assert.equal(vis.cls, 'is-skipped_near_limit');
  assert.equal(vis.label, '额度已暂缓');
  assert.match(vis.badgeStyle, /var\(--warn\)/);
  assert.doesNotMatch(vis.badgeStyle, /var\(--err\)/);

  const runVis = ctx.dotsStatusVisual({ status: 'skipped_near_limit' }, true);
  assert.equal(runVis.label, '额度已暂缓');
  assert.doesNotMatch(runVis.badgeStyle, /var\(--err\)/);

  state.dotsRunsMap = {
    task1: {
      open: true,
      items: [{
        status: 'skipped_near_limit',
        outcome: 'skipped_near_limit',
        trigger_kind: 'scheduled',
        started_at: 1730000000,
        duration_ms: 0,
        summary: '当前账号额度使用率 95% ≥90%，已暂缓本轮执行',
        skip_reason: '当前账号额度使用率 95% ≥90%，已暂缓本轮执行'
      }, {
        status: 'skipped_near_limit',
        trigger_kind: 'manual',
        started_at: 1730000100,
        summary: '',
        skip_reason: '所选账号额度已达保护阈值，暂缓跳过'
      }]
    }
  };
  const runsHtml = ctx.renderDotsRunsHtml('task1');
  assert.match(runsHtml, /额度已暂缓/);
  assert.match(runsHtml, /≥90%/);
  assert.match(runsHtml, /已暂缓本轮执行/);
  assert.match(runsHtml, /所选账号额度已达保护阈值，暂缓跳过/);
  assert.doesNotMatch(runsHtml, /var\(--err\)/);

  state.dotsTasks = [{
    id: 'task1',
    enabled: true,
    title: '额度保护巡检',
    schedule_kind: 'interval',
    schedule_expr: '30m',
    workspace_dir: '/tmp/ws-default',
    engine: 'agy',
    account_id: 'default',
    permission_mode: 'delegate',
    last_status: 'skipped_near_limit',
    last_summary: ''
  }];
  const listHtml = ctx.renderDotsListHtml();
  assert.match(listHtml, /额度已暂缓/);
  assert.match(listHtml, /额度接近保护阈值，已暂缓本轮运行/);
  assert.doesNotMatch(listHtml, /var\(--err\)/);
});

test('右侧 Dock：包含 browser「观察窗」Tab，挂载/加载观察窗并支持空态与活动点', () => {
  assert.match(shellSource, /\['browser',\s*'观察窗'\]/, 'Dock 页签应包含 browser 观察窗');
  assert.match(shellSource, /mode === 'browser'/);
  assert.match(shellSource, /window\.TailAIBrowserPreview/);
  assert.match(shellSource, /api\.mount\(mountEl,\s*tid\)/);
  assert.match(shellSource, /api\.loadThread\(tid\)/);
  assert.match(shellSource, /rightDockBrowserPane/);
  assert.match(shellSource, /rightDockBrowserMount/);
  assert.match(shellSource, /data-has-activity/);
  assert.match(shellSource, /暂无浏览器观察画面/);
  assert.match(shellSource, /api\.onUpdate\(/);
  // 原有 three-mode 行为保持：切换 files/subagent/browser 时仍清理旧抽屉/遮罩。
  assert.match(shellSource, /closeRightDockFileSurface\(\)/);
  assert.match(shellSource, /closeSubagent\(\)/);
});

test('50_live_sessions：WS 分发 browser_preview_update、会话切换联动与 slot_redirect 兼容', () => {
  assert.match(liveSource, /if \(msg\.type === 'browser_preview_update'\)\s*\{/);
  assert.match(liveSource, /window\.TailAIBrowserPreview\?\.handleWsEvent\?\.\(msg\)/);
  const browserBranch = liveSource.slice(
    liveSource.indexOf("if (msg.type === 'browser_preview_update')"),
    liveSource.indexOf("if(msg.type==='slot_redirect'")
  );
  assert.match(browserBranch, /return;/);
  assert.match(liveSource, /if\(msg\.type==='slot_redirect' && msg\.thread_id===state\.activeThreadId\)\{\s*retryDelays\.threadWs=120;\s*connectThreadWs\(tid\);\s*return;\s*\}/);

  const loadThreadBody = extractFunction(liveSource, 'loadThread');
  assert.match(loadThreadBody, /syncBrowserPreviewToThread\(state\.activeThreadId\)/);
  const freshBody = extractFunction(liveSource, 'startFreshCanvas');
  assert.match(freshBody, /syncBrowserPreviewToThread\(''\)/);

  const sandbox = loadBrowserSyncSandbox();
  // 未开启观察窗且无缓存：不额外请求网络。
  sandbox.sync('t1');
  assert.deepEqual(sandbox.loaded, []);
  assert.equal(sandbox.events.at(-1), 't1');
  // 观察窗激活：切换会话时联动加载新线程。
  sandbox.setDockMode('browser');
  sandbox.sync('t2');
  assert.deepEqual(sandbox.loaded, ['t2']);
  // 有缓存线程：切回时同样刷新。
  sandbox.setDockMode('overview');
  sandbox.api.state.threads.t3 = { latest: { snapshot_id: 's1' } };
  sandbox.sync('t3');
  assert.deepEqual(sandbox.loaded, ['t2', 't3']);
  // 回到空白画布：只清理展示态，不删除服务端数据。
  sandbox.sync(null);
  assert.equal(sandbox.getClosed(), 1);
  assert.equal(sandbox.events.at(-1), '');
});

test('50_live_sessions：turn_done 安全可选调用原生通知桥接，无对象零报错', () => {
  const nativeCalls = liveSource.match(/window\.TailAINativeBridge\?\.notifyNativeWorkEvent\?\.\(/g) || [];
  assert.ok(nativeCalls.length >= 3, 'thread turn_done、PC turn_done 与列表完成处均应接入原生通知');
  assert.ok((liveSource.match(/kind: 'turn_done'/g) || []).length >= 3, '通知 payload kind 应为 turn_done');
  assert.match(liveSource, /threadId:\s*tid/);
  assert.match(liveSource, /threadId:\s*sid/);
  assert.match(liveSource, /id:\s*`turn-done:/);

  // 直接验证可选链在无原生桥对象时不会抛错。
  const ctx = { window: {} };
  vm.runInNewContext(
    `window.TailAINativeBridge?.notifyNativeWorkEvent?.({ kind: 'turn_done', threadId: 't1', title: 'x', body: 'y', id: 'z' });`,
    ctx
  );
});

async function main() {
  let failed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log('PASS ' + name);
    } catch (err) {
      failed += 1;
      console.error('FAIL ' + name);
      console.error(err && err.stack ? err.stack : err);
    }
  }
  if (failed) {
    console.error(failed + ' test(s) failed');
    process.exit(1);
  }
  console.log('All ' + cases.length + ' dots and dock UI tests passed.');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
