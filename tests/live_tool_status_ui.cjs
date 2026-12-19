'use strict';
// 回复末尾持续实时状态栏与全引擎具体工具名提炼专项测试。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const modules = ['00_state_markdown', '10_shell_threads', '20_messages_modes', '30_usage_analytics',
  '40_settings_history', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap', '90_events_init'];
const source = "(() => {\n'use strict';\n" + modules
  .map(name => fs.readFileSync(path.join(root, 'static/src', name + '.js'), 'utf8')).join('') +
  `\nreturn {state, renderCard, renderToolStep, describeToolAction, computeLiveStatusModel,
    messageLastProgressAt, streamCardMeta, updateCard, cards, ensureStageMetrics};})();`;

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
    document: { hidden: false, documentElement: { dataset: {}, style: { setProperty() {} }, getAttribute: () => null }, getElementById: () => element(), querySelector: () => null, querySelectorAll: () => [], createElement: () => element() },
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
  const nowSec = Date.now() / 1000;
  return {
    id: 2769, role: 'assistant', engine: 'codex', model: 'gpt-6.2-astra',
    status: 'streaming', created_at: nowSec - 324,
    content: ('三端真机验收是否有现成的设备测试入口？\n- 没有可连接真机\n- 有现成设备入口').repeat(13),
    thinking: '', tool_events: [], stage_metrics: {}, ...overrides,
  };
}

