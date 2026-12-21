"""用量与配额前端 SWR 体验回归测试。

校验点：
1. 修改的前端源文件通过 node --check 语法检查；
2. 日常切号/改渠道/改凭据走软失效：保留旧快照首帧与 localStorage，仅标脏并递增序号防旧在途写回；
3. 首屏空闲预热在 1500ms 后经 requestIdleCallback 静默拉取并落盘；
4. 后端 usage_quotas_refreshed WS 事件在弹窗可见时 600ms 防抖静默刷新；
5. 极端冷首开无缓存展示轻量骨架而非只有等待文案，且兼容 data.usage || data.analytics。
"""
from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
MODIFIED_SOURCES = [
    "static/src/30_usage_analytics.js",
    "static/src/40_settings_history.js",
    "static/src/70_pty_bootstrap.js",
    "static/src/90_events_init.js",
]


def _run(cmd: list[str], timeout: int = 60) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        cwd=ROOT,
        text=True,
        capture_output=True,
        timeout=timeout,
    )


def test_modified_js_sources_pass_node_check():
    for rel in MODIFIED_SOURCES:
        result = _run(["node", "--check", str(ROOT / rel)])
        assert result.returncode == 0, f"{rel} 语法检查失败：\n{result.stderr}"


def test_usage_analytics_source_contracts():
    state_src = (ROOT / "static/src/00_state_markdown.js").read_text(encoding="utf-8")
    usage_src = (ROOT / "static/src/30_usage_analytics.js").read_text(encoding="utf-8")
    live_src = (ROOT / "static/src/50_live_sessions.js").read_text(encoding="utf-8")
    events_src = (ROOT / "static/src/90_events_init.js").read_text(encoding="utf-8")

    # 1) 初始状态与本地快照恢复都必须显式标记统计过期；quotas_only 预热不得清脏。
    assert "usageAnalyticsStale: true" in state_src
    assert state_src.count("state.usageAnalyticsStale = true") >= 1
    assert "quotas_only === true" in usage_src
    assert "state.usageAnalyticsStale = true" in usage_src
    assert "state.usageAnalyticsStale" in usage_src[usage_src.index("async function openUsageSheet"):usage_src.index("async function refreshUsageAnalyticsOnly")]

    # 2) 多账号日用量匹配：严禁无条件 pool.length===1 串号，并兼容 default/__untracked__。
    match_body = usage_src[usage_src.index("function findUsageAccountRowInDay"):usage_src.index("function usageSeriesRowToUsage")]
    assert "if (multiAccount) return null;" in match_body
    assert "pool.length === 1 && isUntracked(rowId(pool[0]))" in match_body
    assert "__untracked__" in match_body
    assert "if (pool.length === 1) return pool[0];" not in match_body

    # 3) 30 天派生 7 天保留 reasoning_tokens/cost_known，且 today_tokens 校验末日等于今日键。
    assert "reasoning_tokens" in usage_src[usage_src.index("function deriveUsageBreakdown"):usage_src.index("function resolveCachedUsageAnalytics")]
    assert "if (item.cost_known === true) row.cost_known = true;" in usage_src
    resolve_body = usage_src[usage_src.index("function resolveCachedUsageAnalytics"):usage_src.index("let usageDaysAbort")]
    assert "normalizeUsageDayKey(lastDay?.date, todayKey) === todayKey" in resolve_body

    # 4) 日期键与全局栏时区跟随 state.timezone，跨端事件同步置脏并节流静默刷新。
    assert "usageTimezoneConfig" in usage_src and "Intl.DateTimeFormat" in usage_src
    assert "usageTimezoneOffsetLabel(nowMs)" in usage_src
    assert "function scheduleUsageAnalyticsRefresh" in usage_src
    assert "state.usageAnalyticsStale = true;" in live_src
    assert "scheduleUsageAnalyticsRefresh" in live_src
    assert "state.usageAnalyticsStale = true;" in events_src
    assert "scheduleUsageAnalyticsRefresh" in events_src


