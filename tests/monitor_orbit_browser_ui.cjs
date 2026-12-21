'use strict';
/* ═══════════════════════════════════════════════════════════════
   CrewDeck 副屏监工（看板 + 星盘）真实 Chromium 端到端验收
   - 17 组视口/主题/视图场景，deviceScaleFactor=2，截图统一写入
     /tmp/monitor-multiacc-verify/
   - 真实多账号池：WorkBuddy 6 号、AGY 2 号、Pi 2 号混合池；
     主环全池百分比、2 列分号微条、控高、未登录过滤与星盘 HUD 契约
   - 极简活跃星盘：5 颗输入主星仅渲染 4 颗活跃主星（纯待命 Droid 隐藏）、
     单圈微轨、光学球体、无卫星浮字、舒缓双向光流与全空休眠占位
   - 覆盖视图记忆、真实 reduce 静态降级、隐藏态停绘与 WS 推送守卫、
     旧 workers 快照合成，以及既有看板红线、低负载空态和四端双主题
   ═══════════════════════════════════════════════════════════════ */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');

const staticRoot = path.resolve(__dirname, '../static');
const verifyDir = '/tmp/monitor-multiacc-verify';
const chromium = process.env.CHROMIUM_BIN || '/data/apps/tail-ai-hub/bin/chromium';
const contentTypes = {
  '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};
const UNLOGGED_NAMES = ['Claude Code', 'GLM Coding', 'Meta Muse', 'DeepSeek', 'OpenClaw'];
let activeReport = null;

async function until(probe, label, timeout = 9000) {
  const deadline = performance.now() + timeout;
  let lastErr = null;
  while (performance.now() < deadline) {
    try { const val = await probe(); if (val) return val; } catch (err) { lastErr = err; }
    await pause(60);
  }
  throw new Error('等待超时：' + label + (lastErr ? '｜' + lastErr.message : ''));
}

/* 极简 WebSocket 帧编解码：mock /ws/events，避免控制台连接错误 */
function frame(opcode, payload) {
  const len = payload.length;
  const header = len < 126 ? Buffer.from([128 | opcode, len])
    : len < 65536 ? Buffer.from([128 | opcode, 126, len >> 8, len & 255])
      : Buffer.from([128 | opcode, 127, 0, 0, 0, 0, (len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255]);
  return Buffer.concat([header, payload]);
}
const send = (sock, msg) => sock.write(frame(1, Buffer.from(JSON.stringify(msg))));
const closeFrame = code => frame(8, Buffer.from([code >> 8, code & 255]));

/* 生产契约 mock：WorkBuddy 6 号池 + AGY/Pi 各 2 号池 + 单号 + 2 个无窗口 + 5 个未登录 */
function makeSnapshot({ lowload = false, legacy = false } = {}) {
  const now = Date.now(), nowSec = Math.floor(now / 1000);
  const hours = 3600e3, days = 24 * hours;
  const quotas = [
    { name: 'Factory Droid', engine: 'droid', plan: 'Pro', account_masked: 'dr***@factory', credits_text: '$42.10', logged_in: true, lowest_remaining_pct: 95, pool_remaining_pct: 95, account_count: 1, accounts: [],
      windows: [{ label: '5h', remaining_pct: 95, level: 'ok', reset_at: now + 1.2 * hours }] },
    { name: 'Antigravity', engine: 'agy', plan: 'Team', account_masked: 'ag***@gemini', credits_text: '¥68.00', logged_in: true, lowest_remaining_pct: 26, pool_remaining_pct: 20,
      account_count: 2, active_account_label: '20X', pool_available_count: 2, pool_summary: '活跃 20X · 2 号池 · 均余 20%',
      accounts: [
        { label: '20X', primary_remaining_pct: 26, level: 'warn', is_active: true, logged_in: true },
        { label: '5x', primary_remaining_pct: 14, level: 'danger', logged_in: true },
      ],
      windows: [{ label: '7d', remaining_pct: 26, level: 'warn', reset_at: now + 2.3 * days }] },
    { name: 'WorkBuddy', engine: 'workbuddy', plan: '6% 窗口', account_masked: 'wb***@work', credits_text: '', logged_in: true, lowest_remaining_pct: 0, pool_remaining_pct: 77,
      account_count: 6, active_account_label: 'htw', pool_available_count: 6, pool_summary: '活跃 htw · 共剩 14,820 积分',
      accounts: [
        { label: 'htw', primary_remaining_pct: 6, level: 'danger', is_active: true, logged_in: true },
        { label: 'zyd', primary_remaining_pct: 84, level: 'ok', logged_in: true },
        { label: '小号', primary_remaining_pct: 100, level: 'ok', logged_in: true },
        { label: 'ghx', primary_remaining_pct: 92, level: 'ok', logged_in: true },
        { label: 'zs', primary_remaining_pct: 78, level: 'ok', logged_in: true },
        { label: 'hym', primary_remaining_pct: 100, level: 'ok', logged_in: true },
        { label: 'logged-out-must-not-render', logged_in: false },
      ],
      windows: [{ label: '6h', remaining_pct: 0, level: 'danger', reset_at: now + 0.4 * hours }] },
    { name: 'Pi Coding Agent', engine: 'pi', plan: 'Max', account_masked: 'pi***@local', credits_text: '$18.20', logged_in: true, lowest_remaining_pct: 69, pool_remaining_pct: 69,
      account_count: 2, active_account_label: 'STEP', pool_available_count: 2, pool_summary: '活跃 STEP · 可用 2/2',
      accounts: [
        { label: 'STEP', primary_remaining_pct: 69, level: 'ok', is_active: true, logged_in: true },
        { label: '默认账号', primary_remaining_pct: null, level: 'none', source: '已就绪', logged_in: true },
      ] },
    { name: 'Codex 网关通道', engine: 'codex', plan: 'Pro', account_masked: 'cx***@gateway', credits_text: '$182.40', logged_in: true, lowest_remaining_pct: null, windows: [] },
    { name: 'Kimi Code 已就绪', engine: 'kimi', plan: '已就绪', account_masked: 'km***@moonshot', credits_text: '', logged_in: true, lowest_remaining_pct: null, windows: [] },
    { name: 'Claude Code', engine: 'claude', plan: 'Pro', logged_in: false, lowest_remaining_pct: null, windows: [] },
    { name: 'GLM Coding', engine: 'glm', plan: 'Team', logged_in: false, lowest_remaining_pct: null, windows: [] },
    { name: 'Meta Muse', engine: 'muse', plan: 'Free', logged_in: false, lowest_remaining_pct: null, windows: [] },
    { name: 'DeepSeek', engine: 'deepseek', plan: 'Pay', logged_in: false, lowest_remaining_pct: null, windows: [] },
    { name: 'OpenClaw', engine: 'openclaw', plan: 'Local', logged_in: false, lowest_remaining_pct: null, windows: [] },
  ];
  const recent_events = [
    { ts: nowSec - 18, kind: 'done', title: '额度巡检完成', detail: '11 项服务状态已同步，未登录通道保持隐藏' },
    { ts: nowSec - 75, kind: 'tool', title: '运行浏览器回归', detail: 'tests/monitor_orbit_browser_ui.cjs' },
    { ts: nowSec - 164, kind: 'file', title: '更新监工看板', detail: 'static/monitor.css 与 static/monitor.js' },
    { ts: nowSec - 420, kind: 'subagent', title: '检查只读请求', detail: '快照请求均携带只读标识' },
    { ts: nowSec - 960, kind: 'done', title: '生产低负载基线', detail: '无待审批、无待回答、无等待接力' },
    { ts: nowSec - 1800, kind: 'alert', title: '异常任务已归档', detail: '上游退出码 1，已完成错误摘要' },
  ];
  const history = [
    { id: 'history-done', title: '生产配置巡检', running: false, status: 'done', engine: 'codex', model: 'gpt-6.2-astra', elapsed_sec: 0, last_duration_ms: 184000, updated_at: nowSec - 120, subagents: [] },
    { id: 'history-error', title: '归档流水核对', running: false, status: 'error', engine: 'claude', model: 'glm-5.3-flash', elapsed_sec: 0, last_duration_ms: 72000, updated_at: nowSec - 420, subagents: [] },
    { id: 'history-idle', title: '副屏空闲巡检', running: false, status: 'idle', engine: 'pi', model: 'pi-default', elapsed_sec: 0, last_duration_ms: 0, updated_at: nowSec - 900, subagents: [] },
    { id: 'history-done-2', title: '文档链接检查', running: false, status: 'done', engine: 'kimi', model: 'kimi-k2', elapsed_sec: 0, last_duration_ms: 42000, updated_at: nowSec - 1200, subagents: [] },
    { id: 'history-idle-2', title: '等待下一轮调度', running: false, status: 'idle', engine: 'agy', model: 'gemini-pro', elapsed_sec: 0, last_duration_ms: 0, updated_at: nowSec - 1800, subagents: [] },
  ];
  const active = lowload ? history : [
    { id: 'thread-alpha', title: '前端星盘动画打磨', running: true, status: 'running', engine: 'codex', model: 'gpt-6.2-astra', elapsed_sec: 0,
      current_tool: 'node --check tests/monitor_orbit_browser_ui.cjs', queued_count: 2, needs_confirm: false, awaiting_input: false,
      subagents: [
        { id: 'sub-a1', harness: 'worktree', status: 'running', task_preview: '重构星盘渲染管线', model: 'gpt-6.2-astra', round_index: 2, max_rounds: 6, duration_ms: 412000 },
        { id: 'sub-a2', harness: 'worktree', status: 'running', task_preview: '补齐轨道粒子回归用例', model: 'gpt-6.2-astra', round_index: 1, max_rounds: 5, duration_ms: 233000 },
        { id: 'sub-a3', harness: 'worktree', status: 'done', task_preview: '扫描 backdrop-filter 红线', model: 'gpt-6.2-astra', round_index: 3, max_rounds: 3, duration_ms: 128000 },
      ] },
    { id: 'thread-beta', title: '额度巡检与告警降噪', running: true, status: 'running', engine: 'claude', model: 'glm-5.3-flash', elapsed_sec: 642,
      current_tool: 'Read static/monitor.js', queued_count: 0, needs_confirm: true, awaiting_input: false, subagents: [] },
    ...history,
  ];
  const snapshot = {
    ok: true, ts: nowSec,
    summary: { running_threads: lowload ? 0 : 2, running_subagents: lowload ? 0 : 3, waiting_relays: lowload ? 0 : 1, total_alerts: lowload ? 0 : 3 },
    active_threads: active,
    relays: lowload ? [] : [{ id: 'relay-x1', status: 'waiting', trigger_on: 'done', handoff_mode: 'auto',
      upstream: [{ id: 'thread-alpha', title: '前端星盘动画打磨', done: true }, { id: 'thread-gamma', title: '台账对账批处理', done: false }],
      downstream: { id: 'thread-delta', title: '发布验收总控' } }],
    alerts: lowload ? [] : [
      { severity: 'high', kind: 'approval', title: '高危动作待审批', summary: 'thread-beta 请求执行临时目录清理，需人工二次确认', risk_level: 'high', short_code: 'APPR-7F2K', created_at: nowSec - 95, thread_id: 'thread-beta' },
      { severity: 'medium', kind: 'question', title: '会话待回答', summary: 'thread-alpha 询问：轨道粒子数量上限是否放宽到 24？', risk_level: '', short_code: '', created_at: nowSec - 40, thread_id: 'thread-alpha' },
      { severity: 'medium', kind: 'needs_confirm', title: '发布配置待确认', summary: '请确认是否使用当前生产只读配置完成验收。', risk_level: 'medium', short_code: 'CNFM-3Q9A', created_at: nowSec - 15, thread_id: 'thread-gamma' },
    ],
    quotas, recent_events,
    orbit: {
      core: { state: lowload ? 'idle' : 'active', active_count: lowload ? 0 : 5, label: '多 CLI 主审星枢' },
      planets: lowload ? [] : [
        { id: 'planet:agy', engine: 'agy', label: 'Antigravity', short_label: 'Antigravity', state: 'busy', active_threads: 1, running_subagents: 2, recent_returns: 1, alert_count: 0, quota_pct: 20, quota_level: 'low', account_count: 2, models: ['gemini-pro'] },
        { id: 'planet:pi', engine: 'pi', label: 'Pi Coding Agent', short_label: 'PI', state: 'busy', active_threads: 1, running_subagents: 1, recent_returns: 0, alert_count: 0, quota_pct: 69, quota_level: 'ok', account_count: 2, models: ['pi-default'] },
        { id: 'planet:codex', engine: 'codex', label: 'Codex', short_label: 'CX', state: 'busy', active_threads: 1, running_subagents: 2, recent_returns: 1, alert_count: 0, quota_pct: null, quota_level: 'none', account_count: 1, models: ['gpt-6.2-astra'] },
        { id: 'planet:workbuddy', engine: 'workbuddy', label: 'WorkBuddy', short_label: 'WB', state: 'busy', active_threads: 1, running_subagents: 6, recent_returns: 1, alert_count: 0, quota_pct: 77, quota_level: 'ok', account_count: 6, models: ['workbuddy'] },
        { id: 'planet:droid', engine: 'droid', label: 'Factory Droid', short_label: 'FD', state: 'idle', active_threads: 0, running_subagents: 0, recent_returns: 0, alert_count: 0, quota_pct: 95, quota_level: 'ok', account_count: 1, models: ['droid'] },
      ],
      satellites: lowload ? [] : [
        { id: 'sat:agy:thread', kind: 'thread', planet_id: 'planet:agy', parent_planet_id: 'planet:agy', parent_sat_id: null, thread_id: 'thread-agy', label: 'Antigravity 需求拆解', engine: 'agy', model: 'gemini-pro', status: 'running', task_kind: 'thread', round_index: 1, max_rounds: 4, is_rework: false, is_recent_terminal: false, alert: false, tool_count: 8, changed_files_count: 2, elapsed_sec: 180, duration_ms: 0, activity_text: '拆解多 CLI 星盘验收清单', updated_at: nowSec - 5 },
        { id: 'sat:codex:build', kind: 'subagent', planet_id: 'planet:codex', parent_planet_id: 'planet:codex', parent_sat_id: 'sat:codex:thread', thread_id: 'thread-alpha', label: '实现双向贝塞尔光流', engine: 'codex', model: 'gpt-6.2-astra', status: 'running', task_kind: 'subagent', round_index: 2, max_rounds: 6, is_rework: false, is_recent_terminal: false, alert: false, tool_count: 14, changed_files_count: 3, elapsed_sec: 412, duration_ms: 0, activity_text: '校准去程与回程控制点', updated_at: nowSec - 3 },
        { id: 'sat:codex:review', kind: 'review_subagent', planet_id: 'planet:codex', parent_planet_id: 'planet:codex', parent_sat_id: 'sat:codex:thread', thread_id: 'thread-alpha', label: '只读盲审光流曲线', engine: 'codex', model: 'gpt-6.2-astra', status: 'reviewing', task_kind: 'review', round_index: 1, max_rounds: 3, is_rework: false, is_recent_terminal: false, alert: false, tool_count: 6, changed_files_count: 0, elapsed_sec: 96, duration_ms: 0, activity_text: '只读核验两侧控制点与像素帧', updated_at: nowSec - 8 },
        { id: 'sat:workbuddy:rework', kind: 'subagent', planet_id: 'planet:workbuddy', parent_planet_id: 'planet:workbuddy', parent_sat_id: 'sat:workbuddy:thread', thread_id: 'thread-workbuddy', label: '打回重做窄屏聚合', engine: 'workbuddy', model: 'workbuddy', status: 'running', task_kind: 'rework', round_index: 3, max_rounds: 6, is_rework: true, is_recent_terminal: false, alert: false, tool_count: 11, changed_files_count: 4, elapsed_sec: 233, duration_ms: 0, activity_text: '修复手机图例与星体标签间距', updated_at: nowSec - 12 },
        { id: 'sat:workbuddy:return', kind: 'subagent', planet_id: 'planet:workbuddy', parent_planet_id: 'planet:workbuddy', parent_sat_id: 'sat:workbuddy:thread', thread_id: 'thread-workbuddy', label: '60 秒终态交卷回执', engine: 'workbuddy', model: 'workbuddy', status: 'done', task_kind: 'return', round_index: 3, max_rounds: 3, is_rework: false, is_recent_terminal: true, alert: false, tool_count: 19, changed_files_count: 5, elapsed_sec: 0, duration_ms: 184000, activity_text: '回归通过，回传最终摘要', updated_at: nowSec - 45, finished_at: nowSec - 45 },
        { id: 'sat:workbuddy:same', kind: 'subagent', planet_id: 'planet:workbuddy', parent_planet_id: 'planet:workbuddy', parent_sat_id: 'sat:workbuddy:thread', thread_id: 'thread-workbuddy', label: '同 CLI 自派卫星', engine: 'workbuddy', model: 'workbuddy', status: 'running', task_kind: 'subagent', round_index: 1, max_rounds: 4, is_rework: false, is_recent_terminal: false, alert: false, tool_count: 4, changed_files_count: 1, elapsed_sec: 72, duration_ms: 0, activity_text: '同步账号池状态', updated_at: nowSec - 6 },
        { id: 'sat:workbuddy:extra1', kind: 'subagent', planet_id: 'planet:workbuddy', parent_planet_id: 'planet:workbuddy', parent_sat_id: 'sat:workbuddy:thread', thread_id: 'thread-workbuddy', label: '额度窗口巡检', engine: 'workbuddy', status: 'running', task_kind: 'subagent', round_index: 1, max_rounds: 3, is_rework: false, is_recent_terminal: false, alert: false, tool_count: 3, changed_files_count: 0, elapsed_sec: 35, duration_ms: 0, activity_text: '检查六号池余量', updated_at: nowSec - 10 },
        { id: 'sat:workbuddy:extra2', kind: 'subagent', planet_id: 'planet:workbuddy', parent_planet_id: 'planet:workbuddy', parent_sat_id: 'sat:workbuddy:thread', thread_id: 'thread-workbuddy', label: '历史作业归档', engine: 'workbuddy', status: 'done', task_kind: 'subagent', round_index: 2, max_rounds: 2, is_rework: false, is_recent_terminal: true, alert: false, tool_count: 7, changed_files_count: 1, elapsed_sec: 0, duration_ms: 92000, activity_text: '归档已完成', updated_at: nowSec - 30, finished_at: nowSec - 30 },
        { id: 'sat:workbuddy:extra3', kind: 'subagent', planet_id: 'planet:workbuddy', parent_planet_id: 'planet:workbuddy', parent_sat_id: 'sat:workbuddy:thread', thread_id: 'thread-workbuddy', label: '事件去重校验', engine: 'workbuddy', status: 'running', task_kind: 'subagent', round_index: 1, max_rounds: 5, is_rework: false, is_recent_terminal: false, alert: false, tool_count: 5, changed_files_count: 0, elapsed_sec: 51, duration_ms: 0, activity_text: '校验重复推送', updated_at: nowSec - 9 },
        { id: 'sat:pi:relay', kind: 'thread', planet_id: 'planet:pi', parent_planet_id: 'planet:pi', parent_sat_id: null, thread_id: 'thread-pi', label: 'Pi 跨会话接力', engine: 'pi', model: 'pi-default', status: 'running', task_kind: 'thread', round_index: 1, max_rounds: 4, is_rework: false, is_recent_terminal: false, alert: false, tool_count: 9, changed_files_count: 2, elapsed_sec: 144, duration_ms: 0, activity_text: '把验收摘要交给 Codex', updated_at: nowSec - 7 },
      ],
      streams: lowload ? [] : [
        { id: 'stream:dispatch', from_id: 'sat:agy:thread', to_id: 'sat:codex:build', via_sat_id: 'sat:codex:build', same_planet: false, kind: 'dispatch', label: '跨 CLI 派单', active: true, ts: nowSec - 20, thread_id: 'thread-agy', run_id: 'run-dispatch' },
        { id: 'stream:review', from_id: 'sat:codex:build', to_id: 'sat:agy:thread', via_sat_id: 'sat:agy:thread', same_planet: false, kind: 'review', label: '只读盲审', active: true, ts: nowSec - 18, thread_id: 'thread-alpha', run_id: 'run-review' },
        { id: 'stream:rework', from_id: 'sat:agy:thread', to_id: 'sat:workbuddy:rework', via_sat_id: 'sat:workbuddy:rework', same_planet: false, kind: 'rework', label: '打回重做', active: true, ts: nowSec - 12, thread_id: 'thread-agy', run_id: 'run-rework' },
        { id: 'stream:return', from_id: 'sat:workbuddy:return', to_id: 'sat:agy:thread', via_sat_id: 'sat:agy:thread', same_planet: false, kind: 'return', label: '近 60 秒终态回执', active: true, ts: nowSec - 45, thread_id: 'thread-workbuddy', run_id: 'run-return' },
        { id: 'stream:relay', from_id: 'sat:pi:relay', to_id: 'sat:codex:build', via_sat_id: 'sat:codex:build', same_planet: false, kind: 'relay', label: '跨会话接力', active: true, ts: nowSec - 7, thread_id: 'thread-pi', run_id: 'run-relay' },
        { id: 'stream:same', from_id: 'planet:workbuddy', to_id: 'sat:workbuddy:same', via_sat_id: 'sat:workbuddy:same', same_planet: true, kind: 'dispatch', label: '同 CLI 自派', active: true, ts: nowSec - 6, thread_id: 'thread-workbuddy', run_id: 'run-same' },
      ],
      workers: lowload ? [] : [
        { id: 'w-alpha', kind: 'thread', label: '前端星盘动画打磨', sublabel: 'gpt-6.2-astra', engine: 'codex', status: 'running', thread_id: 'thread-alpha', alert: false, elapsed_sec: 0 },
        { id: 'w-alpha-s1', kind: 'subagent', label: '重构星盘渲染管线', sublabel: 'worktree', engine: 'codex', status: 'running', thread_id: 'thread-alpha', alert: false, elapsed_sec: 412 },
        { id: 'w-beta', kind: 'thread', label: '额度巡检与告警降噪', sublabel: 'glm-5.3-flash', engine: 'claude', status: 'running', thread_id: 'thread-beta', alert: true, elapsed_sec: 642 },
        { id: 'w-agy', kind: 'thread', label: 'Antigravity 需求拆解', engine: 'agy', status: 'running', thread_id: 'thread-agy', elapsed_sec: 180 },
        { id: 'w-pi', kind: 'thread', label: 'Pi 跨会话接力', engine: 'pi', status: 'running', thread_id: 'thread-pi', elapsed_sec: 144 },
        { id: 'w-workbuddy', kind: 'thread', label: 'WorkBuddy 窄屏回归', engine: 'workbuddy', status: 'running', thread_id: 'thread-workbuddy', elapsed_sec: 233 },
        { id: 'w-droid', kind: 'thread', label: 'Factory Droid 巡检', engine: 'droid', status: 'done', thread_id: 'thread-droid', elapsed_sec: 0, last_duration_ms: 42000 },
      ],
      relay_links: lowload ? [] : [{ id: 'relay-x1', from_id: 'thread-alpha', to_id: 'thread-gamma', from_label: '星盘动画', to_label: '发布验收', status: 'waiting' }],
    },
  };
  if (legacy) {
    delete snapshot.orbit.planets;
    delete snapshot.orbit.satellites;
    delete snapshot.orbit.streams;
  }
  return snapshot;
}

async function main() {
  const snapshots = { active: makeSnapshot(), lowload: makeSnapshot({ lowload: true }), legacy: makeSnapshot({ legacy: true }) };
  const sockets = new Set(), requestLog = [], snapshotHeaders = [], writeRequests = [];
  const report = { passed: false, generated_at: new Date().toISOString(), chromium, verify_dir: verifyDir, scenes: [], server: {} };
  activeReport = report;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const entry = { method: req.method, path: url.pathname + url.search, headers: req.headers };
    requestLog.push(entry);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      writeRequests.push(entry);
      return res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'monitor readonly' }));
    }
    if (url.pathname === '/api/monitor/snapshot') {
      snapshotHeaders.push({ ...req.headers });
      const referer = req.headers.referer || '';
      const selected = referer.includes('scenario=lowload') ? snapshots.lowload : referer.includes('scenario=legacy') ? snapshots.legacy : snapshots.active;
      return res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(selected));
    }
    if (url.pathname.startsWith('/api/')) return res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false }));
    if (url.pathname === '/monitor' || url.pathname === '/monitor/') {
      const bytes = await fs.readFile(path.join(staticRoot, 'monitor.html'));
      return res.writeHead(200, { 'Content-Type': contentTypes['.html'], 'Cache-Control': 'no-store' }).end(bytes);
    }
    const relative = decodeURIComponent(url.pathname.replace(/^\/static\//, ''));
    const file = path.resolve(staticRoot, relative);
    if (!file.startsWith(staticRoot + path.sep)) return res.writeHead(403).end();
    try {
      const bytes = await fs.readFile(file);
      return res.writeHead(200, { 'Content-Type': contentTypes[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }).end(bytes);
    } catch { return res.writeHead(404).end(); }
  });
  server.on('upgrade', (req, socket) => {
    if (new URL(req.url, 'http://localhost').pathname !== '/ws/events') return socket.destroy();
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.on('data', bytes => { if ((bytes[0] & 15) === 8 && !socket.writableEnded) socket.end(closeFrame(1000)); });
    send(socket, { type: 'events_snapshot', ts: Math.floor(Date.now() / 1000) });
  });

  let browser, cdp, profile;
  let seq = 0;
  const pending = new Map(), listeners = new Set();
  try {
    await fs.mkdir(verifyDir, { recursive: true });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    profile = await fs.mkdtemp(path.join(os.tmpdir(), 'tailai-monitor-polish-ui-'));
    browser = spawn(chromium, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    const [port, devtools] = await until(async () => {
      const text = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
      const lines = text.trim().split('\n').filter(Boolean); return lines.length === 2 ? lines : null;
    }, 'Chromium 调试端口', 10000);
    cdp = new WebSocket(`ws://127.0.0.1:${port}${devtools}`); await once(cdp, 'open');
    cdp.addEventListener('message', ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id && pending.has(msg.id)) pending.get(msg.id)(msg);
      for (const fn of listeners) fn(msg);
    });
    const dev = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP 超时：' + method)); }, 12000);
      pending.set(id, resp => { clearTimeout(timer); pending.delete(id); if (resp.error) reject(new Error(method + ': ' + resp.error.message)); else resolve(resp.result); });
      cdp.send(JSON.stringify({ id, method, params, sessionId }));
    });
    const origin = `http://127.0.0.1:${server.address().port}`;

    async function openScene(tc) {
      const { browserContextId } = await dev('Target.createBrowserContext');
      const { targetId } = await dev('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await dev('Target.attachToTarget', { targetId, flatten: true });
      const session = (m, p) => dev(m, p, sessionId);
      const errors = [];
      const onEvent = msg => {
        if (msg.sessionId !== sessionId) return;
        if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(msg.params.args.map(a => a.value ?? a.description ?? '').join(' '));
      };
      listeners.add(onEvent);
      await session('Page.enable'); await session('Runtime.enable'); await session('Network.enable');
      await session('Network.setBypassServiceWorker', { bypass: true });
      await session('Emulation.setDeviceMetricsOverride', { width: tc.width, height: tc.height, deviceScaleFactor: 2, mobile: !!tc.touch });
      await session('Emulation.setTouchEmulationEnabled', { enabled: !!tc.touch, maxTouchPoints: 5 });
      await session('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: tc.theme }, { name: 'prefers-reduced-motion', value: tc.reducedMotion ? 'reduce' : 'no-preference' }] });
      await session('Page.addScriptToEvaluateOnNewDocument', { source: `if (!sessionStorage.getItem('__monitor_ui_seeded')) { localStorage.setItem('tailai_monitor_theme', ${JSON.stringify(tc.theme)}); localStorage.removeItem('tailai_monitor_last_view'); localStorage.removeItem('tailai_monitor_view'); sessionStorage.setItem('__monitor_ui_seeded', '1'); }` });
      await session('Page.addScriptToEvaluateOnNewDocument', { source: `window.__orbitFillTexts = []; const originalFillText = CanvasRenderingContext2D.prototype.fillText; CanvasRenderingContext2D.prototype.fillText = function(text, ...args) { if (this.canvas && this.canvas.id === 'orbitCanvas' && window.__orbitFillTexts.length < 500) window.__orbitFillTexts.push(String(text)); return originalFillText.call(this, text, ...args); };` });
      const evalJs = async expr => {
        const resp = await session('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        if (resp.exceptionDetails) throw new Error(resp.exceptionDetails.exception?.description || resp.exceptionDetails.text);
        return resp.result.value;
      };
      const shot = async name => {
        const { data } = await session('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const file = path.join(verifyDir, name); await fs.writeFile(file, Buffer.from(data, 'base64')); return file;
      };
      return { tc, session, evalJs, shot, errors, nav: url => session('Page.navigate', { url }),
        close: async () => { listeners.delete(onEvent); await dev('Target.closeTarget', { targetId }).catch(() => {}); await dev('Target.disposeBrowserContext', { browserContextId }).catch(() => {}); } };
    }
    const waitReady = (sc, view) => until(async () => {
      const st = await sc.evalJs(`window.TailMonitor?.getState() || null`);
      return st && st.snapshot && st.snapshot.ok === true && st.view === view ? st : null;
    }, `${sc.tc.name} 快照就绪`);

    /* 所有视图共有红线：文案、横向溢出、毛玻璃（含伪元素）、控制台错误 */
    async function assertCommon(sc, selectors) {
      const res = await sc.evalJs(`(() => {
        const sels = ${JSON.stringify(selectors)}, overflows = [];
        for (const sel of sels) { const el = document.querySelector(sel); if (el && el.scrollWidth > el.clientWidth + 1) overflows.push(sel + ':' + el.scrollWidth + '/' + el.clientWidth); }
        if (document.documentElement.scrollWidth > window.innerWidth + 1) overflows.push('html>vw:' + document.documentElement.scrollWidth + '/' + window.innerWidth);
        if (document.body.scrollWidth > window.innerWidth + 1) overflows.push('body>vw:' + document.body.scrollWidth + '/' + window.innerWidth);
        let glass = 0;
        document.querySelectorAll('*').forEach(el => {
          for (const pseudo of [null, '::before', '::after']) { const s = getComputedStyle(el, pseudo); if (s.backdropFilter && s.backdropFilter !== 'none') glass++; }
        });
        return { overflows, glass, bodyText: document.body.innerText, viewport: [window.innerWidth, window.innerHeight] };
      })()`);
      assert.deepEqual(res.overflows, [], `${sc.tc.name}：横向溢出 ${res.overflows.join(',')}`);
      assert.equal(res.glass, 0, `${sc.tc.name}：${res.glass} 处 backdrop-filter`);
      assert.ok(!res.bodyText.includes('引擎'), `${sc.tc.name}：可见文本仍含「引擎」`);
      return res;
    }
    const assertPhoneTopbar = async sc => {
      const topbar = await sc.evalJs(`(() => {
        const bar = document.querySelector('.mon-topbar'), r = bar.getBoundingClientRect();
        const items = Array.from(bar.querySelectorAll('.mon-brand, #viewSeg, .mon-top-right')).map(el => { const x = el.getBoundingClientRect(); return { left: x.left, right: x.right, top: x.top, bottom: x.bottom }; });
        return { height: r.height, items, inViewport: items.every(x => x.left >= -0.5 && x.right <= innerWidth + 0.5 && x.top >= -0.5 && x.bottom <= r.bottom + 0.5) };
      })()`);
      assert.ok(topbar.height > 0 && topbar.height <= 60, `${sc.tc.name}：手机顶栏折行，高度 ${topbar.height}px`);
      assert.ok(topbar.inViewport, `${sc.tc.name}：顶栏元素越界 ${JSON.stringify(topbar.items)}`);
      return topbar;
    };

    /* 额度契约：未登录完全隐藏；Codex/Kimi 无窗口只出现在 ready 区，绝不画环 */
    async function assertQuotaContract(sc) {
      const q = await sc.evalJs(`(() => {
        const wrap = document.getElementById('quotaWrap'), text = wrap.innerText;
        const names = Array.from(wrap.querySelectorAll('.q-name')).map(el => el.textContent.trim());
        const ready = Array.from(wrap.querySelectorAll('.quota-ready-pill')).map(el => el.textContent.trim());
        const rings = Array.from(wrap.querySelectorAll('.quota-item')).map(el => {
          const grid = el.querySelector('.q-accounts-grid');
          return { name: el.querySelector('.q-name')?.textContent.trim(), pct: el.querySelector('.q-num')?.textContent.trim(), stroke: el.querySelector('.q-ring-val') ? getComputedStyle(el.querySelector('.q-ring-val')).stroke : null,
            badge: el.querySelector('.q-pool-badge')?.textContent.trim() || '', summary: el.querySelector('.q-sub')?.textContent.trim() || '',
            gridHeight: grid ? grid.getBoundingClientRect().height : null, gridColumns: grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length : 0,
            accounts: Array.from(el.querySelectorAll('.q-acc-chip')).map(chip => ({ name: (() => { const n = chip.querySelector('.q-acc-name')?.cloneNode(true); n?.querySelector('.q-acc-star')?.remove(); return n?.textContent.trim(); })(), pct: chip.querySelector('.q-acc-pct')?.textContent.trim(), active: chip.classList.contains('is-active'), level: Array.from(chip.classList).find(c => c.startsWith('lvl-')) || '', danger: getComputedStyle(chip.querySelector('.q-acc-pct')).color === getComputedStyle(document.documentElement).getPropertyValue('--danger').trim() })) };
        });
        const windows = Array.from(wrap.querySelectorAll('.q-window')).map(el => el.innerText.trim());
        return { text, names, ready, rings, windows, danger: getComputedStyle(document.documentElement).getPropertyValue('--danger').trim() };
      })()`);
      for (const name of UNLOGGED_NAMES) assert.ok(!q.text.includes(name), `${sc.tc.name}：#quotaWrap 泄露未登录服务 ${name}`);
      assert.ok(!q.text.includes('未登录'), `${sc.tc.name}：#quotaWrap 出现「未登录」占位`);
      assert.deepEqual(q.names.sort(), ['Antigravity', 'Factory Droid', 'Pi Coding Agent', 'WorkBuddy'], `${sc.tc.name}：有窗口额度服务不符`);
      assert.equal(q.rings.length, 4, `${sc.tc.name}：有窗口服务环数量不是 4`);
      assert.equal(q.ready.length, 2, `${sc.tc.name}：无窗口已登录服务 ready 数量不是 2`);
      assert.ok(q.ready.some(t => t.includes('Codex')), `${sc.tc.name}：Codex 网关未显示为已就绪`);
      assert.ok(q.ready.some(t => t.includes('Kimi Code')), `${sc.tc.name}：Kimi Code 未显示为已就绪`);
      for (const name of ['Codex', 'Kimi Code']) {
        assert.ok(!q.rings.some(r => r.name.includes(name)), `${sc.tc.name}：${name} 无窗口服务错误绘制额度环`);
      }
      assert.deepEqual(q.rings.map(r => [r.name, r.pct]), [['Antigravity', '20%'], ['Pi Coding Agent', '69%'], ['WorkBuddy', '77%'], ['Factory Droid', '95%']], `${sc.tc.name}：主环未按全池剩余百分比排序`);
      const wb = q.rings.find(r => r.name === 'WorkBuddy');
      assert.equal(wb.badge, '6 个账号', `${sc.tc.name}：WorkBuddy 缺少 6 账号徽章`);
      assert.equal(wb.summary, '活跃 htw · 共剩 14,820 积分', `${sc.tc.name}：WorkBuddy 全池摘要不符`);
      assert.equal(wb.accounts.length, 6, `${sc.tc.name}：WorkBuddy 微条数量不是 6`);
      assert.deepEqual(wb.accounts.map(a => a.name), ['htw', 'zyd', '小号', 'ghx', 'zs', 'hym'], `${sc.tc.name}：WorkBuddy 账号顺序或未登录过滤不符`);
      assert.deepEqual(wb.accounts.filter(a => a.active).map(a => a.name), ['htw'], `${sc.tc.name}：WorkBuddy 活跃账号不是 htw`);
      assert.equal(wb.accounts.find(a => a.name === 'htw')?.pct, '6%', `${sc.tc.name}：htw 卡内余量不是 6%`);
      assert.equal(wb.gridColumns, 2, `${sc.tc.name}：WorkBuddy 微条不是 2 列`);
      assert.ok(wb.gridHeight <= 105, `${sc.tc.name}：WorkBuddy 6 号微条网格高 ${wb.gridHeight}px > 105`);
      assert.ok(!q.text.includes('logged-out-must-not-render'), `${sc.tc.name}：账号池混入的未登录分号未过滤`);
      const agy = q.rings.find(r => r.name === 'Antigravity');
      assert.equal(agy.accounts.length, 2, `${sc.tc.name}：Antigravity 微条不是 2 枚`);
      assert.equal(agy.gridColumns, 2, `${sc.tc.name}：Antigravity 微条不是 2 列`);
      assert.equal(agy.accounts.find(a => a.active)?.name, '20X', `${sc.tc.name}：Antigravity 活跃账号不是 20X`);
      assert.equal(agy.summary, '活跃 20X · 2 号池 · 均余 20%', `${sc.tc.name}：Antigravity 全池摘要不符`);
      const pi = q.rings.find(r => r.name === 'Pi Coding Agent');
      assert.equal(pi.accounts.length, 2, `${sc.tc.name}：Pi 混合池微条不是 2 枚`);
      assert.equal(pi.gridColumns, 2, `${sc.tc.name}：Pi 微条不是 2 列`);
      assert.equal(pi.summary, '活跃 STEP · 可用 2/2', `${sc.tc.name}：Pi 全池摘要不符`);
      const piReady = pi.accounts.find(a => a.name === '默认账号');
      assert.equal(piReady?.pct, '已就绪', `${sc.tc.name}：Pi 无窗口账号未显示「已就绪」`);
      assert.equal(piReady?.level, 'lvl-none', `${sc.tc.name}：Pi 无窗口账号等级不是 none`);
      assert.equal(piReady?.danger, false, `${sc.tc.name}：Pi 无窗口账号被标成 0% 红警`);
      assert.ok(!pi.accounts.some(a => a.pct === '0%'), `${sc.tc.name}：Pi 无窗口账号出现假 0%`);
      for (const ring of q.rings.filter(r => /Codex|Kimi/.test(r.name))) assert.notEqual(ring.stroke, q.danger, `${sc.tc.name}：无窗口服务出现 danger 假红环`);
      for (const win of q.windows) {
        assert.ok(!win.endsWith(' ·'), `${sc.tc.name}：窗口胶囊以孤立 ' ·' 结尾「${win}」`);
        assert.ok(!/[·・•]\s*$/.test(win), `${sc.tc.name}：窗口胶囊以孤立分隔符结尾「${win}」`);
      }
      assert.ok(q.windows.some(t => /^5h 95%/.test(t)), `${sc.tc.name}：单号窗口未渲染为紧凑百分比胶囊`);
      return { loggedIn: 6, hiddenLoggedOut: 5, windowRings: q.rings.length, readyPills: q.ready.length, windows: q.windows, pools: q.rings.filter(r => r.accounts.length).map(r => ({ name: r.name, pct: r.pct, badge: r.badge, summary: r.summary, gridHeight: r.gridHeight, gridColumns: r.gridColumns, accounts: r.accounts })) };
    }

    async function assertBoard(sc, { lowload = false } = {}) {
      const common = await assertCommon(sc, ['#boardView', '.mon-grid', '#jobsPanel', '#relayPanel', '#eventsPanel', '#alertsPanel', '#quotaPanel']);
      const data = await sc.evalJs(`(() => {
        const cards = Array.from(document.querySelectorAll('#jobsWrap .job-card'));
        return {
          cards: cards.length, historyCards: cards.filter(el => el.classList.contains('is-history')).length,
          wideCards: cards.filter(el => el.classList.contains('is-wide')).map(el => ({ start: getComputedStyle(el).gridColumnStart, end: getComputedStyle(el).gridColumnEnd })),
          runningGaps: Array.from(document.querySelectorAll('#jobsWrap .job-live-time')).map(el => getComputedStyle(el).columnGap),
          waitingDots: document.querySelectorAll('#jobsWrap .job-state-dot.is-wait').length,
          nonRunningBlueDots: cards.filter(el => !el.querySelector('.mon-elapsed')).filter(el => el.querySelector('.pulse-dot')).length,
          badHistoryTime: cards.filter(el => !el.classList.contains('is-live') && /00:00/.test(el.innerText)).map(el => el.dataset.thread),
          subnodes: document.querySelectorAll('#jobsWrap .subagent-node').length,
          treeLinks: document.querySelectorAll('#jobsWrap svg.tree-svg path.tree-link').length,
          relayLinks: document.querySelectorAll('#relayWrap svg path.relay-link').length,
          relayRows: document.querySelectorAll('#relayWrap .relay-row').length,
          relayUpstreamBoxes: Array.from(document.querySelectorAll('#relayWrap .relay-row')).map(row => Array.from(row.querySelectorAll('.relay-upstream')).map(el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; })),
          relayOverlaps: Array.from(document.querySelectorAll('#relayWrap .relay-row')).flatMap((row, ri) => {
            const boxes = Array.from(row.querySelectorAll('.relay-upstream')).map(el => el.getBoundingClientRect()), pairs = [];
            for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
              const a = boxes[i], b = boxes[j];
              if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) pairs.push([ri, i, j]);
            }
            return pairs;
          }),
          relayStacked: Array.from(document.querySelectorAll('#relayWrap .relay-row')).every(row => {
            const ups = Array.from(row.querySelectorAll('.relay-upstream')).map(el => el.getBoundingClientRect());
            const bridge = row.querySelector('.relay-bridge').getBoundingClientRect(), down = row.querySelector('.relay-downstream').getBoundingClientRect();
            return ups.length > 0 && ups.every(r => r.bottom <= bridge.top + 0.5) && bridge.bottom <= down.top + 0.5;
          }),
          alertKinds: Array.from(document.querySelectorAll('#alertsWrap .alert-kind-tag')).map(el => el.textContent.trim()),
          alertItems: document.querySelectorAll('#alertsWrap .alert-item').length,
          events: document.querySelectorAll('#eventsWrap .event-item').length,
          firstEventTime: document.querySelector('#eventsWrap .event-ts')?.textContent.trim(),
          alertsCompact: document.getElementById('alertsPanel').classList.contains('is-compact-empty'),
          relaysCompact: document.getElementById('relayPanel').classList.contains('is-compact-empty'),
          alertsHeight: document.getElementById('alertsPanel').getBoundingClientRect().height,
          relaysHeight: document.getElementById('relayPanel').getBoundingClientRect().height,
        };
      })()`);
      assert.equal(data.cards, lowload ? 5 : 7, `${sc.tc.name}：作业卡数量 ${data.cards}`);
      if (lowload) {
        assert.equal(data.historyCards, 5, `${sc.tc.name}：低负载历史会话不是 5 条`);
        assert.equal(data.relayLinks, 0, `${sc.tc.name}：低负载接力不为空`);
        assert.equal(data.alertItems, 0, `${sc.tc.name}：低负载告警不为空`);
        assert.ok(data.alertsCompact && data.relaysCompact, `${sc.tc.name}：空告警/接力未收拢`);
        assert.ok(data.alertsHeight <= 96, `${sc.tc.name}：空告警面板高 ${data.alertsHeight}px > 96`);
        assert.ok(data.relaysHeight <= 96, `${sc.tc.name}：空接力面板高 ${data.relaysHeight}px > 96`);
      } else {
        assert.equal(data.subnodes, 3, `${sc.tc.name}：子代理节点不是 3`);
        assert.ok(data.treeLinks >= 3, `${sc.tc.name}：树形连线缺失`);
        assert.equal(data.relayLinks, 2, `${sc.tc.name}：接力连线不是 2`);
        assert.equal(data.relayRows, 1, `${sc.tc.name}：接力三栏结构行数不是 1`);
        assert.equal(data.relayUpstreamBoxes[0].length, 2, `${sc.tc.name}：多上游未独立成行`);
        assert.deepEqual(data.relayOverlaps, [], `${sc.tc.name}：上游节点边界框重叠 ${JSON.stringify(data.relayOverlaps)}`);
        if (sc.tc.width <= 640) assert.ok(data.relayStacked, `${sc.tc.name}：窄屏接力未按上游→箭头→下游纵向堆叠`);
        assert.deepEqual(data.alertKinds.sort(), ['待审批', '待回答', '待确认'].sort(), `${sc.tc.name}：告警中文化类型错误 ${data.alertKinds}`);
      }
      assert.deepEqual(data.badHistoryTime, [], `${sc.tc.name}：非运行作业卡出现 00:00 ${data.badHistoryTime}`);
      assert.equal(data.events, 6, `${sc.tc.name}：近期事件不是 6 条`);
      const expected = new Date(snapshots[lowload ? 'lowload' : 'active'].recent_events[0].ts * 1000 + 8 * 3600e3).toISOString().slice(11, 19);
      assert.equal(data.firstEventTime, expected, `${sc.tc.name}：东八区时间不符 ${data.firstEventTime} != ${expected}`);
      const quota = await assertQuotaContract(sc);
      const metrics = { visibleTextNoEngine: true, ...data, quota };
      if (sc.tc.width >= 768 && !lowload) {
        assert.equal(data.wideCards.length, 1, `${sc.tc.name}：含子代理作业卡未标记 is-wide`);
        assert.ok(data.wideCards.every(c => c.start === '1' && c.end === '-1'), `${sc.tc.name}：含子代理作业卡未跨满网格 ${JSON.stringify(data.wideCards)}`);
      }
      assert.ok(data.runningGaps.every(gap => gap === '5px'), `${sc.tc.name}：计时圆点间距不是 5px ${data.runningGaps}`);
      assert.equal(data.nonRunningBlueDots, 0, `${sc.tc.name}：非运行作业卡出现蓝色运行点`);
      if (!lowload) assert.ok(data.waitingDots >= 1, `${sc.tc.name}：待确认/待回答缺少琥珀状态点`);
      if (sc.tc.width === 1440) {
        const layout = await sc.evalJs(`(() => {
          const main = document.querySelector('.mon-col-main').getBoundingClientRect(), side = document.querySelector('.mon-col-side').getBoundingClientRect();
          return { mainBottom: main.bottom, sideBottom: side.bottom, bottomDelta: Math.abs(main.bottom - side.bottom) };
        })()`);
        assert.ok(layout.bottomDelta <= 48, `${sc.tc.name}：桌面双栏底差 ${layout.bottomDelta}px > 48`);
        metrics.columns = layout;
        if (sc.tc.theme === 'light') {
          const contrast = await sc.evalJs(`(() => {
            const parse = s => s.match(/[\\d.]+/g).slice(0, 3).map(Number);
            const lum = rgb => rgb.map(v => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
            const bg = parse(getComputedStyle(document.body).backgroundColor), card = parse(getComputedStyle(document.querySelector('.mon-panel')).backgroundColor);
            const l1 = lum(bg), l2 = lum(card);
            return { bodyBg: getComputedStyle(document.body).backgroundColor, panelBg: getComputedStyle(document.querySelector('.mon-panel')).backgroundColor, contrastRatio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05) };
          })()`);
          assert.notEqual(contrast.bodyBg, contrast.panelBg, `${sc.tc.name}：浅色 body 与卡片同色，融成死白`);
          assert.ok(contrast.contrastRatio >= 1.1, `${sc.tc.name}：浅色底卡对比不足 ${contrast.contrastRatio}`);
          metrics.lightContrast = contrast;
        }
      }
      if (sc.tc.width < 500) metrics.topbar = await assertPhoneTopbar(sc);
      metrics.layout = await assertCommon(sc, ['#boardView', '.mon-grid', '#jobsPanel', '#relayPanel', '#eventsPanel', '#alertsPanel', '#quotaPanel']);
      return metrics;
    }

    const canvasStats = sc => sc.evalJs(`(() => {
      const c = document.getElementById('orbitCanvas'), img = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let nonZero = 0, hash = 0; const buckets = new Set();
      for (let i = 0; i < img.length; i += 1024) { const r = img[i], g = img[i+1], b = img[i+2], a = img[i+3]; if (a > 8 && (r || g || b)) nonZero++; buckets.add(((r>>4)&15)+'-'+((g>>4)&15)+'-'+((b>>4)&15)+'-'+((a>>4)&15)); hash = (hash*131+r+g*7+b*13+a*3)|0; }
      return { w: c.width, h: c.height, nonZero, colors: buckets.size, hash: String(hash) };
    })()`);
    const clickOrbitNode = async (sc, id) => {
      const hit = await sc.evalJs(`(() => {
        const canvas = document.getElementById('orbitCanvas'), nd = window.TailMonitor.getOrbitNodes().find(n => n.id === ${JSON.stringify(id)});
        if (!nd) return null;
        const r = canvas.getBoundingClientRect(), x = r.left + nd.x, y = r.top + nd.y;
        canvas.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true }));
        const hovered = window.__MONITOR_DEBUG__.hasHover();
        canvas.dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, bubbles: true }));
        return { id: nd.id, x, y, label: nd.label, hovered };
      })()`);
      assert.ok(hit, `${sc.tc.name}：星体不可点击 ${id}`);
      assert.equal(hit.hovered, true, `${sc.tc.name}：星体悬停未命中 ${id}`);
      return hit;
    };
    const clickOrbitBlank = async sc => {
      const point = await sc.evalJs(`(() => {
        const canvas = document.getElementById('orbitCanvas'), r = canvas.getBoundingClientRect(), nodes = window.TailMonitor.getOrbitNodes();
        for (const [x, y] of [[8, 8], [r.width - 8, 8], [8, r.height - 8], [r.width - 8, r.height - 8], [r.width / 2, 8]]) {
          if (nodes.every(n => Math.hypot(n.x - x, n.y - y) > n.radius + 18)) {
            const clientX = r.left + x, clientY = r.top + y;
            canvas.dispatchEvent(new MouseEvent('mousemove', { clientX, clientY, bubbles: true }));
            canvas.dispatchEvent(new MouseEvent('click', { clientX, clientY, bubbles: true }));
            return { x: clientX, y: clientY };
          }
        }
        return null;
      })()`);
      assert.ok(point, `${sc.tc.name}：找不到安全空白点击点`);
    };
    const tooltipState = sc => sc.evalJs(`(() => { const t = document.getElementById('orbitTooltip'); if (!t || t.hidden) return null; const r = t.getBoundingClientRect(), s = document.getElementById('orbitStage').getBoundingClientRect(); return { text: t.innerText, left: r.left, top: r.top, right: r.right, bottom: r.bottom, stageLeft: s.left, stageTop: s.top, stageRight: s.right, stageBottom: s.bottom }; })()`);
    const tooltipWithinStage = t => t && t.left >= t.stageLeft && t.top >= t.stageTop && t.right <= t.stageRight && t.bottom <= t.stageBottom;

    async function assertOrbit(sc, { animate = false, interaction = false, reduced = false, legacy = false } = {}) {
      const common = await assertCommon(sc, ['#orbitView', '.orbit-layout', '#orbitStage', '#orbitHud']);
      await until(async () => (await sc.evalJs(`window.TailMonitor.getOrbitNodes().length`)) > 0, `${sc.tc.name} 星盘节点`);
      const hud = await sc.evalJs(`(() => {
        const rings = Array.from(document.querySelectorAll('#hudRings .hud-ring')).map(el => ({ name: el.querySelector('.hud-ring-name')?.textContent.trim(), pct: el.querySelector('.hud-ring-remaining')?.textContent.trim(), status: el.querySelector('.hud-ring-status')?.textContent.trim(), stroke: el.querySelector('.q-ring-val') ? getComputedStyle(el.querySelector('.q-ring-val')).stroke : null }));
        const text = document.getElementById('hudRings').innerText;
        const readyNames = Array.from(document.querySelectorAll('#hudRings .hud-ring-name')).map(el => el.textContent);
        return { rings, text, readyNames, pills: document.querySelectorAll('#hudPills .hud-pill').length };
      })()`);
      assert.equal(hud.rings.length, 4, `${sc.tc.name}：HUD 环不是 4 个`);
      for (const name of UNLOGGED_NAMES) assert.ok(!hud.text.includes(name), `${sc.tc.name}：HUD 泄露未登录服务 ${name}`);
      for (const name of ['Codex', 'Kimi Code']) assert.ok(!hud.readyNames.some(n => n.includes(name)), `${sc.tc.name}：HUD 为无窗口服务 ${name} 绘制假额度环`);
      assert.ok(!hud.readyNames.some(n => n.includes('Codex') && n.includes('0%')), `${sc.tc.name}：HUD 出现 Codex 假 0% 环`);
      assert.ok(!hud.readyNames.some(n => n.includes('Kimi') && n.includes('0%')), `${sc.tc.name}：HUD 出现 Kimi 假 0% 环`);
      assert.deepEqual(hud.rings.map(r => [r.name, r.pct]), [['Antigravity', '20%'], ['Pi Coding Agent', '69%'], ['WorkBuddy', '77%'], ['Factory Droid', '95%']], `${sc.tc.name}：HUD 未展示全池百分比`);
      assert.equal(hud.rings.find(r => r.name.includes('WorkBuddy'))?.status, '6 号池 · 活跃 htw', `${sc.tc.name}：HUD 未展示 WorkBuddy 6 号池与活跃 htw`);
      assert.equal(hud.rings.find(r => r.name.includes('Antigravity'))?.status, '2 号池 · 活跃 20X', `${sc.tc.name}：HUD 未展示 Antigravity 2 号池与活跃 20X`);
      assert.ok(hud.pills >= 3, `${sc.tc.name}：HUD 状态胶囊缺失`);

      const model = await sc.evalJs(`window.TailMonitor.getOrbitSnapshot()`);
      const nodes = await sc.evalJs(`window.TailMonitor.getOrbitNodes()`);
      const planetIds = new Set(model.planets.map(p => p.id));
      assert.equal(model.planets.length, 4, `${sc.tc.name}：活跃主星数量不符 ${model.planets.length}`);
      assert.ok(!nodes.some(n => n.id === 'planet:droid'), `${sc.tc.name}：纯待命 Factory Droid 未隐藏`);
      assert.ok(model.satellites.length >= 8, `${sc.tc.name}：并行卫星不足 ${model.satellites.length}`);
      assert.ok(model.satellites.every(s => planetIds.has(s.planet_id) && planetIds.has(s.parent_planet_id) && s.planet_id === s.parent_planet_id), `${sc.tc.name}：卫星主星归属错误`);
      const aggregates = nodes.filter(n => n.kind === 'aggregate');
      const placement = await sc.evalJs(`(() => {
        const planets = window.TailMonitor.getOrbitNodes().filter(n => n.kind === 'planet');
        const pmap = new Map(planets.map(p => [p.id, p]));
        const describe = n => {
          const p = pmap.get(n.planet_id); if (!p) return null;
          const angle = (Math.atan2(n.y - p.y, n.x - p.x) * 180 / Math.PI + 360) % 360;
          return { id: n.id, kind: n.kind, label: n.label, angle, dx: n.x - p.x, dy: n.y - p.y, titleClear: n.y + n.radius < p.y + p.radius + 20 };
        };
        return window.TailMonitor.getOrbitNodes().filter(n => n.kind === 'satellite' || n.kind === 'aggregate').map(describe).filter(Boolean);
      })()`);
      assert.ok(placement.length > 0, `${sc.tc.name}：没有可核验的卫星布局`);
      assert.ok(placement.every(n => n.angle <= 35 || n.angle >= 145), `${sc.tc.name}：卫星进入主星下方文字扇区 ${JSON.stringify(placement.filter(n => n.angle > 35 && n.angle < 145))}`);
      assert.ok(placement.every(n => n.titleClear), `${sc.tc.name}：卫星或聚合点压住主星标题 ${JSON.stringify(placement.filter(n => !n.titleClear))}`);
      for (const aggregate of placement.filter(n => n.kind === 'aggregate')) {
        assert.ok(aggregate.angle >= 300 && aggregate.angle <= 340 && aggregate.dx > 0 && aggregate.dy < 0, `${sc.tc.name}：聚合点未固定右上安全角 ${JSON.stringify(aggregate)}`);
        assert.match(aggregate.label, /^\+\d+$/, `${sc.tc.name}：聚合点缺少 +N 小字`);
      }
      if (!legacy) {
        assert.ok(aggregates.length >= 1 && aggregates.some(n => /^\+/.test(n.label)), `${sc.tc.name}：超过上限的卫星未聚合`);
        assert.ok(model.planets.some(p => p.hidden_satellites > 0), `${sc.tc.name}：主星未记录聚合隐藏卫星`);
        if (sc.tc.width < 560) assert.ok(nodes.filter(n => n.kind === 'satellite').length <= model.planets.length * 3, `${sc.tc.name}：窄屏卫星超过防拥挤上限`);
      }

      const curves = await sc.evalJs(`window.TailMonitor.getOrbitStreamCurves().map(c => ({ id: c.stream.id, kind: c.stream.kind, same: c.same, fromId: c.stream.from_id, toId: c.stream.to_id, x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, cx: c.cx, cy: c.cy }))`);
      const dispatch = curves.find(c => c.id === (legacy ? '' : 'stream:dispatch'));
      const review = curves.find(c => c.id === (legacy ? '' : 'stream:review'));
      if (!legacy) {
        for (const kind of ['dispatch', 'review', 'rework', 'return', 'relay']) assert.ok(curves.some(c => c.kind === kind), `${sc.tc.name}：缺少 ${kind} 光流`);
        assert.ok(dispatch && review, `${sc.tc.name}：往返光流缺失`);
        const chordX = dispatch.x1 - dispatch.x0, chordY = dispatch.y1 - dispatch.y0;
        const cross = c => chordX * (c.cy - (dispatch.y0 + dispatch.y1) / 2) - chordY * (c.cx - (dispatch.x0 + dispatch.x1) / 2);
        assert.ok(cross(dispatch) * cross(review) < 0, `${sc.tc.name}：往返贝塞尔控制点未分居弦法线两侧`);
        assert.ok(Math.hypot(dispatch.cx - review.cx, dispatch.cy - review.cy) > 8, `${sc.tc.name}：往返贝塞尔控制点重叠`);
        const same = curves.find(c => c.id === 'stream:same');
        assert.ok(same && same.same && same.fromId === 'planet:workbuddy' && same.toId === 'sat:workbuddy:same', `${sc.tc.name}：同 CLI 自派曲线未连接主星与对应卫星`);
        const returned = model.satellites.find(s => s.id === 'sat:workbuddy:return');
        assert.ok(returned?.is_recent_terminal && returned.finished_at > 0, `${sc.tc.name}：缺少近 60 秒终态回执卫星`);
      } else {
        assert.ok(model.streams.length > 0, `${sc.tc.name}：旧快照未合成光流`);
      }

      const canvas = await until(async () => { const value = await canvasStats(sc); return value.nonZero >= 50 && value.colors >= 5 ? value : null; }, `${sc.tc.name} 星盘首帧像素`, 5000);
      assert.ok(canvas.w > 0 && canvas.h > 0 && canvas.nonZero >= 50 && canvas.colors >= 5, `${sc.tc.name}：星盘画布近乎空白 ${JSON.stringify(canvas)}`);
      const drawnLabels = await sc.evalJs(`window.__orbitFillTexts || []`);
      assert.ok(!drawnLabels.includes('Factory Droid'), `${sc.tc.name}：纯待命 Factory Droid 仍被绘制`);
      assert.ok(!drawnLabels.includes('R2'), `${sc.tc.name}：卫星头顶仍绘制 R2 浮字`);
      assert.ok(!drawnLabels.includes('审'), `${sc.tc.name}：卫星头顶仍绘制审阅浮字`);
      assert.ok(!drawnLabels.includes('会'), `${sc.tc.name}：主会话卫星仍绘制孤立「会」字`);
      if (sc.tc.width >= 560) {
        for (const planet of model.planets) assert.ok(drawnLabels.includes(planet.label), `${sc.tc.name}：主星标签被截断 ${planet.label}`);
      }
      const metrics = { ...hud, canvas: { w: canvas.w, h: canvas.h, nonZero: canvas.nonZero, colors: canvas.colors }, planets: model.planets.length, satellites: model.satellites.length, streams: model.streams.length, aggregates: aggregates.length, safeSatellitePlacement: true };
      if (reduced) {
        assert.equal(await sc.evalJs(`window.TailMonitor.isReducedMotion()`), true, `${sc.tc.name}：reduce 媒体特性未生效`);
        assert.equal(await sc.evalJs(`window.TailMonitor.isAnimationPaused()`), true, `${sc.tc.name}：reduce 场景未停绘`);
        const before = await canvasStats(sc); await pause(350); const after = await canvasStats(sc);
        assert.equal(after.hash, before.hash, `${sc.tc.name}：reduce 场景像素帧仍在变化`);
        assert.equal(await sc.evalJs(`window.TailMonitor.getOrbitPacketCount()`), 0, `${sc.tc.name}：reduce 场景仍生成动态光包`);
        metrics.reducedMotionStatic = true;
      }
      if (animate) {
        await until(async () => (await sc.evalJs(`window.TailMonitor.getOrbitPacketCount()`)) > 0, `${sc.tc.name} 动态光包`, 5000);
        await until(async () => (await sc.evalJs(`window.TailMonitor.getOrbitRippleCount()`)) > 0, `${sc.tc.name} 到站波纹`, 5000);
        const effectSamples = [];
        for (let i = 0; i < 4; i++) { effectSamples.push(await sc.evalJs(`({ packets: window.TailMonitor.getOrbitPacketCount(), ripples: window.TailMonitor.getOrbitRippleCount() })`)); await pause(120); }
        assert.ok(effectSamples.every(x => x.packets <= 28 && x.ripples <= 10), `${sc.tc.name}：光包或波纹超过上限 ${JSON.stringify(effectSamples)}`);
        const n1 = await sc.evalJs(`window.TailMonitor.getOrbitNodes()`);
        const frame1 = await canvasStats(sc);
        const animStart = await sc.evalJs(`window.TailMonitor.getAnimTime()`); await pause(450);
        const next = await sc.evalJs(`(() => { const c = document.getElementById('orbitCanvas'), img = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let hash = 0; for (let i = 0; i < img.length; i += 1024) hash = (hash*131+img[i]+img[i+1]*7+img[i+2]*13+img[i+3]*3)|0; return { hash: String(hash), nodes: window.TailMonitor.getOrbitNodes(), animTime: window.TailMonitor.getAnimTime() }; })()`);
        const animDeltaSec = next.animTime - animStart;
        const nextById = new Map(next.nodes.map(n => [n.id, n]));
        let maxNodeDisplacement = 0, maxPlanetDisplacement = 0, maxSatelliteDisplacement = 0;
        for (const before of n1) {
          const after = nextById.get(before.id);
          assert.ok(after, `${sc.tc.name}：450ms 内星体节点消失 ${before.id}`);
          const distance = Math.hypot(after.x - before.x, after.y - before.y);
          maxNodeDisplacement = Math.max(maxNodeDisplacement, distance);
          if (before.kind === 'planet') maxPlanetDisplacement = Math.max(maxPlanetDisplacement, distance);
          else maxSatelliteDisplacement = Math.max(maxSatelliteDisplacement, distance);
        }
        assert.equal(next.nodes.length, n1.length, `${sc.tc.name}：450ms 内星体节点数量变化`);
        assert.ok(maxNodeDisplacement <= 0.5, `${sc.tc.name}：主星或卫星未稳态锚定，最大位移 ${maxNodeDisplacement.toFixed(3)}px`);
        const pixelHashAdvanced = next.hash !== frame1.hash;
        assert.ok(pixelHashAdvanced, `${sc.tc.name}：光流/呼吸像素帧未推进`);
        assert.ok(animDeltaSec >= 0.1 && animDeltaSec <= 1.5, `${sc.tc.name}：animTime 非秒级推进，450ms 增量 ${animDeltaSec}`);
        metrics.animationAdvanced = true;
        metrics.animTime = { windowMs: 450, deltaSec: animDeltaSec };
        metrics.stableAnchors = { windowMs: 450, sampleCount: n1.length, maxNodeDisplacement, maxPlanetDisplacement, maxSatelliteDisplacement, pixelHashAdvanced };
        metrics.effectSamples = effectSamples;
      }
      if (interaction || reduced) {
        const planetHit = await clickOrbitNode(sc, 'planet:workbuddy');
        assert.equal(await sc.evalJs(`window.TailMonitor.getOrbitSelection()`), planetHit.id, `${sc.tc.name}：主星点击未锁定选中`);
        const planetTip = await until(async () => { const tip = await tooltipState(sc); return tooltipWithinStage(tip) ? tip : null; }, `${sc.tc.name} 主星浮卡`);
        for (const text of ['全池剩余', '账号池', '活跃 / 子代理', '最近收发']) assert.ok(planetTip.text.includes(text), `${sc.tc.name}：主星浮卡缺少 ${text}`);
        assert.ok(planetTip.left >= planetTip.stageLeft && planetTip.top >= planetTip.stageTop && planetTip.right <= planetTip.stageRight && planetTip.bottom <= planetTip.stageBottom, `${sc.tc.name}：主星浮卡越界 ${JSON.stringify(planetTip)}`);
        const satelliteId = nodes.find(n => n.kind === 'satellite')?.id;
        assert.ok(satelliteId, `${sc.tc.name}：没有可见卫星`);
        const satelliteHit = await clickOrbitNode(sc, satelliteId);
        assert.equal(await sc.evalJs(`window.TailMonitor.getOrbitSelection()`), satelliteHit.id, `${sc.tc.name}：卫星点击未锁定选中`);
        const satelliteTip = await until(async () => { const tip = await tooltipState(sc); return tooltipWithinStage(tip) ? tip : null; }, `${sc.tc.name} 卫星浮卡`);
        for (const text of ['归属主星', '主星额度', '最近收发']) assert.ok(satelliteTip.text.includes(text), `${sc.tc.name}：卫星浮卡缺少 ${text}`);
        assert.ok(satelliteTip.left >= satelliteTip.stageLeft && satelliteTip.top >= satelliteTip.stageTop && satelliteTip.right <= satelliteTip.stageRight && satelliteTip.bottom <= satelliteTip.stageBottom, `${sc.tc.name}：卫星浮卡越界 ${JSON.stringify(satelliteTip)}`);
        await clickOrbitBlank(sc);
        assert.equal(await sc.evalJs(`window.TailMonitor.getOrbitSelection()`), null, `${sc.tc.name}：点击空白未清除选中`);
        assert.equal(await sc.evalJs(`document.getElementById('orbitTooltip').hidden`), true, `${sc.tc.name}：点击空白未隐藏浮卡`);
        metrics.interaction = { planet: planetHit.id, satellite: satelliteHit.id, blankCleared: true };
      }
      if (sc.tc.width < 500) metrics.topbar = await assertPhoneTopbar(sc);
      metrics.layout = await assertCommon(sc, ['#orbitView', '.orbit-layout', '#orbitStage', '#orbitHud']);
      return metrics;
    }

    async function runScene(tc, view, filename, options = {}) {
      const sc = await openScene(tc);
      try {
        const params = new URLSearchParams();
        if (view === 'orbit') params.set('view', 'orbit');
        if (tc.lowload) params.set('scenario', 'lowload');
        else if (tc.scenario) params.set('scenario', tc.scenario);
        await sc.nav(`${origin}/monitor${params.size ? '?' + params.toString() : ''}`);
        await waitReady(sc, view);
        if (view === 'board') await until(async () => (await sc.evalJs(`document.querySelectorAll('#quotaWrap .quota-item').length`)) === 4, `${tc.name} 额度渲染`);
        const metrics = view === 'board' ? await assertBoard(sc, options) : await assertOrbit(sc, options);
        if (tc.theme === 'light') {
          const theme = await sc.evalJs(`({ attr: document.documentElement.dataset.theme, api: window.TailMonitor.getState().theme, meta: document.getElementById('metaThemeColor').content })`);
          assert.deepEqual(theme, { attr: 'light', api: 'light', meta: '#edf1f6' }, `${tc.name}：浅色主题未生效`);
          metrics.theme = theme;
        }
        assert.equal(sc.errors.length, 0, `${tc.name}：控制台错误 ${sc.errors.join(' | ')}`);
        metrics.errors = sc.errors.length;
        metrics.shot = await sc.shot(filename);
        report.scenes.push({ name: tc.name, viewport: `${tc.width}x${tc.height}`, theme: tc.theme, view, passed: true, ...metrics });
        console.log(`通过  ${tc.name}  ${tc.width}x${tc.height} ${tc.theme}/${view}${metrics.columns ? '  双栏底差 ' + metrics.columns.bottomDelta.toFixed(1) + 'px' : ''}`);
        return { sc, metrics };
      } finally { await sc.close(); }
    }

    /* 桌面暗色：完整看板 → 星盘 → 看板交互回归（保留原验收链路） */
    {
      const tc = { name: 'desktop_dark_board', width: 1440, height: 900, theme: 'dark' };
      const sc = await openScene(tc);
      try {
        await sc.nav(`${origin}/monitor`); await waitReady(sc, 'board');
        await until(async () => (await sc.evalJs(`document.querySelectorAll('#quotaWrap .quota-item').length`)) === 4, '暗色额度渲染');
        const boardMetrics = await assertBoard(sc);
        const live = await until(async () => sc.evalJs(`window.TailMonitor.getState().channel`).then(v => v === 'live' ? v : null), 'WS 实时');
        const degrade = await sc.evalJs(`({ hidden: document.getElementById('degradeBar').hidden, display: getComputedStyle(document.getElementById('degradeBar')).display })`);
        assert.equal(live, 'live'); assert.equal(degrade.hidden, true); assert.equal(degrade.display, 'none');
        boardMetrics.liveChannel = live; boardMetrics.degradeBarDisplay = degrade.display;
        const before = await sc.evalJs(`getComputedStyle(document.getElementById('segThumb')).transform`);
        await sc.evalJs(`document.querySelector('.seg-btn[data-view="orbit"]').click()`);
        await until(async () => sc.evalJs(`location.search.includes('view=orbit') && !document.getElementById('orbitView').hidden`), '切入星盘');
        const after = await until(async () => sc.evalJs(`getComputedStyle(document.getElementById('segThumb')).transform`).then(v => v !== before ? v : null), '滑块移动', 4000);
        assert.notEqual(after, before);
        const orbitMetrics = await assertOrbit(sc, { animate: true, interaction: true });
        orbitMetrics.thumbMoved = true; orbitMetrics.urlQuery = 'view=orbit';
        assert.equal(sc.errors.length, 0, `桌面暗色控制台错误 ${sc.errors.join(' | ')}`);
        // 必须先拍星盘，再切回真正看板；避免把 orbit 视图误存为 desktop_dark_board.png。
        orbitMetrics.shot = await sc.shot('desktop_dark_orbit.png');
        await pause(500);
        const hiddenSnapshotCount = snapshotHeaders.length;
        await sc.evalJs(`Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange'));`);
        assert.equal(await sc.evalJs(`window.TailMonitor.isAnimationPaused()`), true, '页面隐藏后未停绘');
        await pause(150);
        const hiddenFrame1 = await canvasStats(sc);
        await pause(350);
        const hiddenFrame2 = await canvasStats(sc);
        assert.equal(hiddenFrame2.hash, hiddenFrame1.hash, '隐藏态画布仍在变化');
        for (const socket of sockets) send(socket, { type: 'events_snapshot', ts: Math.floor(Date.now() / 1000) });
        await pause(650);
        assert.equal(snapshotHeaders.length, hiddenSnapshotCount, `隐藏态 WS 推送触发额外快照 ${snapshotHeaders.length - hiddenSnapshotCount} 次`);
        orbitMetrics.hiddenGuard = { stoppedDraw: true, wsPushSnapshotDelta: 0 };
        await sc.evalJs(`delete document.hidden; document.dispatchEvent(new Event('visibilitychange'));`);
        await until(async () => sc.evalJs(`!window.TailMonitor.isAnimationPaused()`), '恢复可见后动画');
        await sc.evalJs(`document.querySelector('.seg-btn[data-view="board"]').click()`);
        await until(async () => sc.evalJs(`location.search.includes('view=board') && window.TailMonitor.isAnimationPaused()`), '切回看板停绘');
        const back = await until(async () => sc.evalJs(`getComputedStyle(document.getElementById('segThumb')).transform`).then(v => v !== after ? v : null), '滑块回移', 4000);
        assert.notEqual(back, after);
        orbitMetrics.pausedOnHidden = true; orbitMetrics.resumedOnVisible = true; orbitMetrics.backToBoard = true;
        await until(async () => sc.evalJs(`window.TailMonitor.getState().view === 'board' && !document.getElementById('boardView').hidden && document.querySelectorAll('#quotaWrap .quota-item').length === 4`), '看板截图前渲染');
        await sc.evalJs(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
        boardMetrics.shot = await sc.shot('desktop_dark_board.png');
        assert.equal(sc.errors.length, 0, `桌面暗色交互后控制台错误 ${sc.errors.join(' | ')}`);
        report.scenes.push({ name: 'desktop_dark_board', viewport: '1440x900', theme: 'dark', view: 'board', passed: true, ...boardMetrics });
        report.scenes.push({ name: 'desktop_dark_orbit', viewport: '1440x900', theme: 'dark', view: 'orbit', passed: true, ...orbitMetrics });
        console.log('通过  desktop_dark_board + desktop_dark_orbit  1440x900 dark（含完整交互）');
      } finally { await sc.close(); }
    }

    await runScene({ name: 'desktop_light_board', width: 1440, height: 900, theme: 'light' }, 'board', 'desktop_light_board.png');
    await runScene({ name: 'desktop_light_lowload_board', width: 1440, height: 900, theme: 'light', lowload: true }, 'board', 'desktop_light_lowload_board.png', { lowload: true });
    await runScene({ name: 'desktop_light_orbit', width: 1440, height: 900, theme: 'light' }, 'orbit', 'desktop_light_orbit.png', { animate: true, interaction: true });
    await runScene({ name: 'ipad_landscape_dark_orbit', width: 1180, height: 820, theme: 'dark', touch: true }, 'orbit', 'ipad_landscape_dark_orbit.png', { animate: true });
    await runScene({ name: 'ipad_landscape_light_orbit', width: 1180, height: 820, theme: 'light', touch: true }, 'orbit', 'ipad_landscape_light_orbit.png', { animate: true });
    await runScene({ name: 'ipad_portrait_board', width: 820, height: 1180, theme: 'dark', touch: true }, 'board', 'ipad_portrait_board.png');
    await runScene({ name: 'ipad_portrait_dark_orbit', width: 820, height: 1180, theme: 'dark', touch: true }, 'orbit', 'ipad_portrait_dark_orbit.png', { animate: true });
    await runScene({ name: 'ipad_portrait_light_orbit', width: 820, height: 1180, theme: 'light', touch: true }, 'orbit', 'ipad_portrait_light_orbit.png', { animate: true });
    await runScene({ name: 'mobile_dark_board', width: 390, height: 844, theme: 'dark', touch: true }, 'board', 'mobile_dark_board.png');
    await runScene({ name: 'mobile_dark_orbit', width: 390, height: 844, theme: 'dark', touch: true }, 'orbit', 'mobile_dark_orbit.png', { animate: true, interaction: true });
    await runScene({ name: 'mobile_light_board', width: 390, height: 844, theme: 'light', touch: true }, 'board', 'mobile_light_board.png');
    await runScene({ name: 'mobile_light_orbit', width: 390, height: 844, theme: 'light', touch: true }, 'orbit', 'mobile_light_orbit.png', { animate: true, interaction: true });
    await runScene({ name: 'desktop_dark_reduced_orbit', width: 1440, height: 900, theme: 'dark', reducedMotion: true }, 'orbit', 'desktop_dark_reduced_orbit.png', { reduced: true, interaction: true });
    await runScene({ name: 'desktop_dark_legacy_orbit', width: 1440, height: 900, theme: 'dark', scenario: 'legacy' }, 'orbit', 'desktop_dark_legacy_orbit.png', { legacy: true });

    // 视图记忆：切到 orbit 后无查询参数重载仍恢复；显式 board 必须优先并覆写记忆。
    {
      const tc = { name: 'desktop_dark_view_memory', width: 1440, height: 900, theme: 'dark' };
      const sc = await openScene(tc);
      try {
        await sc.nav(`${origin}/monitor`); await waitReady(sc, 'board');
        await sc.evalJs(`document.querySelector('.seg-btn[data-view="orbit"]').click()`);
        await until(async () => sc.evalJs(`window.TailMonitor.getState().view === 'orbit' && location.search.includes('view=orbit')`), '视图记忆写入');
        assert.equal(await sc.evalJs(`localStorage.getItem('tailai_monitor_last_view')`), 'orbit');
        await sc.nav(`${origin}/monitor`); await waitReady(sc, 'orbit');
        assert.equal(await sc.evalJs(`window.TailMonitor.getState().view`), 'orbit', '无 ?view 重载未恢复 orbit');
        const metrics = await assertOrbit(sc);
        metrics.shot = await sc.shot('desktop_dark_view_memory_orbit.png');
        // 同一场景内追加全站空闲契约，保持总场景数 17：仅中央一颗休眠占位星。
        await sc.nav(`${origin}/monitor?view=orbit&scenario=lowload`); await waitReady(sc, 'orbit');
        await until(async () => (await sc.evalJs(`window.TailMonitor.getOrbitNodes().length`)) === 1, '全空态单颗占位星');
        const empty = await sc.evalJs(`({ model: window.TailMonitor.getOrbitSnapshot(), nodes: window.TailMonitor.getOrbitNodes(), texts: window.__orbitFillTexts })`);
        assert.equal(empty.model.planets.length, 1, '全空态主星不是 1 颗');
        assert.equal(empty.model.planets[0].isEmptyPlaceholder, true, '全空态缺少休眠占位标记');
        assert.equal(empty.model.planets[0].label, '当前无活跃任务', '全空态文案不符');
        assert.equal(empty.model.satellites.length, 0, '全空态残留卫星');
        assert.equal(empty.model.streams.length, 0, '全空态残留光流');
        assert.equal(empty.nodes[0].kind, 'planet', '全空态占位节点类型错误');
        const stage = await sc.evalJs(`(() => { const r = document.getElementById('orbitStage').getBoundingClientRect(); return { w: r.width, h: r.height }; })()`);
        assert.ok(Math.abs(empty.nodes[0].x - stage.w / 2) <= 1 && Math.abs(empty.nodes[0].y - (stage.h / 2 - 2)) <= 1, '全空态占位星未居中');
        assert.ok(empty.texts.includes('静') && empty.texts.includes('当前无活跃任务') && empty.texts.includes('待命中'), '全空态休眠文案缺失');
        metrics.emptyOrbit = { planets: 1, satellites: 0, streams: 0, centered: true };
        await sc.nav(`${origin}/monitor?view=board`); await waitReady(sc, 'board');
        assert.equal(await sc.evalJs(`localStorage.getItem('tailai_monitor_last_view')`), 'board', '显式 board 未覆写视图记忆');
        assert.equal(await sc.evalJs(`window.TailMonitor.getState().view`), 'board');
        metrics.explicitBoardOverride = true;
        assert.equal(sc.errors.length, 0, `${tc.name}：控制台错误 ${sc.errors.join(' | ')}`);
        report.scenes.push({ name: tc.name, viewport: '1440x900', theme: 'dark', view: 'orbit', passed: true, ...metrics });
        console.log('通过  desktop_dark_view_memory  1440x900 dark（无参数恢复 orbit，显式 board 覆写）');
      } finally { await sc.close(); }
    }

    assert.equal(writeRequests.length, 0, `捕获到非法写请求 ${writeRequests.length} 次`);
    assert.ok(snapshotHeaders.length >= 17, `快照请求过少：${snapshotHeaders.length}`);
    assert.equal(snapshotHeaders.filter(h => h['x-tailai-monitor-readonly'] !== '1').length, 0, '存在未携带只读头的快照请求');
    assert.equal(requestLog.filter(r => !['GET', 'HEAD', 'OPTIONS'].includes(r.method)).length, 0, '存在非只读请求');
    assert.equal(report.scenes.length, 17, `场景通过数不是 17：${report.scenes.length}`);
    report.server = { snapshotRequests: snapshotHeaders.length, totalRequests: requestLog.length, writeRequests: 0, readonlyHeaderOk: true };
    report.passed = true;
    await fs.writeFile(path.join(verifyDir, 'report.json'), JSON.stringify(report, null, 2));
    console.log(`通过  副屏监工 ${report.scenes.length} 组场景真实 Chromium 端到端验收｜快照 ${snapshotHeaders.length} 次全部只读、写请求 0、控制台错误 0、截图 ${report.scenes.length} 张`);
    console.log(`取证目录  ${verifyDir}`);
  } finally {
    listeners.clear(); pending.clear();
    try { for (const s of sockets) s.destroy(); } catch (_) {}
    try { cdp && cdp.close(); } catch (_) {}
    try { browser && browser.kill('SIGKILL'); } catch (_) {}
    try { server.close(); } catch (_) {}
    try { for (const s of sockets) s.destroy(); } catch (_) {}
    if (profile) await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(async err => {
  console.error(err);
  if (activeReport) {
    activeReport.passed = false;
    activeReport.error = err.stack || String(err);
    await fs.writeFile(path.join(verifyDir, 'report.json'), JSON.stringify(activeReport, null, 2)).catch(() => {});
  }
  process.exitCode = 1;
});