function main() {
  const rt = boot();

  // 1. 全引擎具体工具名提炼与凭据脱敏
  assert.equal(
    rt.describeToolAction({ title: 'Tool: read_file', detail: JSON.stringify({ Path: '/opt/crewdeck/static/src/20_messages_modes.js' }) }).label,
    '正在读取 src/20_messages_modes.js'
  );
  assert.equal(
    rt.describeToolAction({ title: 'Tool: run_command', detail: JSON.stringify({ CommandLine: 'pytest -q', toolSummary: '执行前端回归测试' }) }).label,
    '正在执行：执行前端回归测试'
  );
  assert.match(
    rt.describeToolAction({
      title: '/bin/bash -lc "timeout 75 env PYTHONDONTWRITEBYTECODE=1 .venv/bin/pytest -q tests/test_auth_login.py"',
      detail: '{"type": "commandExecution", "command": "/bin/bash -lc \\"timeout 75 .venv/bin/pytest -q\\""}',
    }).label,
    /^正在运行测试：\.venv\/bin\/pytest -q/
  );
  assert.equal(
    rt.describeToolAction({
      title: 'fileChange',
      detail: JSON.stringify({ type: 'fileChange', changes: [{ path: '/opt/crewdeck/static/src/20_messages_modes.js' }, { path: '/opt/crewdeck/static/app.css' }] }),
    }).label,
    '正在编辑 src/20_messages_modes.js 等 2 个文件'
  );
  assert.equal(
    rt.describeToolAction({
      title: 'subAgentActivity',
      detail: JSON.stringify({ type: 'subAgentActivity', kind: 'interacted', agentPath: '/root/model_api' }),  // privacy-audit: ignore
    }).label,
    '正在与子代理交互（model_api）'
  );
  assert.equal(
    rt.describeToolAction({
      title: 'subAgentActivity',
      detail: '{"type": "subAgentActivity", "kind": "spawned", "agentPath": "/root/frontend_worker", "truncated": "abc',  // privacy-audit: ignore
    }).label,
    '正在委派子代理（frontend_worker）'
  );
  assert.equal(
    rt.describeToolAction({ title: 'Tool: ViewImage', detail: JSON.stringify({ image_path: '/tmp/shot/1440.png' }) }).label,
    '正在查看图片 shot/1440.png'
  );
  assert.equal(
    rt.describeToolAction({ title: 'Tool: WaitForScript', detail: '{}' }).label,
    '正在等待脚本结果'
  );
  assert.equal(
    rt.describeToolAction({ title: 'custom_probe_tool', detail: '{}' }).label,
    '正在调用 custom_probe_tool'
  );
  const redacted = rt.describeToolAction({
    title: 'bash',
    detail: JSON.stringify({ command: 'curl -H "Authorization: Bearer secret_tok_123" -e API_KEY=topsecret https://example.test' }),
  }).label;
  assert.doesNotMatch(redacted, /secret_tok_123|topsecret/, '状态栏摘要必须脱敏凭据');
  assert.match(redacted, /\*\*\*/);

  // 2. renderToolStep 兼容 Codex 原始命令、驼峰 fileChange 与 subAgentActivity
  const subStepHtml = rt.renderToolStep({
    tool: { id: 's1', title: 'subAgentActivity', status: 'running', detail: JSON.stringify({ type: 'subAgentActivity', kind: 'interacted', agentPath: '/root/model_api', model: 'gpt-6.2-astra' }) },  // privacy-audit: ignore
    index: 0,
  }, () => '', '', {});
  assert.match(subStepHtml, /正在与子代理交互（model_api）/);
  assert.doesNotMatch(subStepHtml, />subAgentActivity</);

  const fileChangeHtml = rt.renderToolStep({
    tool: { id: 'f1', title: 'fileChange', status: 'done', detail: JSON.stringify({ type: 'fileChange', changes: [{ path: '/a/b/codex_server.py' }] }) },
    index: 1,
  }, () => '', '', {});
  assert.match(fileChangeHtml, /已编辑 b\/codex_server\.py/);

  const codexCmdHtml = rt.renderToolStep({
    tool: { id: 'c1', title: '/bin/bash -lc "node scripts/build_app_js.mjs"', status: 'running', detail: JSON.stringify({ type: 'commandExecution', command: '/bin/bash -lc "node scripts/build_app_js.mjs"' }) },
    index: 2,
  }, () => '', '', {});
  assert.match(codexCmdHtml, /正在构建前端产物/);

  // 3. 截图核心场景：有正文但仍在跑工具 -> 底部显示具体工具名 + 已用耗时，且不提前露出「复制全文」
  const runningMsg = makeMsg({
    tool_events: [
      { id: 't1', title: 'subAgentActivity', status: 'done', detail: JSON.stringify({ type: 'subAgentActivity', kind: 'spawned', agentPath: '/root/model_api' }) },  // privacy-audit: ignore
      { id: 't2', title: '/bin/bash -lc "timeout 75 .venv/bin/pytest -q tests/test_auth_login.py"', status: 'running', detail: '{"type": "commandExecution"}' },
    ],
    stage_metrics: { current_phase: 'answer', first_body_ms: 275000, trace_stream: [{ kind: 'tool', tool_id: 't2', ts_ms: 320000 }] },
  });
  rt.state.messages = [runningMsg];
  const runningHtml = rt.renderCard(runningMsg, 0);
  assert.match(runningHtml, /class="turn-live-bar is-tool"/);
  assert.match(runningHtml, /正在运行测试：\.venv\/bin\/pytest -q/);
  assert.match(runningHtml, /已用 5 分 2[45] 秒/);
  assert.doesNotMatch(runningHtml, /复制全文/, '流式期间不得提前展示「复制全文」误导已完成');
  assert.doesNotMatch(runningHtml, /等待你回答/, '普通正文发问不得误判为待回答');

  // 4. 多工具并行运行
  const multiToolMsg = makeMsg({
    tool_events: [
      { id: 'p1', title: 'read_file', status: 'running', detail: JSON.stringify({ Path: '/a/one.js' }) },
      { id: 'p2', title: 'read_file', status: 'running', detail: JSON.stringify({ Path: '/a/two.js' }) },
    ],
  });
  const multiHtml = rt.renderCard(multiToolMsg, 0);
  assert.match(multiHtml, /正在读取 a\/two\.js（共 2 个工具并行）/);

  // 5. 工具间隙停顿超过 10 秒 -> 显示刚完成的工具 + 距上次进展 XX 秒
  const nowSec = Math.floor(Date.now() / 1000);
  const gapMsg = makeMsg({
    created_at: nowSec - 120,
    _lastProgressAt: Date.now() - 32000,
    tool_events: [
      { id: 'g1', title: 'edit_file', status: 'done', detail: JSON.stringify({ Path: '/opt/crewdeck/static/src/20_messages_modes.js' }) },
    ],
    stage_metrics: { current_phase: 'answer', trace_stream: [{ kind: 'tool', tool_id: 'g1', ts_ms: 88000 }] },
  });
  const gapHtml = rt.renderCard(gapMsg, 0);
  assert.match(gapHtml, /class="turn-live-bar is-thinking"/);
  assert.match(gapHtml, /正在思考下一步 · 刚完成：已编辑 src\/20_messages_modes\.js/);
  assert.match(gapHtml, /距上次进展 3[23] 秒/);

  // 6. 真正待回答状态 -> 显示暖橙色待回答提示
  rt.state.activeThread = { id: 't_live', awaiting_input: true, pending_question: { id: 'q1', message_id: 2769, questions: [{ id: 'q1', question: '选哪个？' }] } };
  const awaitingHtml = rt.renderCard(gapMsg, 0);
  assert.match(awaitingHtml, /class="turn-live-bar is-awaiting"/);
  assert.match(awaitingHtml, /等待你回答 · 请在下方选择或回复后继续/);
  rt.state.activeThread = null;

  // 7. 排队等锁状态：顶部已有等锁横条，底部不重复渲染双条；状态模型仍准确识别为 queued
  const lockMsg = makeMsg({
    stage_metrics: { lock_queue: { waiting: true, holders: '后端的耦合逻辑' } },
  });
  const lockModel = rt.computeLiveStatusModel(lockMsg, rt.ensureStageMetrics(lockMsg), { thinking: '', content: lockMsg.content }, lockMsg.content, 0);
  assert.equal(lockModel.tone, 'queued');
  assert.match(lockModel.label, /排队等锁（已暂停 · 零词元消耗）· 等待 后端的耦合逻辑 释放/);
  const lockHtml = rt.renderCard(lockMsg, 0);
  assert.match(lockHtml, /data-lock-queue-banner="waiting"/);
  assert.doesNotMatch(lockHtml, /turn-live-bar/, '顶部已有等锁横条时底部不重复渲染');

  // 8. 完成后移除实时状态栏，恢复「复制全文」和「引用」
  const doneHtml = rt.renderCard(makeMsg({ status: 'done', duration_ms: 330000 }), 0);
  assert.doesNotMatch(doneHtml, /turn-live-bar/);
  assert.match(doneHtml, /复制全文/);
  assert.match(doneHtml, /引用/);

  // 9. liveBarSig 独立于 fastMeta，工具切换不击穿正文快速路径
  const snap1 = rt.streamCardMeta(runningMsg, { thinking: '', content: runningMsg.content }, true, 0);
  const runningMsg2 = makeMsg({
    tool_events: [
      runningMsg.tool_events[0],
      { id: 't2', title: 'read_file', status: 'running', detail: JSON.stringify({ Path: '/opt/crewdeck/README.txt' }) },
    ],
    stage_metrics: runningMsg.stage_metrics,
  });
  const snap2 = rt.streamCardMeta(runningMsg2, { thinking: '', content: runningMsg2.content }, true, 0);
  assert.equal(snap1.fastMeta, snap2.fastMeta, '具体工具切换不得踢出 fastMeta 快速路径');
  assert.notEqual(snap1.liveBarSig, snap2.liveBarSig, '具体工具切换必须刷新 liveBarSig');

  // 10. 静默残留告警（双保险）a：正文已输出但仅静默 2 分钟 -> 不进入 silence
  const silence2minMsg = makeMsg({ _lastProgressAt: Date.now() - 120000 });
  const silence2minModel = rt.computeLiveStatusModel(silence2minMsg, rt.ensureStageMetrics(silence2minMsg), { thinking: '', content: silence2minMsg.content }, silence2minMsg.content, 0);
  assert.notEqual(silence2minModel.tone, 'silence', '静默不足 3 分钟不得误报残留');

  // 10b：正文已输出且静默 >= 3 分钟（无运行中工具/子代理）-> tone=silence + 「结束本轮」按钮
  const silenceMsg = makeMsg({ _lastProgressAt: Date.now() - 200000 });
  const silenceModel = rt.computeLiveStatusModel(silenceMsg, rt.ensureStageMetrics(silenceMsg), { thinking: '', content: silenceMsg.content }, silenceMsg.content, 0);
  assert.equal(silenceModel.tone, 'silence');
  assert.match(silenceModel.label, /正文已输出 · 已静默 3 分钟，疑似残留后台进程/);
  assert.equal(silenceModel.showStopAction, true);
  rt.state.messages = [silenceMsg];
  const silenceHtml = rt.renderCard(silenceMsg, 0);
  assert.match(silenceHtml, /class="turn-live-bar is-silence"/);
  assert.match(silenceHtml, /data-live-tone="silence"/);
  assert.match(silenceHtml, /正文已输出 · 已静默 3 分钟，疑似残留后台进程/);
  assert.match(silenceHtml, /<button type="button" class="turn-live-stop-btn" data-stop-silence="1">结束本轮<\/button>/);

  // 10c：后端下发 stage_metrics.silence_watchdog.state='warning' -> 立即进入 silence（仅后端触发且不足 3 分钟时分钟数取 max(1,…)）
  const swMsg = makeMsg({ _lastProgressAt: Date.now() - 30000, stage_metrics: { silence_watchdog: { state: 'warning', idle_sec: 42 } } });
  const swModel = rt.computeLiveStatusModel(swMsg, rt.ensureStageMetrics(swMsg), { thinking: '', content: swMsg.content }, swMsg.content, 0);
  assert.equal(swModel.tone, 'silence', '后端 silence_watchdog 警示必须立即进入 silence');
  assert.match(swModel.label, /正文已输出 · 已静默 1 分钟，疑似残留后台进程/);

  // 10d：豁免场景不误报 —— 运行中工具、活跃子代理、schedule 定时等待
  const runningSilenceMsg = makeMsg({
    _lastProgressAt: Date.now() - 200000,
    tool_events: [{ id: 'r1', title: 'read_file', status: 'running', detail: JSON.stringify({ Path: '/a/keep.js' }) }],
  });
  assert.equal(rt.computeLiveStatusModel(runningSilenceMsg, rt.ensureStageMetrics(runningSilenceMsg), { thinking: '', content: runningSilenceMsg.content }, runningSilenceMsg.content, 0).tone, 'tool', '运行中工具时不得误报 silence');
  const subagentSilenceMsg = makeMsg({
    _lastProgressAt: Date.now() - 200000,
    subagent_runs: [{ id: 'run1', status: 'running', harness_name: 'codex' }],
  });
  assert.equal(rt.computeLiveStatusModel(subagentSilenceMsg, rt.ensureStageMetrics(subagentSilenceMsg), { thinking: '', content: subagentSilenceMsg.content }, subagentSilenceMsg.content, 0).tone, 'tool', '活跃子代理时不得误报 silence');
  const scheduleSilenceMsg = makeMsg({
    _lastProgressAt: Date.now() - 200000,
    tool_events: [{ id: 's1', title: 'Tool: schedule_wait', status: 'done', detail: JSON.stringify({ type: 'commandExecution', command: 'sleep 300' }) }],
  });
  assert.notEqual(rt.computeLiveStatusModel(scheduleSilenceMsg, rt.ensureStageMetrics(scheduleSilenceMsg), { thinking: '', content: scheduleSilenceMsg.content }, scheduleSilenceMsg.content, 0).tone, 'silence', 'schedule 定时等待期间不得误报 silence');

  console.log('回复末尾实时具体工具状态栏、全引擎工具名提炼、脱敏、静默计时与快速路径测试全部通过');
}

main();