NODE_SWR_SCRIPT = r'''
'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = process.argv[2];
const SRC_FILES = [
  '00_state_markdown.js', '10_shell_threads.js', '20_messages_modes.js', '30_usage_analytics.js',
  '40_settings_history.js', '50_live_sessions.js', '60_composer_commands.js', '70_pty_bootstrap.js',
  '80_cowork_preview_board.js', '81_cowork_mcp_cli_cron.js', '82_native_client_bridge.js',
  '83_im_channels.js', '84_ux_palette_undo.js', '85_diff_annotations.js', '86_multi_chat_board.js',
  '90_events_init.js',
];
const SOURCE = "(() => {\n  'use strict';\n" + SRC_FILES.map(name =>
  fs.readFileSync(path.join(ROOT, 'static', 'src', name), 'utf8')).join('') + '})();\n';

const KEY = 'tailai:usage:v1';
const card = (updated_at) => ({engine: 'agy', logged_in: true, updated_at, plan: '快照' + updated_at,
  windows: [{window: '5h', used_pct: updated_at}]});
const summary = (q) => ({cache_schema_version: 2, analytics: {days: 7}, quotas: [q]});
const tick = () => new Promise(resolve => setImmediate(resolve));

function makeNode(id) {
  const attrs = {};
  return {
    id, hidden: false, disabled: false, open: false, value: '', innerHTML: '', outerHTML: '', textContent: '',
    dataset: {}, style: {setProperty() {}, removeProperty() {}},
    classList: {add() {}, remove() {}, toggle() {}, contains: () => false},
    setAttribute(name, value) { attrs[name] = String(value); },
    getAttribute(name) { return attrs[name]; },
    removeAttribute(name) { delete attrs[name]; },
    hasAttribute(name) { return Object.hasOwn(attrs, name); },
    matches() { return false; }, addEventListener() {}, removeEventListener() {},
    focus() {}, blur() {}, click() {}, scrollIntoView() {},
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; },
    contains() { return false; }, appendChild() {}, replaceChildren() {}, remove() {},
    getBoundingClientRect() { return {top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0}; },
  };
}

function fixture({saved = null, visible = false, visibilityState = 'visible'} = {}) {
  const nodes = new Map();
  const pending = [];
  const store = new Map();
  if (saved !== null) store.set(KEY, saved);
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, makeNode(id));
    return nodes.get(id);
  };
  node('sheetTitle').textContent = visible ? '用量与配额' : 'Usage';
  node('sheetOverlay').hidden = !visible;
  let now = Date.now();
  let timerId = 0;
  const timers = new Map();
  let idleCalls = 0;

  const document = {
    hidden: false,
    visibilityState,
    getElementById: node,
    createElement: id => makeNode(id || 'created'),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    documentElement: Object.assign(makeNode('html'), {dataset: {}}),
  };
  document.body = makeNode('body');

  const ctx = {
    console,
    innerWidth: 1280,
    innerHeight: 800,
    navigator: {},
    window: {
      addEventListener() {},
      innerWidth: 1280,
      innerHeight: 800,
      matchMedia: () => ({matches: false, addEventListener() {}, addListener() {}, removeEventListener() {}}),
      requestIdleCallback(fn, opts) {
        idleCalls += 1;
        const id = ++timerId;
        timers.set(id, {fn, at: now, kind: 'idle', opts});
        return id;
      },
      cancelIdleCallback(id) { timers.delete(id); },
    },
    document,
    location: {protocol: 'http:', host: 'test.invalid', hash: ''},
    localStorage: {
      getItem: key => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: key => store.delete(key),
    },
    setTimeout(fn, ms) {
      const id = ++timerId;
      timers.set(id, {fn, at: now + Number(ms || 0), kind: 'timeout'});
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    queueMicrotask: () => {},
    WebSocket: class {},
    XMLSerializer: class {serializeToString() { return ''; }},
    MutationObserver: class {observe() {} disconnect() {} takeRecords() { return []; }},
    ResizeObserver: class {observe() {} disconnect() {} unobserve() {}},
    Date: class extends Date {static now() { return now; }},
    sheet: (title, html) => {
      node('sheetBody').innerHTML = html;
      node('sheetTitle').textContent = title;
    },
  };
  ctx.request = (url, opts = {}) => new Promise((resolve, reject) => {
    const entry = {url, opts};
    entry.resolve = value => { entry.settled = true; resolve(value); };
    entry.reject = error => { entry.settled = true; reject(error); };
    pending.push(entry);
  });

  const epilogue = `
    apiFetch=request; openSheet=sheet; overviewBound=true; overviewProgress=()=>'';
    state.uiPrefs.drawer_open=false;
    Object.assign(globalThis,{state,openUsageSheet,refreshUsageView,clearUsageSnapshot,invalidateUsageSnapshot,
      applyUsageSummary,renderUsageSheetContent,scheduleUsagePrewarm,prewarmUsageSnapshot,handleUsageEvent,
      connectEventsWs});
  `;
  vm.runInNewContext(SOURCE.replace('  init();', epilogue), ctx);

  function advance(ms) {
    const target = now + ms;
    while (true) {
      let next = null;
      for (const [id, timer] of timers) {
        if (timer.at <= target && (!next || timer.at < next.timer.at || (timer.at === next.timer.at && id < next.id))) {
          next = {id, timer};
        }
      }
      if (!next) break;
      timers.delete(next.id);
      now = Math.max(now, next.timer.at);
      next.timer.fn();
    }
    now = target;
  }
  return {ctx, node, pending, store, advance, timers, get idleCalls() { return idleCalls; }};
}

(async () => {
  // 1) 软失效保留旧快照首帧与 localStorage，仅标脏并推进序号；可见时静默刷新。
  {
    const saved = JSON.stringify(summary(card(10)));
    const f = fixture({saved, visible: true});
    f.ctx.state.usageCache = JSON.parse(saved);
    f.ctx.state.usageStale = false;
    f.ctx.state.acctQuotaLoading = {agy: {force: true}};
    f.ctx.state.providerQuotaLive = {demo: {ok: true}};
    const beforeSeq = f.ctx.state.usageReqSeq;
    f.ctx.invalidateUsageSnapshot();
    assert.ok(f.ctx.state.usageCache, '软失效不得清空旧快照');
    assert.equal(f.ctx.state.usageCache.quotas[0].updated_at, 10, '旧快照首帧内容应保留');
    assert.equal(f.store.get(KEY), saved, '软失效不得移除 localStorage 快照');
    assert.equal(f.ctx.state.usageStale, true);
    assert.ok(f.ctx.state.usageReqSeq > beforeSeq, '软失效必须递增 usageReqSeq 阻止旧在途回写');
    assert.equal(JSON.stringify(f.ctx.state.acctQuotaLoading), '{}');
    assert.equal(JSON.stringify(f.ctx.state.providerQuotaLive), '{}');
    assert.equal(f.pending.length, 1, '弹窗可见时应发起静默补齐请求');
    assert.match(f.pending[0].url, /force_quota=false/);
    assert.equal(f.pending[0].opts.silent, true);
    f.pending[0].resolve(summary(card(20)));
    await tick();
    assert.equal(f.ctx.state.usageStale, false);
    assert.equal(JSON.parse(f.store.get(KEY)).quotas[0].updated_at, 20);
  }
  // 1b) 硬清除语义保持兼容旧单测：置空内存与 localStorage。
  {
    const saved = JSON.stringify(summary(card(10)));
    const f = fixture({saved, visible: false});
    f.ctx.state.usageCache = JSON.parse(saved);
    f.ctx.clearUsageSnapshot();
    assert.equal(f.ctx.state.usageCache, null);
    assert.equal(f.store.has(KEY), false);
    assert.equal(f.ctx.state.usageStale, true);
    assert.equal(f.pending.length, 0);
  }

  // 2) 首屏空闲预热：1500ms 后经 requestIdleCallback 静默拉取并落盘；隐藏/新鲜缓存跳过。
  {
    const f = fixture({saved: null, visible: false});
    f.ctx.scheduleUsagePrewarm();
    f.advance(1499);
    assert.equal(f.pending.length, 0, '1500ms 前不得提前预热');
    f.advance(1);
    assert.equal(f.idleCalls, 1, '延迟后应使用 requestIdleCallback 兜底调度');
    assert.equal(f.pending.length, 1, '空闲后应静默发起预热请求');
    assert.match(f.pending[0].url, /\/api\/usage\/summary\?days=7&quotas_only=1/);
    assert.equal(f.pending[0].opts.silent, true);
    f.pending[0].resolve(summary(card(30)));
    await tick();
    assert.equal(JSON.parse(f.store.get(KEY)).quotas[0].updated_at, 30, '预热结果应写入 localStorage');
  }
  {
    const f = fixture({saved: null, visible: false, visibilityState: 'hidden'});
    await f.ctx.prewarmUsageSnapshot();
    await tick();
    assert.equal(f.pending.length, 0, '页面隐藏时不得预热');
  }
  {
    const saved = JSON.stringify(summary(card(10)));
    const f = fixture({saved, visible: false});
    f.ctx.state.usageCache = JSON.parse(saved);
    f.ctx.state.usageStale = false;
    f.ctx.scheduleUsagePrewarm();
    f.advance(2000);
    assert.equal(f.pending.length, 0, '已有新鲜缓存时无需预热');
  }

  // 3) usage_quotas_refreshed WS 事件：可见时 400ms 防抖静默刷新，隐藏/手动强刷中不触发。
  {
    const saved = JSON.stringify(summary(card(10)));
    const f = fixture({saved, visible: true});
    f.ctx.state.usageCache = JSON.parse(saved);
    f.ctx.state.usageStale = false;
    f.ctx.connectEventsWs();
    f.ctx.state.eventsWs.onmessage({data: JSON.stringify({type: 'usage_quotas_refreshed'})});
    assert.equal(f.ctx.state.usageStale, true);
    assert.equal(f.pending.length, 0, '事件刷新应先经过防抖');
    f.advance(399);
    assert.equal(f.pending.length, 0, '400ms 内不得发起请求');
    f.advance(1);
    assert.equal(f.pending.length, 1, '400ms 防抖后应静默刷新');
    assert.match(f.pending[0].url, /force_quota=false/);
    assert.equal(f.pending[0].opts.silent, true);
    assert.doesNotMatch(f.node('sheetBody').innerHTML, /刷新中|正在读取配额/);
  }
  {
    const saved = JSON.stringify(summary(card(10)));
    const f = fixture({saved, visible: true});
    f.ctx.state.usageCache = JSON.parse(saved);
    f.ctx.state.usageStale = false;
    f.ctx.connectEventsWs();
    f.ctx.state.eventsWs.onmessage({data: JSON.stringify({type: 'usage_quotas_refreshed'})});
    f.advance(300);
    f.ctx.state.eventsWs.onmessage({data: JSON.stringify({type: 'usage_quotas_refreshed'})});
    f.advance(399);
    assert.equal(f.pending.length, 0, '重复事件应重置防抖计时');
    f.advance(1);
    assert.equal(f.pending.length, 1, '连续事件最终只触发一次静默刷新');
  }
  {
    const saved = JSON.stringify(summary(card(10)));
    const f = fixture({saved, visible: false});
    f.ctx.state.usageCache = JSON.parse(saved);
    f.ctx.state.usageStale = false;
    f.ctx.connectEventsWs();
    f.ctx.state.eventsWs.onmessage({data: JSON.stringify({type: 'usage_quotas_refreshed'})});
    f.advance(700);
    assert.equal(f.ctx.state.usageStale, true);
    assert.equal(f.pending.length, 0, '弹窗未打开时事件只标脏，不主动刷新');
  }
  {
    const saved = JSON.stringify(summary(card(10)));
    const f = fixture({saved, visible: true});
    f.ctx.state.usageCache = JSON.parse(saved);
    f.ctx.state.usageStale = false;
    void f.ctx.refreshUsageView(true);
    assert.equal(f.pending.length, 1, '手动强刷应已发出');
    f.ctx.connectEventsWs();
    f.ctx.state.eventsWs.onmessage({data: JSON.stringify({type: 'usage_quotas_refreshed'})});
    f.advance(700);
    assert.equal(f.pending.length, 1, '手动强刷进行中不得叠加事件刷新');
  }

  // 4) 极端冷首开无缓存：紧凑骨架 + 顶部页签栏，保留极简状态文案，无动效/毛玻璃。
  {
    const f = fixture({saved: null, visible: true});
    const html = f.ctx.renderUsageSheetContent();
    assert.match(html, /class="usage-topbar" data-usage-global-bar/, '冷首开应保留顶部状态栏');
    assert.match(html, /class="usage-split-shell"/, '冷首开应保留主从双栏容器');
    assert.match(html, /class="usage-master-pane"/, '冷首开应保留左侧目录');
    assert.doesNotMatch(html, /class="usage-top-row"|data-usage-tab=/, '旧顶部双 Tab 已移除');
    assert.match(html, /class="usage-skeleton"/, '冷首开应展示轻量骨架占位');
    assert.match(html, /aria-busy="true"/, '骨架应标记忙碌态');
    assert.match(html, /正在读取配额、积分与统计数据/, '骨架应保留极简状态文案');
    assert.doesNotMatch(html, /backdrop-filter|@keyframes|animation\s*:/, '不得引入毛玻璃或闪烁动效');
  }

  // 5) data.usage || data.analytics 兼容：仅返回 usage 字段也能渲染统计与按账号排行。
  {
    const f = fixture({saved: null, visible: true});
    const usageOnly = {
      days: 7,
      totals: {total_tokens: 1234, cached_tokens: 100, cost_usd: 0.25, turns: 2, cache_hit_pct: 10},
      daily: [{date: '2026-12-16', tokens: 1234, turns: 2, cost_usd: 0.25}],
      by_engine: [{engine: 'agy', tokens: 1234, turns: 2}],
      by_model: [],
      by_account: [{engine: 'agy', account_id: 'a1', account_name: '主号甲', total_tokens: 1234, turns: 2}],
    };
    f.ctx.state.usageCache = {usage: usageOnly, quotas: []};
    f.ctx.state.usageTab = 'analytics';
    f.ctx.state.usageRankTab = 'account';
    const html = f.ctx.renderUsageSheetContent();
    assert.match(html, /主号甲/, '仅有 data.usage 时也应渲染按账号排行');
    f.ctx.state.usageCache = null;
    f.ctx.applyUsageSummary({usage: usageOnly, quotas: []}, 0, 0);
    assert.ok(f.ctx.state.usageCache.analytics, '汇总响应仅有 usage 时应归一化出 analytics');
  }

  // 6) 去掉服务维度、默认汇总指标可见、单日账号同步与 32 位 hex 账号名兜底。
  {
    const f = fixture({saved: null, visible: true});
    const usage = {
      days: 7,
      totals: {total_tokens: 2000, input_tokens: 1500, cached_tokens: 500, output_tokens: 500, cost_usd: 0.5, turns: 4},
      daily: [{date: '2026-12-16', tokens: 2000, input_tokens: 1500, cached_tokens: 500, output_tokens: 500, cost_usd: 0.5, turns: 4,
        by_engine: [], by_model: [],
        by_account: [{engine: 'agy', account_id: 'd1', account_name: '当日账号', total_tokens: 2000, calls: 4, models: []}]}],
      by_engine: [{engine: 'agy', tokens: 2000}],
      by_model: [],
      by_account: [{engine: 'agy', account_id: 'p1', account_name: '汇总账号', total_tokens: 2000, calls: 4, models: []}],
    };
    f.ctx.state.usageCache = {usage, analytics: usage, quotas: []};
    f.ctx.state.usageTab = 'analytics';
    f.ctx.state.usageRankTab = '';
    let html = f.ctx.renderUsageSheetContent();
    assert.doesNotMatch(html, /按引擎/, '不得出现按引擎文案');
    assert.match(html, /data-usage-rank-tab="engine"[^>]*>按服务/, '应展示按服务页签');
    assert.doesNotMatch(html, /全部服务/, '应移除全部服务标签');
    assert.match(html, /data-usage-rank-tab="model" role="tab" aria-selected="true"/, '默认选中按模型');
    assert.doesNotMatch(html, /class="trend-metrics" hidden/, '未选日期时趋势指标不得隐藏');
    assert.doesNotMatch(html, /usage-trend-hint/, '不再渲染单日明细占位提示');
    assert.match(html, /class="trend-metrics"/, '未选日期时直接展示周期汇总指标');
    assert.match(html, /等效费用/, '汇总指标包含等效费用');
    assert.match(html, /对话轮次/, '汇总指标包含对话轮次');
    f.ctx.state.usageRankTab = 'account';
    html = f.ctx.renderUsageSheetContent();
    assert.match(html, /汇总账号/, '未选单日时账号排行读取周期汇总');
    f.ctx.state.usageSelectedDate = '2026-12-16';
    html = f.ctx.renderUsageSheetContent();
    assert.match(html, /当日账号/, '选中单日时账号排行读取 day.by_account');
    assert.doesNotMatch(html, /汇总账号/, '选中单日时不得混入周期汇总账号');
    usage.daily[0].by_account = [{engine: 'agy', account_id: 'x', account_name: '0123456789abcdef0123456789abcdef', total_tokens: 2000, calls: 4, models: []}];
    html = f.ctx.renderUsageSheetContent();
    assert.match(html, /已删除账号/, '32 位纯 hex 账号名应兜底为已删除账号');
    assert.doesNotMatch(html, /0123456789abcdef0123456789abcdef/, '不得展示原始 32 位哈希账号名');
  }

  console.log('用量前端 SWR：软失效、空闲预热、WS 防抖刷新、冷首开骨架与 usage/analytics 兼容全部通过');
})().catch(err => { console.error(err); process.exitCode = 1; });
'''


def test_usage_frontend_swr_behavior(tmp_path):
    script = tmp_path / "usage_frontend_swr.cjs"
    script.write_text(NODE_SWR_SCRIPT, encoding="utf-8")
    result = _run(["node", str(script), str(ROOT)], timeout=60)
    assert result.returncode == 0, f"前端 SWR 行为测试失败：\nSTDOUT:\n{result.stdout}\nSTDERR:\n{result.stderr}"


def test_existing_usage_tests_remain_compatible():
    cases = [
        ["node", "tests/test_usage_refresh.cjs"],
        ["node", "tests/usage_refresh_multi_and_provider.cjs", "--from-src"],
    ]
    for cmd in cases:
        result = _run(cmd, timeout=60)
        assert result.returncode == 0, f"既有前端用量测试失败 {cmd}：\nSTDOUT:\n{result.stdout}\nSTDERR:\n{result.stderr}"
