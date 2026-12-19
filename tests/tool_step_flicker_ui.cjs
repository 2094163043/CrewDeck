'use strict';
// 工具步骤闪烁专项：同毫秒并行工具保真去重、worklog/compact 渲染去重、稳定逻辑键动效与四端交互。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {setTimeout: pause} = require('node:timers/promises');
const {
  launchBrowserCdp, until, assertNoConsoleErrors, assertNoHorizontalOverflow,
} = require('./helpers/browser_fixture.cjs');

const root = path.resolve(__dirname, '..');
const staticDir = path.join(root, 'static');
const source20 = fs.readFileSync(path.join(staticDir, 'src/20_messages_modes.js'), 'utf8');
const source50 = fs.readFileSync(path.join(staticDir, 'src/50_live_sessions.js'), 'utf8');
const cardInLine = source20.split('\n').find(line => line.includes('markMotionNodes(root,') && line.includes("'mc-card-in'"));
assert.ok(cardInLine, '未找到 mc-card-in 标记入口');
assert.ok(cardInLine.includes('.tool-step > summary') && cardInLine.includes('.history-source'), 'mc-card-in 选择器契约被破坏');
assert.ok(source20.includes('motionSeenToolKeys') && source20.includes('MOTION_SEEN_TOOL_LIMIT = 1200'), '缺少工具摘要稳定逻辑键去重集合');
assert.ok(source50.includes('prevByToolId') && source50.includes('prevByKindTs'), '缺少同毫秒工具稳定匹配/FIFO 匹配');
const shotDir = path.join(root, 'home/.engine-accounts/agy/c2696b3085554f1db894e08956e654fc/.gemini/antigravity-cli/brain/1153a9da-12ec-4684-abe6-32462f63a0df/scratch');
process.env.SCREENSHOT_DIR = shotDir;

const modules = ['00_state_markdown', '10_shell_threads', '20_messages_modes', '21_thinking_view', '40_settings_history', '50_live_sessions', '88_motion_craft'];
const runtimeTail = `
function syncComposerActions(){}
function renderQueueTray(){}
scheduleMsgNav = () => {};
refreshOverview = () => {};
window.__toolFlickerTest = {state, cards, updateCard, morph, markStreamingMotion,
  renderThinkingWorklog, renderThinkingCompactFeed, preserveTraceStreamFullText,
  connectThreadWs, toggleTraceItemDom, thinkingStreamMdCache};`;
const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/static/app.css"></head><body class="app">
<main id="mainStage"><div id="chatScroll"><div id="chatStream"></div></main>
<script src="/static/vendor/markdown-it.min.js"></script><script src="/static/vendor/purify.min.js"></script>
<script src="/runtime.js"></script><script>
(() => {
  const t = window.__toolFlickerTest, chat = document.getElementById('chatStream');
  t.state.activeThreadId = 77; t.state.activePcSessionId = null;
  t.state.uiPrefs.thinking_display = 'expanded'; t.state.uiPrefs.auto_translate_thinking = false;
  t.state.exits = [];
  window.apiFetch = async () => ({ok:true}); window.showToast = () => {};
  // 与生产委托同一路径：真实鼠标/触摸点击后调用生产原地折叠函数。
  document.addEventListener('click', event => {
    const summary = event.target.closest?.('details.trace-item > summary');
    if (!summary) return;
    const det = summary.parentElement, key = det.dataset.traceKey;
    if (!key) return;
    event.preventDefault();
    const opening = !det.open;
    t.state.traceOpenOverrides.set(key, opening);
    const index = Number(det.closest('[data-msg-idx]').dataset.msgIdx);
    if (!t.toggleTraceItemDom(det, t.state.messages[index], index, key, opening)) {
      t.cards.get(t.state.messages[index].id).sig = null; t.updateCard(t.state.messages[index], index);
    }
  });
  const toolEvents = () => [
    {id:'tool-run', name:'run_command', status:'done', detail:JSON.stringify({command:'printf ok'}), output:'ok'},
    {id:'tool-read', name:'read_file', status:'done', detail:JSON.stringify({file_path:'src/demo.js'}), output:'export const ok = true;'},
  ];
  const traceFor = (tail, duplicateTools = false) => {
    const trace = [
      {kind:'commentary', text:'开始检查', ts_ms:27232},
      {kind:'tool', tool_id:'tool-run', text:'run_command', ts_ms:27233},
      {kind:'commentary', text:'命令完成', ts_ms:27234},
      {kind:'tool', tool_id:'tool-read', text:'read_file', ts_ms:27233},
      {kind:'commentary', text:tail, ts_ms:27235},
    ];
    if (!duplicateTools) return trace;
    return trace.flatMap(item => item.kind === 'tool' ? [item, {...item}] : [item]);
  };
  let current;
  const reset = (trace = traceFor('读取完成'), msgId = 1) => {
    chat.replaceChildren(); t.cards.clear(); t.state.messages = []; t.state.traceOpenOverrides.clear(); t.thinkingStreamMdCache.clear();
    t.state.uiPrefs.thinking_display = 'expanded';
    current = {id:msgId, role:'assistant', engine:'agy', model:'test', status:'streaming', content:'', thinking:'',
      tool_events:toolEvents(), subagent_runs:[], stage_metrics:{current_phase:'tools', trace_stream:trace}};
    t.state.messages.push(current); t.updateCard(current, 0); return current;
  };
  const updateTrace = trace => {
    current.stage_metrics = {current_phase:'tools', trace_stream:trace};
    current.tool_events = toolEvents(); t.updateCard(current, 0);
  };
  window.__run = {reset, updateTrace, current:()=>current, chat, toolEvents, traceFor};
  window.__run.reset();
})();
</script></body></html>`;

async function scenarioOne(session) {
  const {evaluate} = session;
  const result = await evaluate(`(async () => {
    const t = window.__toolFlickerTest, pause = ms => new Promise(r => setTimeout(r, ms));
    const canonical = [
      {kind:'commentary', text:'检查开始', ts_ms:27232},
      {kind:'tool', tool_id:'manage-task', text:'manage_task', ts_ms:27233},
      {kind:'tool', tool_id:'run-command', text:'run_command', ts_ms:27233},
      {kind:'commentary', text:'检查完成', ts_ms:27234},
    ];
    const signature = items => items.map(item => item.tool_id || item.id || item.kind).join('|');
    const lengths = [], signatures = [], duplicateFree = [], orderStable = [];
    let prev = {trace_stream:canonical.map(item => ({...item}))};
    for (let frame = 0; frame < 16; frame++) {
      const next = {trace_stream:canonical.map((item, index) => index === 3 ? {...item, text:'检查完成 ' + frame} : {...item})};
      const merged = t.preserveTraceStreamFullText(next, prev);
      lengths.push(merged.trace_stream.length); signatures.push(signature(merged.trace_stream));
      const ids = merged.trace_stream.filter(item => item.kind === 'tool').map(item => item.tool_id);
      duplicateFree.push(new Set(ids).size === ids.length);
      orderStable.push(signature(merged.trace_stream) === signature(canonical));
      prev = merged;
    }
    const polluted = {trace_stream:[
      {kind:'tool', tool_id:'manage-task', text:'旧任务', ts_ms:27233},
      {kind:'tool', tool_id:'run-command', text:'旧命令', ts_ms:27233},
      {kind:'tool', tool_id:'manage-task', text:'完整任务', ts_ms:27233},
      {kind:'tool', tool_id:'run-command', text:'完整命令', ts_ms:27233},
    ]};
    const healed = t.preserveTraceStreamFullText({trace_stream:[
      {...canonical[1], text:'短任务'}, {...canonical[2], text:'短命令'},
    ]}, polluted).trace_stream;
    const slidingPrev = {trace_stream:[0,1,2].map(index => ({kind:'tool', tool_id:'tool-' + index, text:'工具' + index, ts_ms:27233}))};
    const slidingNext = {trace_stream:[1,2,3].map(index => ({kind:'tool', tool_id:'tool-' + index, text:'短' + index, ts_ms:27233}))};
    const sliding = t.preserveTraceStreamFullText(slidingNext, slidingPrev).trace_stream;
    const fifo = t.preserveTraceStreamFullText({trace_stream:[
      {kind:'tool', text:'短A', ts_ms:7}, {kind:'tool', text:'短B', ts_ms:7},
    ]}, {trace_stream:[
      {kind:'tool', text:'完整A', ts_ms:7}, {kind:'tool', text:'完整B', ts_ms:7},
    ]}).trace_stream;
    const question = t.preserveTraceStreamFullText({trace_stream:[
      {kind:'question', question_id:'q-1', text:'短问题', ts_ms:8},
    ]}, {trace_stream:[
      {kind:'question', question_id:'q-1', text:'旧问题', ts_ms:8},
      {kind:'question', question_id:'q-1', text:'完整问题', ts_ms:8},
    ]}).trace_stream;

    // 真实 turn_update 通道连续帧：同毫秒工具不得在前端内存中复制前置。
    const oldWs = window.WebSocket; let ws;
    class MockWebSocket { constructor(){ this.readyState = 1; ws = this; } close(){ this.readyState = 3; } }
    window.WebSocket = MockWebSocket;
    const msg = __run.reset(canonical.map(item => ({...item})));
    t.connectThreadWs(77);
    const live = [];
    for (let frame = 0; frame < 16; frame++) {
      const trace = canonical.map((item, index) => index === 3 ? {...item, text:'检查完成 ' + frame} : {...item});
      await ws.onmessage({data:JSON.stringify({type:'turn_update', thread_id:77, message_id:msg.id,
        telemetry:{current_phase:'tools', trace_stream:trace}})});
      const items = msg.stage_metrics.trace_stream;
      const ids = items.filter(item => item.kind === 'tool').map(item => item.tool_id);
      live.push({length:items.length, signature:signature(items), duplicateFree:new Set(ids).size === ids.length,
        orderStable:signature(items) === signature(canonical)});
    }
    ws.onclose = null; ws.close(); window.WebSocket = oldWs; t.state.threadWs = null;
    return {lengths, signatures, duplicateFree, orderStable,
      healed:healed.map(item => [item.tool_id, item.text]),
      sliding:sliding.map(item => item.tool_id), fifo:fifo.map(item => item.text),
      question:question.map(item => [item.question_id, item.text]), live};
  })()`);
  assert.ok(result.lengths.every(length => length === 4), '同毫秒并行工具连续帧长度增长：' + JSON.stringify(result.lengths));
  assert.ok(result.signatures.every(signature => signature === 'commentary|manage-task|run-command|commentary'), '同毫秒并行工具顺序发生变化');
  assert.ok(result.duplicateFree.every(Boolean) && result.orderStable.every(Boolean), 'preserve 产生重复 tool_id 或改变顺序');
  assert.deepEqual(result.healed, [['manage-task','完整任务'],['run-command','完整命令']], '历史重复前置污染未在下一帧自愈去重');
  assert.deepEqual(result.sliding, ['tool-0','tool-1','tool-2','tool-3'], '真实滑窗前缀未被完整保留');
  assert.deepEqual(result.fifo, ['完整A','完整B'], 'kind+ts FIFO 队列仍吞掉同毫秒后续条目');
  assert.deepEqual(result.question, [['q-1','完整问题']], '无 id 提问稳定键匹配失败');
  assert.equal(result.live.length, 16);
  assert.ok(result.live.every(item => item.length === 4 && item.duplicateFree && item.orderStable), '真实 turn_update 同毫秒工具前置复制：' + JSON.stringify(result.live));
}

async function scenarioRenderDedupe(session) {
  const result = await session.evaluate(`(() => {
    const t = window.__toolFlickerTest;
    const trace = __run.traceFor('读取完成', true), msg = __run.reset(trace);
    const sm = {trace_stream:trace}, seg = {items:trace, segIndex:0, final:true};
    const parseCount = html => { const tpl = document.createElement('template'); tpl.innerHTML = html; return tpl.content.querySelectorAll('.tool-step').length; };
    const worklog = parseCount(t.renderThinkingWorklog(msg, sm, {thinking:'',content:''}, () => '', null, seg));
    t.state.uiPrefs.thinking_display = 'hidden';
    const compact = parseCount(t.renderThinkingCompactFeed(msg, sm, () => '', seg));
    t.state.uiPrefs.thinking_display = 'expanded';
    return {worklog, compact};
  })()`);
  assert.deepEqual(result, {worklog:2, compact:2}, 'worklog 或 compact feed 重复渲染同一 tool_id');
}

async function scenarioMotion(session) {
  const result = await session.evaluate(`(async () => {
    const t = window.__toolFlickerTest, chat = __run.chat, pause = ms => new Promise(r => setTimeout(r, ms));
    const style = getComputedStyle(chat), rect = chat.getBoundingClientRect();
    const visible = style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
    const starts = [];
    const onStart = event => {
      if (event.animationName === 'mcCardIn' && event.target.matches?.('.tool-step > summary')) {
        starts.push(event.target.parentElement.dataset.toolIndex);
      }
    };
    chat.addEventListener('animationstart', onStart);
    __run.reset(__run.traceFor('读取完成', true), 2);
    await pause(420);
    const initial = [...chat.querySelectorAll('.tool-step > summary')];
    const initialIndexes = initial.map(node => node.parentElement.dataset.toolIndex);
    const initialStarts = [...starts];
    const reused = [], counts = [], orders = [];
    for (let frame = 0; frame < 14; frame++) {
      __run.updateTrace(__run.traceFor('读取完成，持续核对 ' + frame, true));
      await pause(28);
      const current = [...chat.querySelectorAll('.tool-step > summary')];
      counts.push(current.length);
      orders.push(current.map(node => node.parentElement.dataset.toolIndex).join('|'));
      reused.push(initial.every((node, index) => current[index] === node));
    }
    await pause(420);
    const afterFrames = [...starts];
    const oldDetails = chat.querySelector('.tool-step'), clone = oldDetails.cloneNode(true);
    clone.querySelector('summary').classList.remove('mc-card-in');
    oldDetails.replaceWith(clone);
    t.markStreamingMotion(clone.parentElement);
    await pause(80);
    const cloneReplayed = clone.querySelector('summary').classList.contains('mc-card-in');
    const afterClone = [...starts];
    chat.removeEventListener('animationstart', onStart);
    return {visible, initialCount:initial.length, initialIndexes, initialStarts, reused, counts, orders,
      afterFrames, cloneReplayed, afterClone};
  })()`);
  assert.equal(result.visible, true, '#chatStream 必须真实可见，不能通过隐藏夹具规避闪烁');
  assert.equal(result.initialCount, 2, '已完成工具行未完整渲染');
  assert.deepEqual(result.initialIndexes, ['0','1'], '工具行顺序异常');
  assert.deepEqual([...result.initialStarts].sort(), ['0','1'], '工具摘要首次出现未且仅播放一次 mc-card-in');
  assert.ok(result.reused.every(Boolean), '流式后续帧重建/移位已完成工具摘要：' + JSON.stringify(result.reused));
  assert.ok(result.counts.every(count => count === 2), '流式后续帧重复渲染工具行');
  assert.ok(result.orders.every(order => order === '0|1'), '流式后续帧工具行顺序改变');
  assert.deepEqual([...result.afterFrames].sort(), ['0','1'], '后续流式帧重复触发 mc-card-in：' + JSON.stringify(result.afterFrames));
  assert.equal(result.cloneReplayed, false, '克隆替换工具节点后重复播放 mc-card-in');
  assert.deepEqual(result.afterClone, result.afterFrames, '克隆替换后产生新的 animationstart 闪烁');
}

async function clickSummary(session, vp) {
  const point = await until(() => session.evaluate(`(() => {
    const el = document.querySelector('.tool-step > summary'); if (!el) return null;
    el.scrollIntoView({block:'center', inline:'nearest'});
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return {x,y,ok:!!r.width && !!r.height && !!hit && (hit === el || el.contains(hit)),hit:hit?.outerHTML?.slice(0,160)};
  })()`), '工具行点击点无遮挡');
  assert.ok(point.ok, `${vp.name} 工具行被遮挡：${JSON.stringify(point)}`);
  if (vp.touch) {
    await session.dev('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[{x:point.x,y:point.y}]});
    await session.dev('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]});
  } else {
    await session.dev('Input.dispatchMouseEvent', {type:'mousePressed', x:point.x, y:point.y, button:'left', clickCount:1});
    await session.dev('Input.dispatchMouseEvent', {type:'mouseReleased', x:point.x, y:point.y, button:'left', clickCount:1});
  }
  await pause(45);
}

async function scenarioViewports(session) {
  const viewports = [
    {name:'desktop', width:1440, height:900, touch:false},
    {name:'ipad_landscape', width:1024, height:768, touch:true},
    {name:'ipad_portrait', width:768, height:1024, touch:true},
    {name:'phone', width:390, height:844, touch:true},
  ];
  const screenshots = [];
  for (const vp of viewports) {
    await session.setViewport({width:vp.width, height:vp.height, deviceScaleFactor:vp.touch ? 2 : 1, mobile:vp.touch});
    await session.dev('Emulation.setTouchEmulationEnabled', {enabled:vp.touch, maxTouchPoints:vp.touch ? 5 : 1});
    const baseline = await session.evaluate(`(() => {
      __run.reset();
      const chat = __run.chat, style = getComputedStyle(chat), rect = chat.getBoundingClientRect();
      return {scrollWidth:document.documentElement.scrollWidth, innerWidth:window.innerWidth,
        visible:style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0,
        tools:chat.querySelectorAll('.tool-step').length, summaries:[...chat.querySelectorAll('.tool-step > summary')].map(node => node.textContent.trim())};
    })()`);
    assert.equal(baseline.visible, true, `${vp.name} #chatStream 不可见`);
    assert.equal(baseline.tools, 2, `${vp.name} 工具行数量异常`);
    assert.ok(baseline.summaries.some(text => text.includes('已运行')) && baseline.summaries.some(text => text.includes('已读取')), `${vp.name} 缺少已运行/已读取工具行`);
    assertNoHorizontalOverflow(baseline, vp.name);
    await clickSummary(session, vp);
    assert.equal(await session.evaluate(`document.querySelector('.tool-step').open`), true, `${vp.name} 真实点击未能展开工具行`);
    await clickSummary(session, vp);
    assert.equal(await session.evaluate(`document.querySelector('.tool-step').open`), false, `${vp.name} 真实点击未能收起工具行`);
    await clickSummary(session, vp);
    assert.equal(await session.evaluate(`document.querySelector('.tool-step').open`), true, `${vp.name} 工具行再次展开失败`);
    const metrics = await session.evaluate(`({scrollWidth:document.documentElement.scrollWidth, innerWidth:window.innerWidth})`);
    assertNoHorizontalOverflow(metrics, vp.name + ' 交互后');
    assertNoConsoleErrors(session.errors, vp.name);
    const name = `tool_flicker_${vp.name}_${vp.width}x${vp.height}`;
    const screenshot = await session.captureScreenshot(name);
    assert.ok(screenshot && fs.existsSync(screenshot), `${vp.name} 截图保存失败`);
    screenshots.push(screenshot);
  }
  return screenshots;
}

async function main() {
  let session;
  try {
    session = await launchBrowserCdp({
      rootDir:root, modules, runtimeTail, page,
      viewport:{width:1440, height:900, deviceScaleFactor:1, mobile:false},
      waitFor:'!!window.__run && !!document.querySelector(".tool-step")',
      readyLabel:'工具闪烁专项页面就绪',
    });
    await scenarioOne(session);
    await scenarioRenderDedupe(session);
    await scenarioMotion(session);
    const screenshots = await scenarioViewports(session);
    assertNoConsoleErrors(session.errors, '工具闪烁专项');
    console.log('通过');
    for (const screenshot of screenshots) console.log(screenshot);
  } finally {
    // launchBrowserCdp 返回的 close 幂等清理 Chromium 进程组、HTTP server 与临时 profile。
    if (session) await session.close();
  }
}

main().then(() => { process.exitCode = 0; }, error => { console.error(error.stack || error); process.exitCode = 1; });
