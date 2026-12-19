'use strict';
// 主聊天思考区流式跳动专项：直接加载生产源码，在真实 Chromium 中验证摘要、工具栏、稳定前缀与合帧贴底。
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const {setTimeout: pause} = require('node:timers/promises');
const {assertNoConsoleErrors, until, withBrowserSession} = require('./helpers/browser_fixture.cjs');

const root = path.resolve(__dirname, '..');
const staticDir = path.join(root, 'static');
const modules = ['00_state_markdown', '10_shell_threads', '20_messages_modes', '21_thinking_view', '40_settings_history', '50_live_sessions', '88_motion_craft'];
const runtimeTail = `
// renderStream 的轻量 UI 副作用不参与本专项；为未加载模块补齐最小 stub，避免把夹具缺依赖误判成源码缺陷。
function syncComposerActions(){}
function renderQueueTray(){}
scheduleMsgNav = () => {};
refreshOverview = () => {};
window.__jitterTest = {state, cards, updateCard, morph, extractThinkingHeadline, thinkingHeadline, thinkingSummary,
  renderThinkingWorklog, worklogRenderMd, thinkingStreamMdCache, scheduleFollowScrollBottom,
  hasRunningSubagent, hasSubagentActivity, hasLiveSubagentViewportExclusion, ensureStageMetrics, splitTraceTools,
  preserveTraceStreamFullText, resolveNonPromotedStreamBody, effectiveStreamBody, streamCardMeta, extractInlineThink, isSubagentTool,
  classifyShellAction, thinkingTraceSignature, captureChatScrollAnchor, restoreChatScrollAnchor, updateStreamingSubagentStats,
  renderStream, connectThreadWs, cancelTurn, scrollBottom, thinkingFoldControllerFor, streamBodyState,
  thinkingStateFor(msg) {
    const index = state.messages.indexOf(msg), parsed = extractInlineThink(msg.content, msg.thinking), sm = ensureStageMetrics(msg);
    const bodyState = streamBodyState(msg, sm, parsed.content, index);
    const seg = {items:[],segIndex:0,final:true,closedBySteer:false,closedBySubagent:false};
    return computeThinkingViewState(msg, sm, bodyState.body, seg, index, mainMessageView, bodyState.roundKey);
  },
  __setCommit: fn => { const prev = commitScrollBottomNow; commitScrollBottomNow = () => { const result = prev(); if (result) fn?.(result); return result; }; return prev; },
  __setFollow: fn => { const prev = scheduleFollowScrollBottom; scheduleFollowScrollBottom = fn; return prev; },
  __setFollowState: value => { const prev = follow; follow = value; return prev; },
  __setSyncMeters: fn => { const prev = syncStreamingMeters; syncStreamingMeters = fn; return prev; }};`;
const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/static/app.css"></head><body class="app">
<main id="mainStage"><div id="chatScroll"><div id="chatStream"></div></main>
<script src="/static/vendor/markdown-it.min.js"></script><script src="/static/vendor/purify.min.js"></script>
<script src="/runtime.js"></script><script>
(() => {
  const t = window.__jitterTest;
  t.state.activeThreadId = 77; t.state.activePcSessionId = null;
  t.state.uiPrefs.thinking_display = 'expanded'; t.state.uiPrefs.auto_translate_thinking = false;
  t.state.exits = []; window.apiFetch = async () => ({ok:true}); window.showToast = () => {};
  let current;
  // 正式回复夹具达到 480 字晋升阈值，保留原断言所验证的 answer/自动收起语义。
  const stableBody = window.stableBody = '稳定正文' + '完整回复'.repeat(120);
  const reset = patch => {
    document.getElementById('chatStream').replaceChildren(); t.cards.clear();
    t.state.messages = []; t.state.traceOpenOverrides.clear(); t.thinkingStreamMdCache.clear();
    t.thinkingFoldControllerFor().noteUserToggle('77_1:think', undefined);
    current = {id:1, role:'assistant', engine:'codex', model:'test', status:'streaming', content:'', thinking:'', tool_events:[], ...patch};
    t.state.messages.push(current); t.updateCard(current, 0); return current;
  };
  const update = patch => { Object.assign(current, patch); t.updateCard(current, 0); };
  window.__run = {reset, update, current: () => current,
    think: () => document.querySelector('details.codex-worklog')};
  window.__run.reset({thinking:'初始思考'});
})();
</script></body></html>`;

async function main() {
  await withBrowserSession({
    rootDir: root, modules, runtimeTail, page,
    viewport: {width: 1280, height: 900, deviceScaleFactor: 1, mobile: false},
    waitFor: '!!window.__run && !!document.querySelector("details.codex-worklog")',
  }, async session => {
    const {dev, evaluate, errors} = session;
    try { await until(() => evaluate('document.readyState === "complete" && !!window.__run && !!document.querySelector("details.codex-worklog")'), '专项页面就绪'); }
    catch (error) { throw new Error(error.message + '；页面错误：' + errors.join(' | ')); }

    // 一、流式摘要只认闭合显式标题，普通尾行与超过 60 字均不能撑宽后又闪退。
    const summary = await evaluate(`(() => {
      const t = window.__jitterTest, ordinary = '这是一段持续增长的普通思考尾行';
      const samples = [];
      for (let i = 0; i < 70; i++) {
        const text = ordinary + '补'.repeat(i), msg = {id:1, status:'streaming', thinking:text, tool_events:[]};
        const sm = {thinking_headline:text};
        samples.push({headline:t.thinkingHeadline(msg, sm, {thinking:text, content:''}),
          summary:t.thinkingSummary(msg, sm, {thinking:text, content:''})});
      }
      const explicit = t.extractThinkingHeadline('**已闭合标题**\\n正文', true);
      const partialBold = t.extractThinkingHeadline('**尚未闭合标题', true);
      const heading = t.extractThinkingHeadline('# 完整标题\\n正文', true);
      const partialHeading = t.extractThinkingHeadline('# 未换行标题', true);
      const legacy = t.extractThinkingHeadline('第一行\\n历史短尾行');
      return {samples, explicit, partialBold, heading, partialHeading, legacy,
        streamedHeadline:t.thinkingHeadline({id:1,status:'streaming',thinking:'**实时标题**\\n正文',tool_events:[]},
          {thinking_headline:'服务端普通尾行'}, {thinking:'**实时标题**\\n正文',content:''})};
    })()`);
    assert.ok(summary.samples.every(item => item.headline === '' && item.summary.includes('正在思考…') && !item.summary.includes('普通思考尾行')), '普通尾行仍进入流式摘要');
    assert.equal(summary.explicit, '已闭合标题');
    assert.equal(summary.partialBold, '');
    assert.equal(summary.heading, '完整标题');
    assert.equal(summary.partialHeading, '');
    assert.equal(summary.legacy, '历史短尾行', '历史摘要兼容逻辑被破坏');
    assert.equal(summary.streamedHeadline, '实时标题', '流式标题未优先使用正文闭合显式标题');

    // 二、流式无译文时不渲染工具栏；有译文或完成后的低汉字占比使用 header，且正文原节点必须保留。
    const toolbar = await evaluate(`(() => {
      const t = window.__jitterTest;
      const msg = {id:9,status:'streaming',tool_events:[],subagent_runs:[]};
      const render = (text, {status='streaming', trans=null}={}) => {
        msg.status=status;
        return t.renderThinkingWorklog(msg, {}, {thinking:text,content:''}, () => '', trans, {items:[],segIndex:0,final:true});
      };
      const englishText='English reasoning '.repeat(12);
      const english = render(englishText);
      const mixed = render('中文思考English reasoning '.repeat(12));
      const chineseFirst = render('中文思考内容'.repeat(30));
      const englishAfterChinese = render(englishText);
      const translated = render(englishText, {trans:{text:'中文译文',show:true}});
      const doneEnglish = render(englishText, {status:'done'});
      const doneChinese = render('中文思考内容'.repeat(30), {status:'done'});
      const parse = html => { const tpl=document.createElement('template'); tpl.innerHTML=html; return tpl.content.firstElementChild; };
      const oldBodyPanel=parse(english);
      document.body.append(oldBodyPanel);
      const oldBody=oldBodyPanel.querySelector('.worklog-body'), oldP=oldBody.querySelector('p');
      t.morph(oldBodyPanel,parse(translated));
      const added={header:!!oldBodyPanel.querySelector('header.think-toolbar'),sameBody:oldBodyPanel.querySelector('.worklog-body')===oldBody,sameP:oldBody.querySelector('p')===oldP};
      t.morph(oldBodyPanel,parse(doneChinese));
      const removed={header:!!oldBodyPanel.querySelector('header.think-toolbar'),sameBody:oldBodyPanel.querySelector('.worklog-body')===oldBody,sameP:oldBody.querySelector('p')===oldP};
      oldBodyPanel.remove();
      return {english,mixed,chineseFirst,englishAfterChinese,translated,doneEnglish,doneChinese,added,removed};
    })()`);
    for (const key of ['english','mixed','chineseFirst','englishAfterChinese','doneChinese']) assert.doesNotMatch(toolbar[key], /think-toolbar/, key + ' 不应渲染工具栏');
    for (const key of ['translated','doneEnglish']) assert.match(toolbar[key], /<header class="think-toolbar">/, key + ' 应渲染 header 工具栏');
    assert.deepEqual(toolbar.added, {header:true,sameBody:true,sameP:true});
    assert.deepEqual(toolbar.removed, {header:false,sameBody:true,sameP:true});

    // 三、老消息与结构化思考均复用已闭合段落，只有活跃尾段继续播放柔焦。
    const stable = await evaluate(`(async () => {
      const t=window.__jitterTest, pause=ms=>new Promise(r=>setTimeout(r,ms));
      const base='第一段已经完整闭合。\\n\\n第二段正在持续输出';
      __run.reset({thinking:base});
      let root=__run.think().querySelector('.worklog-think-prose'), first=root.querySelectorAll('p')[0], second=root.querySelectorAll('p')[1];
      __run.update({thinking:base+'，继续生长'}); await pause(20);
      const legacyGrow={sameRoot:__run.think().querySelector('.worklog-think-prose')===root,sameFirst:root.querySelectorAll('p')[0]===first,
        sameSecond:root.querySelectorAll('p')[1]===second,tokens:second.querySelectorAll('span.mc-tok').length};
      __run.update({thinking:base+'，继续生长\\n\\n第三段开始闭合'}); await pause(20);
      const liveRoot=__run.think().querySelector('.worklog-think-prose');
      const legacyPromote={sameRoot:liveRoot===root,sameFirst:liveRoot.querySelectorAll('p')[0]===first,sameSecond:liveRoot.querySelectorAll('p')[1]===second,
        stableTokens:liveRoot.querySelectorAll('p')[0].querySelectorAll('span.mc-tok').length+liveRoot.querySelectorAll('p')[1].querySelectorAll('span.mc-tok').length,tailTokens:liveRoot.querySelectorAll('p')[2].querySelectorAll('span.mc-tok').length};
      __run.update({thinking:base+'，继续生长\\n\\n第三段开始闭合，继续输出'}); await pause(20);
      legacyPromote.tailTokens=liveRoot.querySelectorAll('p')[2].querySelectorAll('span.mc-tok').length;
      __run.reset({thinking:'',stage_metrics:{trace_stream:[{kind:'thinking',text:base}]}});
      root=__run.think().querySelector('.worklog-think-prose'); first=root.querySelectorAll('p')[0]; second=root.querySelectorAll('p')[1];
      __run.update({stage_metrics:{trace_stream:[{kind:'thinking',text:base+'，结构化继续'}]}}); await pause(20);
      const traced={sameFirst:root.querySelectorAll('p')[0]===first,sameSecond:root.querySelectorAll('p')[1]===second,tokens:second.querySelectorAll('span.mc-tok').length};
      t.worklogRenderMd('甲\\n\\n乙','cache-slot',true);
      const slotKey='77\\0cache-slot', cached=t.thinkingStreamMdCache.has(slotKey);
      t.worklogRenderMd('甲\\n\\n丙','cache-slot',false);
      const cleared=!t.thinkingStreamMdCache.has(slotKey);
      return {legacyGrow,legacyPromote,traced,cached,cleared};
    })()`);
    assert.deepEqual(stable.legacyGrow, {sameRoot:true,sameFirst:true,sameSecond:true,tokens:1}, '老消息活跃思考尾段未稳定增量');
    assert.equal(stable.legacyPromote.sameRoot, true, '思考正文根节点被重建');
    assert.equal(stable.legacyPromote.sameFirst, true);
    assert.equal(stable.legacyPromote.sameSecond, true);
    assert.equal(stable.legacyPromote.stableTokens, 0, '已闭合思考段落未回收柔焦片');
    assert.ok(stable.legacyPromote.tailTokens > 0, '新活跃尾段未继续柔焦');
    assert.deepEqual(stable.traced, {sameFirst:true,sameSecond:true,tokens:1}, '结构化思考未复用闭合段落');
    assert.equal(stable.cached, true);
    assert.equal(stable.cleared, true, '非流式渲染未清理思考流式缓存');

    // 四、普通贴底请求同帧只提交一次；无 rAF 环境同步提交；终态折叠控制器一次提交到位且无高度动画。
    const scroll = await evaluate(`(async () => {
      const t=window.__jitterTest, oldRaf=window.requestAnimationFrame;
      const queue=[]; let commits=0;
      window.requestAnimationFrame=cb=>{queue.push(cb);return queue.length;};
      const prevCommit=t.__setCommit(()=>{commits++;});
      follow=true; t.scheduleFollowScrollBottom(); t.scheduleFollowScrollBottom();
      const queued={commits,frames:queue.length}; queue.shift()();
      const flushed=commits;
      window.requestAnimationFrame=undefined; t.scheduleFollowScrollBottom();
      const synchronous=commits;
      window.requestAnimationFrame=oldRaf;
      const det=document.createElement('details'); det.className='codex-worklog'; det.open=true;
      det.innerHTML='<summary>思考</summary><div class="worklog-panel"><div class="worklog-body">内容</div></div>';
      document.getElementById('chatStream').append(det);
      const beforeFold=commits;
      const controller=t.thinkingFoldControllerFor();
      const started=controller.request(det,'fold-key-round-scoped','round-1');
      const immediate={open:det.open,folding:det.classList.contains('is-folding'),committed:controller.hasCommitted('fold-key-round-scoped','round-1')};
      const repeat=controller.request(det,'fold-key-round-scoped','round-1');
      await new Promise(r=>setTimeout(r,260));
      const finished={commits:commits-beforeFold,foldingClass:det.classList.contains('is-folding'),open:det.open,committed:controller.hasCommitted('fold-key-round-scoped','round-1')};
      t.__setCommit(prevCommit);
      det.remove(); return {queued,flushed,synchronous,started,immediate,repeat,finished};
    })()`);
    assert.deepEqual(scroll.queued, {commits:0,frames:1});
    assert.equal(scroll.flushed, 1);
    assert.equal(scroll.synchronous, 2, '无 rAF 沙箱未保持同步贴底');
    assert.equal(scroll.started, true);
    assert.deepEqual(scroll.immediate, {open:false,folding:false,committed:true}, '整轮结束收起未一次性提交到位或仍残留折叠过渡');
    assert.equal(scroll.repeat, false, '同一轮次重复触发折叠');
    assert.deepEqual(scroll.finished, {commits:1,foldingClass:false,open:false,committed:true});

    // 六、滑动窗口截断保真：>24 条后仍增长（28 -> 29），旧 950 字思考截成 300 字不得腰斩；省略心跳不得冲空。
    const trim = await evaluate(`(async () => {
      const t=window.__jitterTest, pause=ms=>new Promise(r=>setTimeout(r,ms));
      const full='完整思考'.repeat(237)+'完整';
      const trace=Array.from({length:28},(_,i)=>({id:'trace-'+i,ts_ms:1000+i,kind:i===6?'thinking':'commentary',text:i===6?full:'阶段说明'+i,truncated:false}));
      __run.reset({stage_metrics:{trace_stream:trace}}); await pause(30);
      const det=__run.think(), before={scrollHeight:det.scrollHeight,height:det.getBoundingClientRect().height,text:det.textContent};
      const slim=[...trace.map(item=>item.id==='trace-6'?{...item,text:full.slice(0,300),truncated:true}:item),
        {id:'trace-28',ts_ms:1028,kind:'commentary',text:'新增阶段说明',truncated:false}];
      const merged=t.preserveTraceStreamFullText({trace_stream:slim},{trace_stream:trace});
      __run.update({stage_metrics:merged}); await pause(30);
      const after={scrollHeight:det.scrollHeight,height:det.getBoundingClientRect().height,text:det.textContent};
      __run.update({stage_metrics:t.preserveTraceStreamFullText({current_phase:'thinking'},__run.current().stage_metrics)}); await pause(30);
      const heartbeat={scrollHeight:det.scrollHeight,height:det.getBoundingClientRect().height,text:det.textContent};
      const unchanged=t.preserveTraceStreamFullText({trace_stream:[{kind:'thinking',text:'新内容',truncated:true}]},{trace_stream:[{kind:'thinking',text:'旧内容',truncated:true}]});
      return {fullLength:full.length,slimLength:slim.length,before,after,heartbeat,sameDet:det===__run.think(),sourceIntact:trace[6].text===full&&trace[6].truncated===false,
        keptFull:merged.trace_stream.find(item=>item.id==='trace-6').text===full,
        keptState:merged.trace_stream.find(item=>item.id==='trace-6').truncated===false,
        heartbeatTrace:__run.current().stage_metrics.trace_stream.length,unchanged:unchanged.trace_stream[0].text};
    })()`);
    assert.equal(trim.fullLength, 950);
    assert.equal(trim.slimLength, 29, '瘦身帧应保持同下标并继续增长');
    assert.ok(trim.before.text.includes('完整思考'.repeat(237)+'完整'), '首帧未展示完整思考');
    assert.ok(trim.after.text.includes('完整思考'.repeat(237)+'完整'), '截断帧腰斩了屏幕完整思考');
    assert.ok(trim.heartbeat.text.includes('完整思考'.repeat(237)+'完整'), '精简心跳冲空了完整思考');
    assert.ok(trim.after.scrollHeight >= trim.before.scrollHeight && trim.after.height >= trim.before.height, '截断帧导致思考区高度缩水');
    assert.ok(trim.heartbeat.scrollHeight >= trim.before.scrollHeight && trim.heartbeat.height >= trim.before.height, '心跳导致思考区高度缩水');
    assert.equal(trim.keptFull, true);
    assert.equal(trim.keptState, true);
    assert.equal(trim.heartbeatTrace, 29);
    assert.equal(trim.sourceIntact, true, '保真处理不得突变后端共享帧');
    assert.equal(trim.sameDet, true);
    assert.equal(trim.unchanged, '新内容', '原本已截断的条目继续增长时不得回退');

    // 七、commentary 已进入思考框后立即隐藏框外重复正文，最终答案与 done 态不受影响。
    const commentary = await evaluate(`(() => {
      const t=window.__jitterTest, phase='正在检查相关配置与运行状态';
      __run.reset({content:phase,stage_metrics:{trace_stream:[{kind:'commentary',text:phase,ts_ms:1}]}});
      const streaming={effective:t.effectiveStreamBody(__run.current(),__run.current().stage_metrics,phase,0),
        prose:document.querySelector('[data-prose-idx]').textContent};
      __run.update({content:stableBody+'最终答案与阶段汇报不同'});
      const answer={effective:t.effectiveStreamBody(__run.current(),__run.current().stage_metrics,'最终答案与阶段汇报不同',0),
        prose:document.querySelector('[data-prose-idx]').textContent};
      __run.update({status:'done',content:phase});
      const done={effective:t.effectiveStreamBody(__run.current(),__run.current().stage_metrics,phase,0),
        prose:document.querySelector('[data-prose-idx]').textContent};
      return {streaming,answer,done};
    })()`);
    assert.equal(commentary.streaming.effective, '', '无后续工具时 commentary 仍重复露出框外');
    assert.equal(commentary.streaming.prose.trim(), '', '正文槽显示了重复阶段汇报');
    assert.equal(commentary.answer.effective, '最终答案与阶段汇报不同');
    assert.ok(commentary.answer.prose.includes('最终答案与阶段汇报不同'));
    assert.equal(commentary.done.effective, '正在检查相关配置与运行状态');
    assert.ok(commentary.done.prose.includes('正在检查相关配置与运行状态'));

    // 八、fastMeta 稳定：工具起停与子代理实时字段只刷新局部槽，不重建正在播放的思考节点。
    const fastMeta = await evaluate(`(async () => {
      const t=window.__jitterTest, pause=ms=>new Promise(r=>setTimeout(r,ms));
      __run.reset({thinking:'持续思考',tool_events:[{id:'tool-1',name:'Bash',status:'done',output:'ok'}],
        subagent_runs:[{id:'run-1',model:'test-model',status:'running',tool_count:1,activity_text:'读取文件'}]});
      const meta=()=>t.streamCardMeta(__run.current(),t.extractInlineThink(__run.current().content,__run.current().thinking),true,0);
      const first=meta();
      __run.update({thinking:'持续思考中',_livePhase:'tools',tool_events:[{id:'tool-1',name:'Bash',status:'running',output:'ok'}],
        subagent_runs:[{id:'run-1',model:'test-model',status:'running',tool_count:2,activity_text:'执行命令'}]}); await pause(30);
      const det=__run.think(), prose=det.querySelector('.worklog-think-prose'), token=prose.querySelector('span.mc-tok');
      const second=meta();
      __run.update({_livePhase:'thinking',tool_events:[{id:'tool-1',name:'Bash',status:'done',output:'ok'}],
        subagent_runs:[{id:'run-1',model:'test-model',status:'running',tool_count:3,activity_text:'已完成'}]}); await pause(30);
      const third=meta();
      return {first:first.fastMeta,second:second.fastMeta,third:third.fastMeta,phaseChanged:first.thinkSig!==second.thinkSig&&second.thinkSig!==third.thinkSig,
        sameDet:det===__run.think(),sameProse:prose===det.querySelector('.worklog-think-prose'),
        sameToken:!!token&&token===det.querySelector('span.mc-tok')&&token.isConnected,
        cached:t.cards.get(1).fastMeta===third.fastMeta};
    })()`);
    assert.equal(fastMeta.second, fastMeta.first, 'livePhase/子代理实时字段击穿了 fastMeta');
    assert.equal(fastMeta.third, fastMeta.first, '工具结束或子代理进度击穿了 fastMeta');
    assert.equal(fastMeta.phaseChanged, true, '高频变化未纳入 thinkSig');
    assert.equal(fastMeta.sameDet, true, '局部刷新重建了思考框');
    assert.equal(fastMeta.sameProse, true, '局部刷新重建了思考段落');
    assert.equal(fastMeta.sameToken, true, '局部刷新破坏了正在播放的柔焦片段');
    assert.equal(fastMeta.cached, true);

    // 十、121/122/123 条轨迹滑窗：被淘汰前缀必须保留，较短 thinking 前缀帧不得回退已展示内容。
    const sliding = await evaluate(`(async () => {
      const t=window.__jitterTest, full='完整思考'.repeat(160);
      const trace=(start,count)=>Array.from({length:count},(_,i)=>{
        const n=start+i;
        return {id:'trace-'+n,ts_ms:1000+n,kind:n%3===0?'thinking':'commentary',text:(n%3===0?'思考':'说明')+n,truncated:false};
      });
      __run.reset({thinking:full,stage_metrics:{trace_stream:trace(0,121)}});
      const oldWS=window.WebSocket; let ws;
      class MockWebSocket { constructor(url){this.url=url;ws=this;} close(){} }
      window.WebSocket=MockWebSocket;
      const oldSync=t.__setSyncMeters(()=>{});
      t.connectThreadWs(77);
      const send=(items,thinking)=>ws.onmessage({data:JSON.stringify({type:'turn_update',thread_id:77,message_id:1,thinking,
        telemetry:{current_phase:'thinking',trace_stream:items}})});
      await send(trace(0,121),full);
      const windows=[];
      for(const [start,total] of [[1,121],[2,122],[3,123]]){
        await send(trace(start,120),full.slice(0,300-(total-121)));
        const items=__run.current().stage_metrics.trace_stream;
        windows.push({total,length:items.length,firstId:items[0]?.id,lastId:items.at(-1)?.id,thinking:__run.current().thinking});
      }
      await send(trace(4,120),full+'继续'); const grown=__run.current().thinking;
      await send(trace(5,120),(full+'继续').slice(0,50)); const shrunk=__run.current().thinking;
      window.WebSocket=oldWS; t.state.threadWs=null; t.__setSyncMeters(oldSync); t.cancelTurn(__run.current());
      return {full,windows,grown,shrunk};
    })()`);
    assert.deepEqual(sliding.windows.map(item=>item.total), [121,122,123]);
    assert.deepEqual(sliding.windows.map(item=>item.length), [121,122,123], '滑窗淘汰前缀未被完整保留');
    assert.ok(sliding.windows.every(item=>item.firstId==='trace-0'), '滑窗后首条轨迹被错误丢弃');
    assert.deepEqual(sliding.windows.map(item=>item.lastId), ['trace-120','trace-121','trace-122']);
    assert.ok(sliding.windows.every(item=>item.thinking===sliding.full), '较短 thinking 前缀帧冲短了已展示思考');
    assert.equal(sliding.grown, sliding.full+'继续', '更长的 thinking 增量未继续增长');
    assert.equal(sliding.shrunk, sliding.full+'继续', '增长后的 thinking 再次被较短前缀帧回退');

    // 十一、AGY 阶段循环不误折；thinking/tools/answer 运行中一律保持展开，整轮 done 一次性收起为单行摘要。
    const agy = await evaluate(`(async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms));
      tStateAuto();
      function tStateAuto(){ window.__jitterTest.state.uiPrefs.thinking_display='auto'; }
      const think={id:'agy-think-1',kind:'thinking',text:'第一阶段思考',ts_ms:1};
      const comm={id:'agy-commentary-1',kind:'commentary',text:'短暂阶段汇报',ts_ms:2};
      const tool={id:'agy-tool-1',kind:'tool',tool_id:'tool-1',text:'Bash',ts_ms:3};
      const think2={id:'agy-think-2',kind:'thinking',text:'第一阶段思考继续',ts_ms:4};
      __run.reset({engine:'agy',thinking:think.text,_livePhase:'thinking',stage_metrics:{current_phase:'thinking',trace_stream:[think]}});
      const det=__run.think();
      const snapshot=name=>({name,open:det.open,connected:det===__run.think()&&det.isConnected,folding:det.classList.contains('is-folding'),
        live:det.classList.contains('is-live-viewport'),expand:!!det.querySelector('[data-expand-live-think]')});
      const loop=[snapshot('thinking')];
      __run.update({content:'阶段后续正文',_livePhase:'answer',stage_metrics:{current_phase:'answer',trace_stream:[think,comm]}}); await pause(60); loop.push(snapshot('commentary'));
      __run.update({_livePhase:'thinking',stage_metrics:{current_phase:'thinking',trace_stream:[think,comm]}}); await pause(60); loop.push(snapshot('thinking-again'));
      __run.update({_livePhase:'tools',tool_events:[{id:'tool-1',name:'Bash',status:'done',output:'ok',detail:'echo ok'}],
        stage_metrics:{current_phase:'tools',trace_stream:[think,comm,tool]}}); await pause(60); loop.push(snapshot('tool-call'));
      __run.update({_livePhase:'thinking',thinking:think2.text,stage_metrics:{current_phase:'thinking',trace_stream:[think,comm,tool,think2]}}); await pause(60); loop.push(snapshot('thinking-after-tool'));
      const declared=[];
      for(const phase of ['thinking','tools']){
        __run.reset({thinking:'独立阶段思考',content:stableBody,_livePhase:phase,stage_metrics:{current_phase:'answer',trace_stream:[think]}});
        await pause(400);
        declared.push({phase,open:__run.think().open,folding:__run.think().classList.contains('is-folding'),
          live:__run.think().classList.contains('is-live-viewport'),expand:!!__run.think().querySelector('[data-expand-live-think]')});
      }
      for(const phase of ['thinking','tools']){
        __run.reset({thinking:'独立阶段思考',content:stableBody,_livePhase:undefined,stage_metrics:{current_phase:phase,trace_stream:[think]}});
        await pause(400);
        declared.push({phase:'current_phase-'+phase,open:__run.think().open,folding:__run.think().classList.contains('is-folding'),
          live:__run.think().classList.contains('is-live-viewport'),expand:!!__run.think().querySelector('[data-expand-live-think]')});
      }
      __run.reset({thinking:'稳定折叠思考',_livePhase:'thinking',stage_metrics:{current_phase:'thinking',trace_stream:[think]}});
      const foldDet=__run.think(), initiallyOpen=foldDet.open;
      __run.update({content:stableBody,_livePhase:'answer',stage_metrics:{current_phase:'answer',trace_stream:[think]}});
      await pause(80);
      const streamingAnswer={open:foldDet.open,connected:foldDet===__run.think()&&foldDet.isConnected,
        folding:foldDet.classList.contains('is-folding'),live:foldDet.classList.contains('is-live-viewport'),
        expand:!!foldDet.querySelector('[data-expand-live-think]'),
        maxHeight:getComputedStyle(foldDet.querySelector(':scope > .worklog-panel')).maxHeight,
        rule:window.__jitterTest.thinkingStateFor(__run.current()).open};
      __run.update({status:'done'}); await pause(60);
      const doneDet=__run.think();
      const done={open:doneDet.open,folding:doneDet.classList.contains('is-folding'),live:doneDet.classList.contains('is-live-viewport'),
        hasBody:!!doneDet.querySelector('.worklog-body'),summary:doneDet.querySelector('summary')?.textContent||''};
      return {loop,declared,initiallyOpen,streamingAnswer,done,staysClosed:!__run.think().open};
    })()`);
    assert.ok(agy.loop.every(item=>item.open&&item.connected&&!item.folding&&!item.live&&!item.expand), 'AGY thinking/commentary/tool_call/thinking 循环发生误折或重建');
    assert.deepEqual(agy.loop.map(item=>item.name), ['thinking','commentary','thinking-again','tool-call','thinking-after-tool']);
    assert.ok(agy.declared.every(item=>item.open&&!item.folding&&!item.live&&!item.expand), '正文非空且 _livePhase/current_phase 为 thinking/tools 时仍被折叠');
    assert.equal(agy.initiallyOpen, true);
    assert.deepEqual(agy.streamingAnswer, {open:true,connected:true,folding:false,live:false,expand:false,maxHeight:'none',rule:true},
      '运行中正文晋升或进入 answer 阶段发生了中途折叠');
    assert.equal(agy.done.open, false);
    assert.equal(agy.done.folding, false, '整轮结束收起仍残留高度过渡');
    assert.equal(agy.done.live, false);
    assert.equal(agy.done.hasBody, false, '整轮结束收起后仍保留思考正文 DOM');
    assert.match(agy.done.summary, /思考过程|已处理|用时|已完成|正在|待你回答/, '整轮结束收起后缺少单行摘要');
    assert.equal(agy.staysClosed, true, '自动折叠后又被后续帧弹回');

    // 十一补、auto 下 plan 与多批子代理交替：完成/盲审/再派单间隙不得收起再弹开。
    const planJitter = await evaluate(`(async () => {
      const t=window.__jitterTest, pause=ms=>new Promise(r=>setTimeout(r,ms));
      t.state.uiPrefs.thinking_display='auto';
      const long='计划与子代理切换期间的持续思考内容，用于确认思考框始终自然高度展开。'.repeat(40);
      const plan={id:'plan-jitter',title:'update_steps',status:'done',detail:JSON.stringify({steps:[
        {title:'检查输入',status:'in_progress'},{title:'验证输出',status:'pending'}]})};
      const run1={id:'run-jitter-1',status:'running',tool_count:1,child_count:0,round_index:1};
      const run2={id:'run-jitter-2',status:'running',tool_count:1,child_count:0,round_index:2};
      let foldCalls=0,closedSamples=0;
      const controller=t.thinkingFoldControllerFor(),oldRequest=controller.request;
      controller.request=function(...args){const result=oldRequest.apply(this,args);if(result)foldCalls++;return result;};
      const foldActive=()=>typeof controller.isActive==='function'&&controller.isActive();
      const snapshot=name=>{
        const msg=__run.current(),det=__run.think(),panel=det.querySelector(':scope > .worklog-panel'),parsed=t.extractInlineThink(msg.content,msg.thinking);
        return {name,open:det.open,live:det.classList.contains('is-live-viewport'),folding:det.classList.contains('is-folding'),
          expand:!!det.querySelector('[data-expand-live-think]'),
          maxHeight:panel?getComputedStyle(panel).maxHeight:null,
          overflowY:panel?getComputedStyle(panel).overflowY:null,
          natural:panel?Math.round(panel.getBoundingClientRect().height)===panel.scrollHeight:true,
          planLength:t.splitTraceTools(msg.tool_events||[]).plan.length,running:t.hasRunningSubagent(msg),activity:t.hasSubagentActivity(msg),
          rule:t.thinkingStateFor(msg).open,foldActive:foldActive()};
      };
      const poll=setInterval(()=>{const det=__run.think();if(det&&!det.open)closedSamples++;},5);
      try{
        __run.reset({thinking:long,tool_events:[plan],subagent_runs:[{...run1}]});
        const det=__run.think(),first=snapshot('plan-run-1');
        __run.update({subagent_runs:[{...run1,status:'done'}]});await pause(450);
        const gap1=snapshot('run-1-done-review-gap');
        __run.update({subagent_runs:[{...run1,status:'done'},{...run2}]});await pause(30);
        const secondStart=snapshot('run-2-started');
        __run.update({subagent_runs:[{...run1,status:'done'},{...run2,status:'done'}]});await pause(450);
        const gap2=snapshot('run-2-done-next-gap');
        const sameDet=det===__run.think()&&det.isConnected,foldCallsBeforeDone=foldCalls,closedBeforeDone=closedSamples;

        // 子代理活动间隙必须保持展开，且不能遗留进行中的自动折叠。
        const gapState=t.thinkingStateFor(__run.current());
        const schedule={open:gapState.open,foldActive:foldActive()};

        // 子代理工具已发起、subagent_runs 尚未回填时，同样不能暴露 plan 折叠窗口。
        __run.reset({thinking:long,tool_events:[plan,{id:'launch-jitter',title:'Bash',status:'running',detail:'tailai-subagent "检查回归"'}],subagent_runs:[]});
        const toolOnlyStart=snapshot('subagent-tool-before-runs');await pause(450);
        const toolOnlyGap=snapshot('subagent-tool-before-runs-settled');
        const wrappedActivity=t.hasSubagentActivity({status:'streaming',subagent_runs:[],tool_events:[{tool:{title:'Bash',detail:'tailai-subagent'}}]});

        // 整轮完成后统一收起；终态不得被已完成的子代理记录永久撑开。
        __run.reset({thinking:long,tool_events:[plan],subagent_runs:[{...run1,status:'done'},{...run2,status:'done'}]});
        const beforeDone=snapshot('before-done');__run.update({status:'done'});await pause(30);
        const doneDet=__run.think();
        const done={...snapshot('done'),hasBody:!!doneDet.querySelector('.worklog-body'),
          summary:doneDet.querySelector('summary')?.textContent||''},doneActivity=t.hasSubagentActivity(__run.current());

        // 对照组：没有任何子代理活动的纯步骤轮次仍保持“步骤展开、思考收起”。
        __run.reset({thinking:long,tool_events:[plan],subagent_runs:[]});
        const pure=snapshot('plan-only'),pureStepsOpen=document.querySelector('.codex-steps-worklog').open;await pause(450);
        const pureAfter=snapshot('plan-only-settled');
        return {first,gap1,secondStart,gap2,sameDet,foldCallsBeforeDone,closedBeforeDone,schedule,
          toolOnlyStart,toolOnlyGap,wrappedActivity,beforeDone,done,doneActivity,pure,pureStepsOpen,pureAfter};
      }finally{clearInterval(poll);controller.request=oldRequest;}
    })()`);
    for (const sample of [planJitter.first, planJitter.gap1, planJitter.secondStart, planJitter.gap2,
      planJitter.beforeDone]) {
      assert.equal(sample.open, true, sample.name + ' 思考框被折叠');
      assert.equal(sample.live, false, sample.name + ' 错误进入 is-live-viewport 内滚视窗');
      assert.equal(sample.folding, false, sample.name + ' 触发了自动折叠');
      assert.equal(sample.expand, false, sample.name + ' 运行中不应出现展开按钮');
      assert.equal(sample.maxHeight, 'none', sample.name + ' 运行中思考面板被限高');
      assert.equal(sample.overflowY, 'visible', sample.name + ' 运行中思考面板出现内滚');
      assert.equal(sample.natural, true, sample.name + ' 运行中思考面板未保持自然高度');
      assert.equal(sample.rule, true, sample.name + ' thinkingViewState 未保持展开');
      assert.equal(sample.activity, true, sample.name + ' 未识别到本轮子代理活动');
      assert.equal(sample.foldActive, false, sample.name + ' 遗留了进行中的思考折叠');
    }
    for (const sample of [planJitter.toolOnlyStart, planJitter.toolOnlyGap]) {
      assert.equal(sample.open, true, sample.name + ' 思考框被折叠');
      assert.equal(sample.live, false, sample.name + ' 自然高度面板不应进入 is-live-viewport');
      assert.equal(sample.folding, false);
      assert.equal(sample.expand, false, sample.name + ' 自然高度面板不应显示展开按钮');
      assert.equal(sample.maxHeight, 'none');
      assert.equal(sample.natural, true, sample.name + ' 首心跳前子代理命令未保持自然高度');
      assert.equal(sample.activity, true, sample.name + ' 未识别真实子代理命令');
    }
    for (const sample of [planJitter.gap1, planJitter.gap2, planJitter.toolOnlyGap]) {
      assert.equal(sample.planLength > 0, true, sample.name + ' 缺少 plan 对照条件');
      assert.equal(sample.running, false, sample.name + ' 夹具未覆盖无 running 子代理间隙');
    }
    assert.equal(planJitter.sameDet, true, '子代理切换期间思考框节点被重建');
    assert.equal(planJitter.foldCallsBeforeDone, 0, 'plan + 子代理流式时间线触发过自动折叠');
    assert.equal(planJitter.closedBeforeDone, 0, 'plan + 子代理流式时间线经历过收起再弹开');
    assert.deepEqual(planJitter.schedule, {open:true,foldActive:false}, '子代理活动间隙未保持展开');
    assert.equal(planJitter.wrappedActivity, true, '嵌套 tool 字段的子代理工具未被识别');
    assert.equal(planJitter.done.open, false, '整轮完成后思考框未正常收起');
    assert.equal(planJitter.done.live, false, '整轮完成后仍保留流式内滚视窗');
    assert.equal(planJitter.done.folding, false, '整轮完成收起仍残留高度过渡');
    assert.equal(planJitter.done.expand, false);
    assert.equal(planJitter.done.hasBody, false, '整轮完成收起后仍保留思考正文 DOM');
    assert.match(planJitter.done.summary, /思考过程|已处理|用时|已完成|正在|待你回答/, '整轮完成收起缺少单行摘要');
    assert.equal(planJitter.done.rule, false, '终态 thinkingViewState 未按计划步骤收起');
    assert.equal(planJitter.doneActivity, false, '终态仍被判定为子代理活动');
    assert.equal(planJitter.pure.open, false, '纯步骤轮次思考框未按原规则收起');
    assert.equal(planJitter.pure.live, false, '纯步骤轮次错误保留流式视窗');
    assert.equal(planJitter.pure.activity, false, '纯步骤轮次被误判为子代理活动');
    assert.equal(planJitter.pure.rule, false, '纯步骤轮次 thinkingViewState 被改变');
    assert.equal(planJitter.pureStepsOpen, true, '纯步骤轮次执行步骤未展开');
    assert.equal(planJitter.pureAfter.open, false, '纯步骤轮次等待防抖期后错误弹开');

    // 十二、auto 运行中思考保持自然高度展开：无内滚视窗、无限高、无展开按钮，阶段切换与正文晋升都不折叠，done 一次性收起。
    await evaluate(`window.__probeNaturalThinking = async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms));
      window.__jitterTest.state.uiPrefs.thinking_display='auto';
      const measure=()=>{
        const det=__run.think(),panel=det.querySelector(':scope > .worklog-panel'),style=getComputedStyle(panel),rect=panel.getBoundingClientRect();
        return {height:Math.round(rect.height),clientHeight:panel.clientHeight,scrollHeight:panel.scrollHeight,
          maxHeight:style.maxHeight,overflowY:style.overflowY,open:det.open,
          live:det.classList.contains('is-live-viewport'),folding:det.classList.contains('is-folding'),
          expand:!!det.querySelector('[data-expand-live-think]'),btn:!!det.querySelector('.worklog-expand-btn')};
      };
      const short='短思考内容';
      __run.reset({thinking:short,_livePhase:'thinking'});
      const natural=measure();
      const long=Array.from({length:60},(_,i)=>'第'+(i+1)+'段持续增长的思考内容，用于验证自然高度而不是内部滚动。').join('\\n\\n');
      __run.reset({thinking:long,_livePhase:'thinking'});
      const initial=measure(); await pause(20);
      __run.update({thinking:long+'\\n\\n新增第一段'}); await pause(80); const appended=measure();
      __run.update({content:stableBody,_livePhase:'answer'}); await pause(80); const promoted=measure();
      __run.update({_livePhase:'thinking'}); await pause(80); const backToThinking=measure();
      __run.update({status:'done'}); await pause(80);
      const doneDet=__run.think();
      const done={open:doneDet.open,folding:doneDet.classList.contains('is-folding'),live:doneDet.classList.contains('is-live-viewport'),
        expand:!!doneDet.querySelector('[data-expand-live-think]'),hasBody:!!doneDet.querySelector('.worklog-body'),
        summary:doneDet.querySelector('summary')?.textContent||''};
      return {natural,initial,appended,promoted,backToThinking,done};
    }; 1`);
    const naturalDesktop = await evaluate(`window.__probeNaturalThinking()`);
    assert.equal(naturalDesktop.natural.open, true);
    assert.equal(naturalDesktop.natural.live, false, '运行中出现已删除的 is-live-viewport 内滚视窗');
    assert.equal(naturalDesktop.natural.expand, false, '运行中不应显示展开按钮');
    assert.equal(naturalDesktop.natural.btn, false);
    assert.equal(naturalDesktop.natural.maxHeight, 'none');
    assert.equal(naturalDesktop.natural.overflowY, 'visible');
    assert.ok(naturalDesktop.natural.height<180 && naturalDesktop.natural.scrollHeight===naturalDesktop.natural.clientHeight, '桌面短思考未从内容自然高度开始');
    for (const key of ['initial','appended','promoted','backToThinking']) {
      const sample = naturalDesktop[key];
      assert.equal(sample.open, true, key + ' 运行中思考框被折叠');
      assert.equal(sample.live, false, key + ' 运行中错误进入 is-live-viewport');
      assert.equal(sample.folding, false, key + ' 运行中触发折叠');
      assert.equal(sample.expand, false, key + ' 运行中出现展开按钮');
      assert.equal(sample.maxHeight, 'none', key + ' 运行中思考面板被限高');
      assert.equal(sample.overflowY, 'visible', key + ' 运行中思考面板出现内滚');
      assert.equal(sample.height, sample.scrollHeight, key + ' 运行中思考面板未保持自然高度');
    }
    assert.ok(naturalDesktop.appended.height>naturalDesktop.initial.height, '新增思考段落后自然高度未增长');
    assert.ok(naturalDesktop.promoted.height>=naturalDesktop.initial.height, '正文晋升时运行中思考区高度回缩');
    assert.ok(naturalDesktop.backToThinking.height>=naturalDesktop.initial.height, '阶段回切 thinking 时思考区高度回缩');
    assert.equal(naturalDesktop.done.open, false, '整轮 done 后未一次性收起');
    assert.equal(naturalDesktop.done.folding, false, '整轮 done 收起仍残留高度过渡');
    assert.equal(naturalDesktop.done.live, false);
    assert.equal(naturalDesktop.done.expand, false);
    assert.equal(naturalDesktop.done.hasBody, false, '整轮 done 收起后仍保留思考正文 DOM');
    assert.match(naturalDesktop.done.summary, /思考过程|已处理|用时|已完成|正在|待你回答/, '整轮 done 收起缺少单行摘要');
    await dev('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 1, mobile: true});
    const naturalMobile = await evaluate(`window.__probeNaturalThinking()`);
    assert.equal(naturalMobile.natural.live, false);
    assert.equal(naturalMobile.natural.expand, false);
    assert.equal(naturalMobile.natural.maxHeight, 'none');
    assert.equal(naturalMobile.natural.overflowY, 'visible');
    assert.ok(naturalMobile.natural.height<156 && naturalMobile.natural.scrollHeight===naturalMobile.natural.clientHeight, '窄屏短思考未从内容自然高度开始');
    for (const key of ['initial','appended','promoted','backToThinking']) {
      const sample = naturalMobile[key];
      assert.equal(sample.open, true, '窄屏 ' + key + ' 运行中思考框被折叠');
      assert.equal(sample.live, false, '窄屏 ' + key + ' 错误进入 is-live-viewport');
      assert.equal(sample.folding, false);
      assert.equal(sample.expand, false);
      assert.equal(sample.maxHeight, 'none', '窄屏 ' + key + ' 思考面板被限高');
      assert.equal(sample.overflowY, 'visible', '窄屏 ' + key + ' 思考面板出现内滚');
      assert.equal(sample.height, sample.scrollHeight, '窄屏 ' + key + ' 未保持自然高度');
    }
    assert.ok(naturalMobile.appended.height>naturalMobile.initial.height, '窄屏新增思考段落后自然高度未增长');
    assert.equal(naturalMobile.done.open, false, '窄屏整轮 done 后未一次性收起');
    assert.equal(naturalMobile.done.folding, false);
    assert.equal(naturalMobile.done.hasBody, false);
    assert.match(naturalMobile.done.summary, /思考过程|已处理|用时|已完成|正在|待你回答/);
    await dev('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});

    // 十二补、含子代理轮次精准退出限高：自然高度、无内滚动/展开按钮，心跳复用卡片且单卡稳高。
    await dev('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});
    await evaluate(`window.__probeSubagentViewport = async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms)),t=window.__jitterTest;
      t.state.uiPrefs.thinking_display='auto';
      const long='子代理自然高度思考内容，用于确认不会被外层视窗截断。'.repeat(80);
      const runs=Array.from({length:4},(_,i)=>({id:'natural-'+(i+1),status:'running',harness:'codex',harness_name:'Codex',model:'test-model',
        task:'核验自然高度 '+(i+1),task_preview:'核验自然高度 '+(i+1),tool_count:i+1,child_count:0,ts_ms:1000+i,
        activity_kind:'tool',activity_text:'正在执行步骤 '+(i+1)}));
      __run.reset({thinking:long,content:stableBody,subagent_runs:runs});
      // mc-card-in 为 320ms 缩放动画；getBoundingClientRect 必须等入场结束后再比较布局高度。
      await pause(380);
      const det=__run.think(),panel=det.querySelector(':scope > .worklog-panel'),style=getComputedStyle(panel);
      const measure=()=>({height:Math.round(panel.getBoundingClientRect().height),clientHeight:panel.clientHeight,scrollHeight:panel.scrollHeight,
        maxHeight:style.maxHeight,overflowY:style.overflowY,live:det.classList.contains('is-live-viewport'),
        expand:!!det.querySelector('[data-expand-live-think]'),cards:det.querySelectorAll('.subagent-card').length,
        topoCards:det.querySelectorAll('.subagent-topo-workers .subagent-card').length});
      const initial=measure(),nodes=[...det.querySelectorAll('.subagent-card')],heights=nodes.map(node=>node.getBoundingClientRect().height);
      const regionSelectors=['.subagent-card-head','.subagent-card-tags','.subagent-activity','.subagent-card-foot'];
      const regions=()=>nodes.map(node=>Object.fromEntries(regionSelectors.map(selector=>[selector,node.querySelector(selector)?.getBoundingClientRect().height||0])));
      const beforeRegions=regions();
      const separators=nodes.map(node=>[...node.querySelectorAll('.subagent-card-stats i')]);
      const excluded=t.hasLiveSubagentViewportExclusion(__run.current(),{inlineSubagentBatches:[{runs}]});
      const direct=t.thinkingStateFor(__run.current()).liveViewport;
      for(let i=0;i<4;i++){
        __run.update({subagent_runs:runs.map((run,n)=>({...run,duration_ms:2000+(i*4+n)*1000,activity_text:'正在执行步骤 '+(n+1)+'｜心跳 '+i,tool_count:n+1+i}))});
        await pause(35);
      }
      const heartbeat={sameNodes:nodes.every((node,i)=>node===det.querySelectorAll('.subagent-card')[i]&&node.isConnected),
        sameHeights:nodes.every((node,i)=>Math.abs(node.getBoundingClientRect().height-heights[i])<=0.5),
        activityRows:nodes.every(node=>node.querySelectorAll('.subagent-activity').length===1),
        sameSeparators:separators.every((parts,i)=>parts.length===1&&parts[0]===nodes[i].querySelectorAll('.subagent-card-stats i')[0]),
        svgBranches:det.querySelectorAll('.subagent-topo-branch').length};
      const afterRegions=regions();
      return {initial,heartbeat,excluded,direct,diagnostics:nodes.map((node,i)=>({id:node.dataset.subagentId,before:heights[i],after:node.getBoundingClientRect().height,
        regions:Object.fromEntries(regionSelectors.map(selector=>[selector,afterRegions[i][selector]-beforeRegions[i][selector]]))}))};
    }; window.__probeSubagentViewport()`);
    const subagentDesktop = await evaluate(`window.__probeSubagentViewport()`);
    assert.equal(subagentDesktop.excluded, true);
    assert.equal(subagentDesktop.direct, false);
    assert.equal(subagentDesktop.initial.live, false, '含子代理流式轮次未退出 is-live-viewport');
    assert.equal(subagentDesktop.initial.maxHeight, 'none');
    assert.equal(subagentDesktop.initial.overflowY, 'visible');
    assert.equal(subagentDesktop.initial.expand, false, '含子代理自然高度面板不应显示展开按钮');
    assert.equal(subagentDesktop.initial.height, subagentDesktop.initial.scrollHeight, '含子代理面板仍被内滚动框截断');
    assert.equal(subagentDesktop.initial.cards, 4);
    assert.equal(subagentDesktop.initial.topoCards, 4);
    if (!subagentDesktop.heartbeat.sameHeights) console.log('子代理卡片高度诊断', JSON.stringify(subagentDesktop.diagnostics));
    assert.deepEqual(subagentDesktop.heartbeat, {sameNodes:true,sameHeights:true,activityRows:true,sameSeparators:true,svgBranches:4});
    await dev('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 1, mobile: true});
    const subagentMobile = await evaluate(`window.__probeSubagentViewport()`);
    assert.equal(subagentMobile.initial.live, false);
    assert.equal(subagentMobile.initial.maxHeight, 'none');
    assert.equal(subagentMobile.initial.overflowY, 'visible');
    assert.equal(subagentMobile.initial.expand, false);
    assert.equal(subagentMobile.initial.height, subagentMobile.initial.scrollHeight);
    assert.equal(subagentMobile.heartbeat.sameNodes, true);
    assert.equal(subagentMobile.heartbeat.sameHeights, true);
    assert.equal(subagentMobile.heartbeat.sameSeparators, true, '手机端子代理耗时刷新重建了分隔符结构');
    if (!subagentMobile.heartbeat.sameHeights) console.log('手机子代理卡片高度诊断', JSON.stringify(subagentMobile.diagnostics));

    // 十二补二、普通工具参数提到“子代理”时仍保持自然高度，且真实命令识别不受影响。
    await dev('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});
    const scheduleOnly = await evaluate(`(() => {
      const t=window.__jitterTest;
      t.state.uiPrefs.thinking_display='auto';
      const tool={id:'schedule-1',name:'schedule',title:'schedule',status:'running',detail:JSON.stringify({command:'检查并发写 static/app.css 的子代理进程是否结束'})};
      __run.reset({thinking:'普通定时工具的长思考内容。'.repeat(100),tool_events:[tool]});
      const det=__run.think(),panel=det.querySelector(':scope > .worklog-panel');
      return {open:det.open,live:det.classList.contains('is-live-viewport'),folding:det.classList.contains('is-folding'),
        height:Math.round(panel.getBoundingClientRect().height),scrollHeight:panel.scrollHeight,
        maxHeight:getComputedStyle(panel).maxHeight,overflowY:getComputedStyle(panel).overflowY,
        expand:!!det.querySelector('[data-expand-live-think]'),btn:!!det.querySelector('.worklog-expand-btn'),
        excluded:t.hasLiveSubagentViewportExclusion(__run.current(),{items:[]}),isSubagent:t.isSubagentTool(tool),
        command:t.isSubagentTool({name:'run_command',detail:'tailai-subagent check'}),
        crewdeckCommand:t.isSubagentTool({name:'run_command',detail:'crewdeck-subagent check'}),
        tailaiAction:t.classifyShellAction('tailai-subagent check'),crewdeckAction:t.classifyShellAction('crewdeck-subagent check'),
        named:t.isSubagentTool({name:'delegate',detail:'普通说明'}),runId:t.isSubagentTool({name:'schedule',run_id:'sa_1',detail:'普通说明'})};
    })()`);
    assert.deepEqual(scheduleOnly, {open:true,live:false,folding:false,height:scheduleOnly.height,scrollHeight:scheduleOnly.scrollHeight,
      maxHeight:'none',overflowY:'visible',expand:false,btn:false,excluded:false,isSubagent:false,command:true,crewdeckCommand:true,
      tailaiAction:'委派子代理',crewdeckAction:'委派子代理',named:true,runId:true});
    assert.ok(scheduleOnly.height===scheduleOnly.scrollHeight && scheduleOnly.height>180, '普通工具长思考未保持自然高度');

    // 十二补四、两个品牌的子代理命令在首条 run 到达前均应退出 180px/156px 限高与折叠态。
    await evaluate(`window.__probeCommandViewport = async command => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms)),t=window.__jitterTest;
      t.state.uiPrefs.thinking_display='auto';
      const long='子代理命令先于心跳到达时的自然高度思考。'.repeat(100);
      const plan={id:'plan-command',title:'update_steps',status:'done',detail:JSON.stringify({steps:[{title:'检查',status:'in_progress'}]})};
      const launch={id:'launch-command',title:'Bash',status:'running',detail:command+' "检查回归"'};
      __run.reset({thinking:long,content:stableBody,tool_events:[plan,launch],subagent_runs:[]});
      const det=__run.think(),panel=det.querySelector(':scope > .worklog-panel');
      await pause(450);
      return {open:det.open,live:det.classList.contains('is-live-viewport'),folding:det.classList.contains('is-folding'),
        maxHeight:getComputedStyle(panel).maxHeight,overflowY:getComputedStyle(panel).overflowY,expand:!!det.querySelector('[data-expand-live-think]'),
        activity:t.hasSubagentActivity(__run.current()),excluded:t.hasLiveSubagentViewportExclusion(__run.current(),{items:[]}),
        rule:t.thinkingStateFor(__run.current()).open,
        foldActive:typeof t.thinkingFoldControllerFor().isActive==='function'?t.thinkingFoldControllerFor().isActive():false,
        sameDet:det===__run.think()&&det.isConnected};
    }; 1`);
    const commandDesktop = await evaluate(`window.__probeCommandViewport('crewdeck-subagent')`);
    assert.deepEqual(commandDesktop, {open:true,live:false,folding:false,maxHeight:'none',overflowY:'visible',expand:false,
      activity:true,excluded:true,rule:true,foldActive:false,sameDet:true}, '桌面 crewdeck-subagent 首心跳前仍误入限高或折叠态');
    await dev('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 1, mobile: true});
    const commandMobile = await evaluate(`window.__probeCommandViewport('crewdeck-subagent')`);
    assert.deepEqual(commandMobile, {open:true,live:false,folding:false,maxHeight:'none',overflowY:'visible',expand:false,
      activity:true,excluded:true,rule:true,foldActive:false,sameDet:true}, '390px crewdeck-subagent 首心跳前仍误入 156px 限高或折叠态');
    await dev('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});

    // 十二补五、全量轨迹签名感知非尾条补报、尾条同长度改写及中段同长度改写。
    const traceSignature = await evaluate(`(() => {
      const t=window.__jitterTest,first='开头'+'甲'.repeat(80)+'结尾';
      const trace=[{id:'trace-a',kind:'thinking',text:first},{id:'trace-b',kind:'commentary',text:'尾条同长度改写'}];
      const sig=items=>t.thinkingTraceSignature({thinking_ms:100,trace_stream:items});
      const base=sig(trace),unchanged=sig(trace.map(item=>({...item})))===base;
      const middle=first.slice(0,42)+'乙'+first.slice(43);
      const nonTailRewrite=sig(trace.map((item,i)=>i===0?{...item,text:middle}:item))!==base;
      const tailRewrite=sig(trace.map((item,i)=>i===1?{...item,text:'改'+item.text.slice(1)}:item))!==base;
      const nonTailAppend=sig(trace.map((item,i)=>i===0?{...item,text:item.text+'补'}:item))!==base;
      const idChanged=sig(trace.map((item,i)=>i===0?{...item,id:'trace-a2'}:item))!==base;
      const kindChanged=sig(trace.map((item,i)=>i===0?{...item,kind:'commentary'}:item))!==base;
      return {unchanged,nonTailRewrite,tailRewrite,nonTailAppend,idChanged,kindChanged,
        durationChanged:t.thinkingTraceSignature({thinking_ms:101,trace_stream:trace})!==base,
        middleKeepsEnds:middle.slice(0,12)===first.slice(0,12)&&middle.slice(-12)===first.slice(-12)};
    })()`);
    assert.equal(traceSignature.unchanged, true, '相同轨迹签名不稳定');
    assert.equal(traceSignature.middleKeepsEnds, true, '夹具未覆盖首尾不变的中段改写');
    for (const key of ['nonTailRewrite','tailRewrite','nonTailAppend','idChanged','kindChanged','durationChanged']) {
      assert.equal(traceSignature[key], true, '轨迹签名漏感知：'+key);
    }

    // 十二补六、超过一屏的上方内容增长仍补偿阅读锚点，并在滚动边界处钳制。
    const largeAnchor = await evaluate(`(() => {
      const t=window.__jitterTest;
      __run.reset({thinking:'大块展开锚点测试'});
      const stream=document.getElementById('chatStream'),sc=document.getElementById('chatScroll');
      const top=document.createElement('div');top.style.height='800px';stream.prepend(top);
      const named=document.createElement('div');named.dataset.msgId='large-anchor';named.style.height='40px';
      stream.insertBefore(named,stream.querySelector('article'));
      const tail=document.createElement('div');tail.style.height='2400px';stream.append(tail);
      const oldFollow=t.__setFollowState(false),oldHeight=sc.style.height,oldOverflow=sc.style.overflowY;
      sc.style.height='600px';sc.style.overflowY='auto';sc.scrollTop=700;
      const beforeScroll=sc.scrollTop,beforeTop=named.getBoundingClientRect().top;
      const anchor={node:named,anchorKey:'message:large-anchor',sc,oldTop:beforeTop,beforeTop:beforeScroll};
      top.style.height=(800+sc.clientHeight+320)+'px';
      const delta=named.getBoundingClientRect().top-beforeTop;
      t.restoreChatScrollAnchor(anchor);
      const afterTop=named.getBoundingClientRect().top,compensated=sc.scrollTop-beforeScroll;
      const second={node:named,anchorKey:'message:large-anchor',sc,oldTop:named.getBoundingClientRect().top,beforeTop:sc.scrollTop};top.style.height=(Number.parseFloat(top.style.height)+10000)+'px';
      t.restoreChatScrollAnchor(second);
      const maxScrollTop=Math.max(0,sc.scrollHeight-sc.clientHeight),clampedTop=sc.scrollTop,clientHeight=sc.clientHeight;
      t.__setFollowState(oldFollow);sc.style.height=oldHeight;sc.style.overflowY=oldOverflow;
      return {hasAnchor:!!anchor,delta,clientHeight,beforeTop,afterTop,compensated,clampedTop,maxScrollTop};
    })()`);
    assert.equal(largeAnchor.hasAnchor, true, '大块展开用例未捕获到具名锚点');
    assert.ok(largeAnchor.delta>largeAnchor.clientHeight+100, '夹具未形成超过一屏的上方增长');
    assert.ok(Math.abs(largeAnchor.afterTop-largeAnchor.beforeTop)<=1, '超过一屏的展开放弃了阅读锚点补偿');
    assert.ok(Math.abs(largeAnchor.compensated-largeAnchor.delta)<=1, '锚点补偿量与实际位移不符');
    assert.ok(Number.isFinite(largeAnchor.clampedTop)&&largeAnchor.clampedTop>=0&&largeAnchor.clampedTop<=largeAnchor.maxScrollTop+0.5, '锚点补偿未钳制到合法滚动范围');

    // 十二补七、自动折叠启动后高频增量只启动一次，并保持同一面板与计时器直至完成。

    // 十二补三、follow=false 时高频吐字与心跳不得自动上滑，上方内容增高应补偿阅读锚点。
    const anchorSamples = await evaluate(`(async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms)),t=window.__jitterTest;
      t.state.uiPrefs.thinking_display='auto';
      const runs=Array.from({length:4},(_,i)=>({id:'anchor-'+(i+1),status:'running',harness:'codex',harness_name:'Codex',model:'test-model',
        task:'锚点子代理 '+(i+1),task_preview:'锚点子代理 '+(i+1),tool_count:1,ts_ms:1000+i,activity_kind:'tool',activity_text:'执行中'}));
      let thinking='锚点上方持续增长的思考内容。'.repeat(40);
      __run.reset({thinking,subagent_runs:runs});
      const stream=document.querySelector('#chatStream'),spacer=document.createElement('div');
      spacer.style.height='1600px';stream.prepend(spacer);
      const tailSpacer=document.createElement('div');tailSpacer.style.height='1600px';stream.append(tailSpacer);
      await pause(380);
      const sc=document.querySelector('#chatScroll'),det=__run.think(),card=det.querySelector('.subagent-card[data-subagent-id="anchor-1"]');
      sc.style.height='700px';sc.style.overflowY='auto';
      follow=false;
      sc.scrollTop+=card.getBoundingClientRect().top-sc.getBoundingClientRect().top-8;
      const before=sc.scrollTop,cardTop=card.getBoundingClientRect().top,samples=[];
      for(let i=0;i<8;i++){
        thinking+='\\n\\n新增思考段落 '+i+'，用于验证阅读锚点不会被 morph 拉向上方。';
        __run.update({thinking,subagent_runs:runs.map((run,n)=>({...run,tool_count:n+1+i,activity_text:'执行中｜心跳 '+i}))});
        await pause(25);
        samples.push({scrollTop:sc.scrollTop,cardTop:card.getBoundingClientRect().top,follow});
      }
      follow=true;sc.style.height='';sc.style.overflowY='';
      return {before,samples};
    })()`);
    assert.equal(anchorSamples.samples.length, 8);
    assert.ok(anchorSamples.samples.every(sample=>sample.follow===false), '心跳误恢复 follow');
    assert.ok(anchorSamples.samples.every(sample=>sample.scrollTop>=anchorSamples.before-0.5), '流式吐字/心跳导致 scrollTop 自动递减');
    if (anchorSamples.samples.some(sample=>Math.abs(sample.cardTop-anchorSamples.samples[0].cardTop)>1)) console.log('滚动锚点诊断', JSON.stringify(anchorSamples));
    assert.ok(anchorSamples.samples.every(sample=>Math.abs(sample.cardTop-anchorSamples.samples[0].cardTop)<=1), '具名子代理卡片阅读锚点发生位移：'+JSON.stringify(anchorSamples));

    // 十三、运行中正文晋升/整卡刷新都不触发折叠且保持完整自然高度；整轮 done 一次性收起为单行摘要，无高度动画。
    await evaluate(`window.__probeFoldStart = async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms)),t=window.__jitterTest;
      t.state.uiPrefs.thinking_display='auto';
      const long='折叠起点测试\\n\\n'.repeat(80),starts=[];
      const controller=t.thinkingFoldControllerFor(),oldRequest=controller.request;
      controller.request=function(...args){const result=oldRequest.apply(this,args);if(result)starts.push('request');return result;};
      try{
        __run.reset({thinking:long,_livePhase:'thinking'});
        let det=__run.think(),panel=det.querySelector(':scope > .worklog-panel');
        const full=panel.scrollHeight,visible=Math.round(panel.getBoundingClientRect().height);
        __run.update({content:stableBody,_livePhase:'answer'}); await pause(60);
        const local={open:det.open,folding:det.classList.contains('is-folding'),height:Math.round(panel.getBoundingClientRect().height),
          full:panel.scrollHeight,starts:[...starts]};
        __run.reset({thinking:long,_livePhase:'thinking'});
        __run.update({model:'force-full-card',content:stableBody,_livePhase:'answer'}); await pause(60);
        const det2=__run.think(),panel2=det2.querySelector(':scope > .worklog-panel');
        const card={open:det2.open,folding:det2.classList.contains('is-folding'),height:Math.round(panel2.getBoundingClientRect().height),
          full:panel2.scrollHeight,starts:[...starts]};
        __run.update({status:'done'}); await pause(30);
        const doneDet=__run.think();
        const done={open:doneDet.open,folding:doneDet.classList.contains('is-folding'),
          hasBody:!!doneDet.querySelector('.worklog-body'),summary:doneDet.querySelector('summary')?.textContent||'',starts:[...starts]};
        return {visible,full,local,card,done};
      }finally{controller.request=oldRequest;}
    }; 1`);
    const foldDesktop = await evaluate(`window.__probeFoldStart()`);
    for(const [label,fold] of [['桌面',foldDesktop]]){
      if (!(fold.full>200)) console.log('自然高度诊断', label, JSON.stringify(fold));
      assert.ok(fold.full>200, label+'运行中思考样例没有产生完整超长内容');
      assert.equal(fold.full, fold.visible, label+'运行中思考面板未保持完整自然高度');
      for (const sample of [fold.local, fold.card]) {
        assert.equal(sample.open, true, label+'运行中正文晋升或整卡刷新触发了折叠');
        assert.equal(sample.folding, false, label+'运行中出现折叠过渡');
        assert.equal(sample.height, sample.full, label+'运行中思考区未保持完整自然高度');
        assert.equal(sample.starts.length, 0, label+'运行中错误调用了折叠控制器');
      }
      assert.equal(fold.done.open, false, label+'整轮 done 后未收起');
      assert.equal(fold.done.folding, false, label+'整轮 done 收起仍残留高度过渡');
      assert.equal(fold.done.hasBody, false, label+'整轮 done 收起后仍保留思考正文');
      assert.match(fold.done.summary, /思考过程|已处理|用时|已完成|正在|待你回答/, label+'整轮 done 收起缺少单行摘要');
      assert.equal(fold.done.starts.length, 0, label+'整轮 done 收起不应依赖动画控制器');
    }
    const foldMobile = await evaluate(`window.__probeFoldStart()`);
    assert.ok(foldMobile.full>200);
    assert.equal(foldMobile.full, foldMobile.visible, '窄屏运行中思考面板未保持完整自然高度');
    for (const sample of [foldMobile.local, foldMobile.card]) {
      assert.equal(sample.open, true, '窄屏运行中正文晋升或整卡刷新触发了折叠');
      assert.equal(sample.folding, false);
      assert.equal(sample.height, sample.full, '窄屏运行中思考区未保持完整自然高度');
      assert.equal(sample.starts.length, 0);
    }
    assert.equal(foldMobile.done.open, false, '窄屏整轮 done 后未收起');
    assert.equal(foldMobile.done.folding, false);
    assert.equal(foldMobile.done.hasBody, false);
    assert.match(foldMobile.done.summary, /思考过程|已处理|用时|已完成|正在|待你回答/);

    // 十四、运行中保持展开且外层贴底入口正常工作；整轮 done 无折叠过渡并一次性收起。
    const foldPause = await evaluate(`(async () => {
      const t=window.__jitterTest,pause=ms=>new Promise(r=>setTimeout(r,ms));
      t.state.uiPrefs.thinking_display='auto';
      const long='运行期贴底测试\\n\\n'.repeat(80);
      __run.reset({thinking:long,_livePhase:'thinking'});
      __run.update({content:stableBody,_livePhase:'answer'});
      const det=__run.think();
      const streaming={open:det.open,folding:det.classList.contains('is-folding'),live:det.classList.contains('is-live-viewport'),
        expand:!!det.querySelector('[data-expand-live-think]')};
      follow=true;
      let commits=0; const oldCommit=t.__setCommit(()=>{commits++;});
      t.scheduleFollowScrollBottom(); await pause(30); const scheduledDuring=commits; commits=0;
      t.renderStream(); await pause(30); const renderedDuring=commits;
      __run.update({status:'done'}); await pause(30);
      const doneDet=__run.think();
      const done={open:doneDet.open,folding:doneDet.classList.contains('is-folding'),
        summary:doneDet.querySelector('summary')?.textContent||''};
      t.__setCommit(oldCommit);
      return {streaming,scheduledDuring,renderedDuring,done};
    })()`);
    assert.deepEqual(foldPause.streaming, {open:true,folding:false,live:false,expand:false}, '运行中正文晋升触发了折叠');
    assert.ok(foldPause.scheduledDuring>=1, '运行中贴底调度被错误暂停');
    assert.ok(foldPause.renderedDuring>=1, '运行中整卡渲染未恢复贴底提交');
    assert.equal(foldPause.done.open, false, '整轮 done 未收起');
    assert.equal(foldPause.done.folding, false, '整轮 done 收起仍残留折叠过渡');
    assert.match(foldPause.done.summary, /思考过程|已处理|用时|已完成|正在|待你回答/);

    const foldFreeze = await evaluate(`(async () => {
      const t=window.__jitterTest,pause=ms=>new Promise(r=>setTimeout(r,ms));
      t.state.uiPrefs.thinking_display='auto';
      const long='运行期高频增量保持展开测试\\n\\n'.repeat(80);
      let starts=0;
      const controller=t.thinkingFoldControllerFor(),oldRequest=controller.request;
      controller.request=function(...args){const result=oldRequest.apply(this,args);if(result)starts++;return result;};
      try{
        __run.reset({thinking:long,_livePhase:'thinking'});
        const det=__run.think(),panel=det.querySelector(':scope > .worklog-panel');
        for(let i=0;i<8;i++){
          __run.update({thinking:long+'\\n\\n高频增量 '+i});
          await pause(10);
        }
        const during={starts,open:det.open,folding:det.classList.contains('is-folding'),
          samePanel:panel===det.querySelector(':scope > .worklog-panel'),
          natural:Math.round(panel.getBoundingClientRect().height)===panel.scrollHeight};
        __run.update({status:'done'});await pause(30);
        const doneDet=__run.think();
        const done={starts,open:doneDet.open,folding:doneDet.classList.contains('is-folding'),
          hasBody:!!doneDet.querySelector('.worklog-body')};
        __run.update({thinking:long+'\\n\\n终态后增量'});await pause(20);
        return {during,done,staysClosed:!__run.think().open};
      }finally{controller.request=oldRequest;}
    })()`);
    assert.deepEqual(foldFreeze.during, {starts:0,open:true,folding:false,samePanel:true,natural:true}, '运行期高频增量触发了折叠或重建面板');
    assert.deepEqual(foldFreeze.done, {starts:0,open:false,folding:false,hasBody:false}, '整轮 done 未一次性收起或仍残留折叠过渡');
    assert.equal(foldFreeze.staysClosed, true, '收起后的增量又弹开思考框');

    // 十四补、贴底跟随态运行中自然增长持续贴底，整轮 done 收起后仍贴底。
    const foldGap = await evaluate(`(async () => {
      const t=window.__jitterTest,pause=ms=>new Promise(r=>setTimeout(r,ms));
      t.state.uiPrefs.thinking_display='auto';
      const filler=document.createElement('div');filler.style.height='2400px';document.getElementById('chatStream').before(filler);
      const long='自然高度贴底增长测试。'.repeat(500);
      __run.reset({thinking:long,_livePhase:'thinking'});t.scrollBottom(true);await pause(50);
      const det=__run.think(),sc=document.getElementById('chatScroll'),samples=[];
      const started=performance.now();let stepIndex=0;
      await new Promise(resolve=>{const step=()=>{
        if(stepIndex<12){__run.update({thinking:long+'\\n\\n增长段 '+stepIndex});stepIndex++;}
        samples.push({gap:sc.scrollHeight-sc.scrollTop-sc.clientHeight,open:det.open,
          folding:det.classList.contains('is-folding')});
        if(performance.now()-started<220)requestAnimationFrame(step);else resolve();};requestAnimationFrame(step);});
      const maxGap=Math.max(...samples.map(sample=>sample.gap));
      __run.update({status:'done'});await pause(30);t.scrollBottom(true);await pause(30);
      const doneDet=__run.think();
      const result={maxGap,allOpen:samples.every(sample=>sample.open&&!sample.folding),
        done:{open:doneDet.open,folding:doneDet.classList.contains('is-folding'),
          gap:sc.scrollHeight-sc.scrollTop-sc.clientHeight,
          summary:doneDet.querySelector('summary')?.textContent||''}};
      filler.remove();return result;
    })()`);
    assert.equal(foldGap.allOpen, true, '贴底跟随期间运行中思考框被折叠');
    assert.ok(foldGap.maxGap<=2, '贴底跟随期间运行中自然增长未持续贴底：'+foldGap.maxGap);
    assert.equal(foldGap.done.open, false, '整轮 done 未收起');
    assert.equal(foldGap.done.folding, false, '整轮 done 收起仍残留折叠过渡');
    assert.ok(foldGap.done.gap<=2, '整轮 done 收起后未保持贴底：'+foldGap.done.gap);
    assert.match(foldGap.done.summary, /思考过程|已处理|用时|已完成|正在|待你回答/);

    // 十五、实时状态栏文案与计时增长不折行，桌面和 390px 窄屏高度均保持稳定。
    await evaluate(`window.__probeLiveBar = () => {
      window.__jitterTest.state.uiPrefs.thinking_display='auto';
      __run.reset({thinking:'正在思考',_livePhase:'thinking'});
      const bar=document.querySelector('.turn-live-bar');
      const measure=()=>({height:Math.round(bar.getBoundingClientRect().height),labelWhiteSpace:getComputedStyle(bar.querySelector('.turn-live-label')).whiteSpace,
        metaWhiteSpace:getComputedStyle(bar.querySelector('.turn-live-meta')).whiteSpace});
      const before=measure();
      bar.querySelector('.turn-live-label').textContent='正在思考 · '+'持续增长的阶段说明与工具动作'.repeat(20);
      bar.querySelector('.turn-live-elapsed').textContent='已用 01:23:45';
      const idle=bar.querySelector('.turn-live-idle'); idle.hidden=false; idle.textContent='距上次进展 00:10:00';
      const after=measure(); return {before,after};
    }; window.__probeLiveBar()`);
    const liveBarDesktop = await evaluate(`window.__probeLiveBar()`);
    assert.equal(liveBarDesktop.before.height, liveBarDesktop.after.height, '桌面实时状态栏文案/计时增长导致折行跳高');
    assert.equal(liveBarDesktop.after.labelWhiteSpace, 'nowrap');
    assert.equal(liveBarDesktop.after.metaWhiteSpace, 'nowrap');
    await dev('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 1, mobile: true});
    const liveBarMobile = await evaluate(`window.__probeLiveBar()`);
    assert.equal(liveBarMobile.before.height, liveBarMobile.after.height, '390px 窄屏实时状态栏文案/计时增长导致折行跳高');
    assert.equal(liveBarMobile.after.labelWhiteSpace, 'nowrap');
    assert.equal(liveBarMobile.after.metaWhiteSpace, 'nowrap');

    assertNoConsoleErrors(errors);
  });

  // 新增平板专项使用独立浏览器会话，避免前序滚动/折叠用例的全局状态影响本组断言。
  await withBrowserSession({
    rootDir: root, modules, runtimeTail, page,
    viewport: {width: 1280, height: 900, deviceScaleFactor: 1, mobile: false},
    waitFor: '!!window.__run && !!document.querySelector("details.codex-worklog")',
  }, async session => {
    const {dev, evaluate, errors} = session;

    // 十五补一、iPad 横竖屏：头部遥测数字持续增长时保持单行/双行既定高度，不得撑高或横向溢出。
    await evaluate(`window.__probeTabletHead = async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms)),t=window.__jitterTest;
      t.state.uiPrefs.thinking_display='auto';
      const tokens=[9,99,999,9999,99999,999999,9999999,99999999,999999999,9999999999];
      let thinking='平板头部遥测稳态测试，持续检查思考区与顶部用量数字。';
      __run.reset({thinking,duration_ms:1000,stage_metrics:{current_phase:'thinking',total_tokens:tokens[0],cost_usd:0.0001,cost_known:true,
        trace_stream:[{id:'tablet-head-think',kind:'thinking',text:thinking,ts_ms:1}]}});
      await pause(380);
      const head=document.querySelector('.asst-head'),tel=head.querySelector('.asst-telemetry'),samples=[];
      for(let i=0;i<tokens.length;i++){
        thinking+='\\n\\n持续增长的第 '+(i+1)+' 段思考，用于确认限高视窗内的流式增量不会带动头部。';
        __run.update({thinking,duration_ms:1000+i*1234,stage_metrics:{current_phase:'thinking',total_tokens:tokens[i],cost_usd:(i+1)/10000,cost_known:true,
          trace_stream:[{id:'tablet-head-think',kind:'thinking',text:thinking,ts_ms:1}]}});
        await pause(35);
        samples.push({height:Math.round(head.getBoundingClientRect().height),telemetryLength:tel.textContent.length,
          scrollWidth:document.documentElement.scrollWidth,innerWidth:window.innerWidth});
      }
      return {samples,tokens,minHeight:Math.min(...samples.map(item=>item.height)),maxHeight:Math.max(...samples.map(item=>item.height))};
    }; 1`);
    const tabletHeadResults=[];
    for(const viewport of [{width:768,height:1024,mobile:true},{width:1024,height:768,mobile:false}]){
      await dev('Emulation.setDeviceMetricsOverride',{width:viewport.width,height:viewport.height,deviceScaleFactor:1,mobile:viewport.mobile});
      const result=await evaluate(`window.__probeTabletHead()`);
      assert.equal(result.maxHeight-result.minHeight,0,`${viewport.width}×${viewport.height} 头部遥测增长导致高度波动`);
      assert.ok(result.samples.every(item=>item.scrollWidth<=item.innerWidth),`${viewport.width}×${viewport.height} 头部遥测增长导致横向溢出`);
      assert.ok(result.samples.at(-1).telemetryLength>result.samples[0].telemetryLength,`${viewport.width}×${viewport.height} 遥测夹具未形成由短到长变化`);
      assert.ok(new Set(result.samples.map(item=>item.telemetryLength)).size>=3,`${viewport.width}×${viewport.height} 遥测文本递增帧不足`);
      tabletHeadResults.push({viewport:`${viewport.width}×${viewport.height}`,...result});
    }
    await dev('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});

    // 十五补、思考阶段切换复用 caret/label 节点，无展开按钮，摘要槽位置稳定。
    await dev('Emulation.setDeviceMetricsOverride', {width: 820, height: 1180, deviceScaleFactor: 1, mobile: false});
    const summaryStable = await evaluate(`(async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms)),t=window.__jitterTest;
      t.state.uiPrefs.thinking_display='auto';
      const think={id:'stable-summary-think',kind:'thinking',text:'阶段切换前的持续思考内容'.repeat(40),ts_ms:1};
      __run.reset({thinking:think.text,_livePhase:'thinking',stage_metrics:{current_phase:'thinking',trace_stream:[think]}});await pause(30);
      const det=__run.think(),caret=det.querySelector('.trace-caret'),label=det.querySelector('.worklog-sum-label');
      const measure=()=>{const rect=node=>{const r=node.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width};};return {caret:rect(caret),label:rect(label)};};
      const before=measure(),phases=[];
      for(const [index,phase] of ['tools','thinking','tools','thinking'].entries()){
        const tool={id:'stable-tool-'+index,kind:'tool',tool_id:'tool-'+index,text:'Bash',ts_ms:index+2};
        const trace=phase==='tools'?[think,tool]:[think];
        __run.update({_livePhase:phase,stage_metrics:{current_phase:phase,trace_stream:trace},tool_events:phase==='tools'?[{id:'tool-'+index,name:'Bash',status:'done',output:'ok'}]:[]});await pause(30);
        phases.push({...measure(),open:det.open,expand:!!det.querySelector('[data-expand-live-think]'),
          btn:!!det.querySelector('.worklog-expand-btn')});
      }
      return {before,phases,sameCaret:caret===det.querySelector('.trace-caret')&&caret.isConnected,
        sameLabel:label===det.querySelector('.worklog-sum-label')&&label.isConnected};
    })()`);
    assert.deepEqual([summaryStable.sameCaret,summaryStable.sameLabel],[true,true],'阶段切换重建了摘要节点');
    for(const phase of summaryStable.phases){
      assert.equal(phase.open,true,'阶段切换折叠了思考框');
      assert.equal(phase.expand,false,'运行中不应出现展开按钮');
      assert.equal(phase.btn,false,'运行中不应出现旧展开按钮');
      for(const key of ['caret','label']){
        assert.ok(Math.abs(phase[key].x-summaryStable.before[key].x)<=2 && Math.abs(phase[key].y-summaryStable.before[key].y)<=2,key+' 阶段切换位置跳动：'+JSON.stringify({before:summaryStable.before[key],phase:phase[key]}));
      }
    }
    await dev('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});

    // 十五补二、秒数 9→10→100 以及一小时内「X 分 Y 秒」各种位数都不挤动标签与计时左缘（桌面与 iPad 竖屏）；手机仍保持两行 grid。
    for (const vp of [{width: 1440, height: 900, mobile: false}, {width: 820, height: 1180, mobile: false}]) {
      await dev('Emulation.setDeviceMetricsOverride', {width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile});
      const elapsedStable = await evaluate(`(() => {
        __run.reset({thinking:'秒数槽宽测试',_livePhase:'thinking'});
        const bar=document.querySelector('.turn-live-bar'),label=bar.querySelector('.turn-live-label'),meta=bar.querySelector('.turn-live-meta'),elapsed=bar.querySelector('.turn-live-elapsed');
        const samples=[];
        for(const text of ['已用 9 秒','已用 10 秒','已用 100 秒','已用 1 分','已用 9 分 59 秒','已用 10 分','已用 10 分 1 秒','已用 10 分 10 秒','已用 59 分 59 秒']){elapsed.textContent=text;const r=label.getBoundingClientRect(),m=meta.getBoundingClientRect();samples.push({text,x:r.x,width:r.width,metaX:m.x});}
        const idle=bar.querySelector('.turn-live-idle'),idleSamples=[];
        for(const text of ['','距上次进展 10 秒','距上次进展 9 分 59 秒','距上次进展 10 分','距上次进展 59 分 59 秒','']){idle.hidden=!text;idle.textContent=text;idleSamples.push({text,elapsedX:elapsed.getBoundingClientRect().x,idleX:text?idle.getBoundingClientRect().x:null,meta:meta.textContent,sep:text?getComputedStyle(idle,'::after').content:''});}
        const style=getComputedStyle(bar);return {samples,idleSamples,display:style.display,elapsedMinWidth:getComputedStyle(elapsed).minWidth};
      })()`);
      assert.ok(elapsedStable.samples.every(sample=>Math.abs(sample.x-elapsedStable.samples[0].x)<=2&&Math.abs(sample.width-elapsedStable.samples[0].width)<=2&&Math.abs(sample.metaX-elapsedStable.samples[0].metaX)<=1),vp.width+' 秒数/分钟位数变化挤动状态栏：'+JSON.stringify(elapsedStable));
      assert.equal(elapsedStable.display,'flex');
      const idleShown=elapsedStable.idleSamples.filter(sample=>sample.text);
      assert.ok(elapsedStable.idleSamples.every(sample=>Math.abs(sample.elapsedX-elapsedStable.idleSamples[0].elapsedX)<=1),vp.width+' 静默提示出现/消失挤动已用计时：'+JSON.stringify(elapsedStable.idleSamples));
      assert.ok(idleShown.every(sample=>Math.abs(sample.idleX-idleShown[0].idleX)<=1&&sample.idleX<sample.elapsedX&&sample.sep==='" · "'),vp.width+' 静默提示位数变化横移或未排在计时左侧：'+JSON.stringify(idleShown));
    }
    await dev('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 1, mobile: true});
    const elapsedMobile = await evaluate(`(() => {__run.reset({thinking:'手机秒数槽宽测试',_livePhase:'thinking'});const bar=document.querySelector('.turn-live-bar');const r=bar.getBoundingClientRect();const idle=bar.querySelector('.turn-live-idle'),elapsed=bar.querySelector('.turn-live-elapsed');idle.hidden=false;idle.textContent='距上次进展 12 秒';const idleAfter=idle.getBoundingClientRect().x>elapsed.getBoundingClientRect().x,before=getComputedStyle(idle,'::before').content;idle.hidden=true;idle.textContent='';return {display:getComputedStyle(bar).display,height:r.height,labelRow:getComputedStyle(bar.querySelector('.turn-live-label')).gridRow,metaRow:getComputedStyle(bar.querySelector('.turn-live-meta')).gridRow,idleAfter,before};})()`);
    assert.deepEqual([elapsedMobile.idleAfter,elapsedMobile.before],[true,'" · "'],'手机静默提示应排在计时之后并带前置分隔符：'+JSON.stringify(elapsedMobile));
    assert.equal(elapsedMobile.display,'grid','手机两行状态栏布局被破坏');
    assert.ok(elapsedMobile.height>=52&&elapsedMobile.height<=56,'手机状态栏自然高度被改变');
    assert.deepEqual([elapsedMobile.labelRow,elapsedMobile.metaRow],['1','2'],'手机标签/秒数未保持两行 grid');
    await dev('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});

    // 十五补三、折叠控制器一次提交到位无折叠期阻塞；scrollBottom 同步显式贴底与保底 rAF 正常。
    const forcedFold = await evaluate(`(() => {
      const t=window.__jitterTest,queue=[];let commits=0;
      __run.reset({thinking:'强制贴底收起测试'});
      const det=document.createElement('details');det.className='codex-worklog';det.open=true;
      det.innerHTML='<summary>思考</summary><div class="worklog-panel"><div class="worklog-body">内容</div></div>';
      document.getElementById('chatStream').append(det);
      const oldFollow=t.__setFollowState(true),oldRaf=window.requestAnimationFrame;
      const oldCommit=t.__setCommit(()=>{commits++;});
      window.requestAnimationFrame=cb=>{queue.push(cb);return queue.length;};
      try{
        const controller=t.thinkingFoldControllerFor();
        const started=controller.request(det,'forced-fold-round','round-1');
        const immediate={open:det.open,folding:det.classList.contains('is-folding'),
          committed:controller.hasCommitted('forced-fold-round','round-1'),commits};
        const repeat=controller.request(det,'forced-fold-round','round-1');
        commits=0;queue.length=0;
        t.scrollBottom(true);const synchronous=commits,queued=queue.length;
        queue.shift()();const afterRaf=commits;
        return {started,immediate,repeat,synchronous,queued,afterRaf};
      }finally{
        t.__setCommit(oldCommit);t.__setFollowState(oldFollow);window.requestAnimationFrame=oldRaf;det.remove();
      }
    })()`);
    assert.equal(forcedFold.started,true);
    assert.deepEqual(forcedFold.immediate,{open:false,folding:false,committed:true,commits:1},
      '折叠控制器未一次提交到位或未在跟随态统一贴底');
    assert.equal(forcedFold.repeat,false,'同一轮次重复触发折叠');
    assert.deepEqual([forcedFold.synchronous,forcedFold.queued,forcedFold.afterRaf],[1,1,2],
      'scrollBottom(true) 同步贴底与保底 rAF 未正常工作');

    // 十五补三、运行中阶段回切不折叠不闪关；整轮 done 一次性收起且无高度动画。
    const foldWindow = await evaluate(`(async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms)),t=window.__jitterTest;
      t.state.uiPrefs.thinking_display='auto';
      const long='运行期阶段回切测试内容。'.repeat(100),think={id:'fold-window-think',kind:'thinking',text:long,ts_ms:1};
      const switched=[];
      for(const phase of ['thinking','tools']){
        __run.reset({thinking:long,_livePhase:'thinking',stage_metrics:{current_phase:'thinking',trace_stream:[think]}});
        const det=__run.think(),msg=__run.current();let closes=0;
        const observer=new MutationObserver(()=>{if(!det.open)closes++;});observer.observe(det,{attributes:true,attributeFilter:['open']});
        __run.update({content:stableBody,_livePhase:'answer',stage_metrics:{current_phase:'answer',trace_stream:[think]}});
        const started=det.classList.contains('is-folding');
        await pause(30);
        Object.assign(msg,{_livePhase:phase,stage_metrics:{current_phase:phase,trace_stream:[think]}});t.updateCard(msg,0);
        const samples=[];
        for(const delay of [0,60,100]){await pause(delay);samples.push({open:det.open,folding:det.classList.contains('is-folding'),
          live:det.classList.contains('is-live-viewport'),expand:!!det.querySelector('[data-expand-live-think]'),
          connected:det===__run.think()&&det.isConnected});}
        observer.disconnect();switched.push({phase,started,samples,closes});
      }
      __run.reset({thinking:long,_livePhase:'thinking',stage_metrics:{current_phase:'thinking',trace_stream:[think]}});
      const det=__run.think(),msg=__run.current(),doneBeforeOpen=det.open;let closes=0;
      const observer=new MutationObserver(()=>{if(!det.open)closes++;});observer.observe(det,{attributes:true,attributeFilter:['open']});
      __run.update({status:'done',content:stableBody,_livePhase:'answer',stage_metrics:{current_phase:'answer',trace_stream:[think]}});
      const immediateDone={open:det.open,folding:det.classList.contains('is-folding'),closes};
      await pause(260);
      const done={open:det.open,folding:det.classList.contains('is-folding'),connected:det===__run.think()&&det.isConnected,closes,
        hasBody:!!__run.think().querySelector('.worklog-body'),summary:__run.think().querySelector('summary')?.textContent||''};
      observer.disconnect();
      return {switched,doneBeforeOpen,immediateDone,done,staysClosed:!__run.think().open};
    })()`);
    assert.ok(foldWindow.switched.every(item=>!item.started),'运行中正文晋升错误进入折叠过渡');
    assert.ok(foldWindow.switched.every(item=>item.closes===0&&item.samples.every(sample=>sample.open&&sample.connected&&!sample.folding&&!sample.live&&!sample.expand)),
      '运行中阶段回切发生折叠或内滚视窗回归：'+JSON.stringify(foldWindow.switched));
    assert.equal(foldWindow.doneBeforeOpen,true,'自然 done 夹具应先处于展开状态');
    assert.deepEqual(foldWindow.immediateDone,{open:false,folding:false,closes:0},'整轮 done 未立即一次性收起');
    assert.equal(foldWindow.done.open,false);
    assert.equal(foldWindow.done.folding,false,'整轮 done 收起仍残留折叠过渡');
    assert.equal(foldWindow.done.connected,true,'整轮 done 重建了思考框节点');
    assert.equal(foldWindow.done.closes,1,'整轮 done 收起发生多次开合');
    assert.equal(foldWindow.done.hasBody,false,'整轮 done 收起后仍保留思考正文');
    assert.match(foldWindow.done.summary,/思考过程|已处理|用时|已完成|正在|待你回答/,'整轮 done 收起缺少单行摘要');
    assert.equal(foldWindow.staysClosed,true,'done 收起后又被增量弹开');

    // 十五补四、非贴底阅读时运行中内容只在下方自然增长：锚点位置稳定、.chat-reading-floor 高度不随事件变化；贴底跟随时持续贴底。
    const panelReading = await evaluate(`(async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms)),t=window.__jitterTest;
      t.state.uiPrefs.thinking_display='auto';
      const base='自然高度阅读位置保持测试，持续输出足够长的思考内容。'.repeat(80);
      __run.reset({thinking:base,_livePhase:'thinking'});await pause(380);
      const stream=document.getElementById('chatStream'),sc=document.getElementById('chatScroll');
      const spacer=document.createElement('div');spacer.style.height='1600px';stream.prepend(spacer);
      const tail=document.createElement('div');tail.style.height='1600px';stream.append(tail);
      const det=__run.think(),panel=det.querySelector(':scope > .worklog-panel');
      const anchorNode=det.querySelector('.worklog-think-prose p')||det;
      sc.style.height='700px';sc.style.overflowY='auto';
      const oldFollow=t.__setFollowState(false);
      sc.scrollTop=anchorNode.getBoundingClientRect().top-sc.getBoundingClientRect().top+sc.scrollTop-20;
      await pause(350);
      const floor=()=>{const el=document.querySelector('.chat-reading-floor');return el?(parseFloat(el.style.height)||el.getBoundingClientRect().height):0;};
      const before={scrollTop:sc.scrollTop,anchorTop:anchorNode.getBoundingClientRect().top,floor:floor(),
        panelHeight:panel.getBoundingClientRect().height,open:det.open};
      const samples=[];let thinking=base;
      for(let i=0;i<6;i++){
        thinking+='\\n\\n新增自然增长段落 '+i;
        __run.update({thinking});
        await pause(30);
        samples.push({scrollTop:sc.scrollTop,anchorTop:anchorNode.getBoundingClientRect().top,floor:floor(),
          panelHeight:panel.getBoundingClientRect().height,open:det.open,
          folding:det.classList.contains('is-folding'),live:det.classList.contains('is-live-viewport'),
          expand:!!det.querySelector('[data-expand-live-think]')});
      }
      t.__setFollowState(true);t.scrollBottom(true);await pause(50);
      const followBefore=sc.scrollHeight-sc.scrollTop-sc.clientHeight;
      __run.update({thinking:thinking+'\\n\\n贴底继续增长'});await pause(60);
      const followAfter={gap:sc.scrollHeight-sc.scrollTop-sc.clientHeight,open:__run.think().open};
      t.__setFollowState(oldFollow);sc.style.height='';sc.style.overflowY='';spacer.remove();tail.remove();
      return {before,samples,followBefore,followAfter};
    })()`);
    assert.equal(panelReading.before.open,true);
    assert.ok(panelReading.before.panelHeight>180,'阅读位置夹具未形成自然高度长思考');
    for(const sample of panelReading.samples){
      assert.equal(sample.open,true,'运行中思考框被折叠');
      assert.equal(sample.folding,false,'运行中触发折叠');
      assert.equal(sample.live,false,'运行中出现 is-live-viewport 内滚视窗');
      assert.equal(sample.expand,false,'运行中出现展开按钮');
      assert.ok(sample.scrollTop>=panelReading.before.scrollTop-0.5,'运行中内容增长导致阅读位置自动上移');
      assert.ok(Math.abs(sample.anchorTop-panelReading.before.anchorTop)<=1,'运行中内容增长导致阅读锚点位移：'+JSON.stringify({before:panelReading.before,sample}));
      assert.ok(Math.abs(sample.floor-panelReading.before.floor)<=1,'非贴底运行中 .chat-reading-floor 高度随事件变化：'+JSON.stringify({before:panelReading.before.floor,sample}));
      assert.ok(sample.panelHeight>=panelReading.before.panelHeight,'运行中内容只在下方自然增长，面板高度不应回缩');
    }
    assert.ok(panelReading.samples.at(-1).panelHeight>panelReading.before.panelHeight,'运行中自然增长未撑高面板');
    assert.ok(panelReading.followBefore<=2,'贴底夹具未处于底部');
    assert.ok(panelReading.followAfter.gap<=2&&panelReading.followAfter.open,'贴底跟随态运行中未持续贴底');

    // 十六、生产包必须包含关键修复，index.html 的 JS/CSS hash 与当前产物及预压缩字节完全一致。
    const appJsPath=path.join(staticDir,'app.js'), appCssPath=path.join(staticDir,'app.css');
    const appJs=fs.readFileSync(appJsPath), appCss=fs.readFileSync(appCssPath);
    for(const token of ['declaredPhase','hasLiveSubagentViewportExclusion','captureChatScrollAnchor','restoreChatScrollAnchor','thinkingViewState','createThinkingFoldController','hasSubagentActivity','thinkingTraceArrayCache']) {
      assert.ok(appJs.includes(token), '生产包缺少关键修复片段：'+token);
    }
    for(const token of ['data-expand-live-think','is-live-viewport','is-folding','liveThinkingPanelState']) {
      assert.ok(!appJs.includes(token), '生产包仍残留已删除的旧内滚/过渡片段：'+token);
    }
    for(const token of ['scrollbar-gutter']) {
      assert.ok(appCss.includes(token), '生产样式包缺少平板关键修复片段：'+token);
    }
    assert.ok(!appCss.includes('is-live-viewport')&&!appCss.includes('mcStreamInViewport'), '生产样式包仍残留旧内滚视窗片段');
    assert.match(appJs.toString('utf8'), /const prefix = prevTrace\.slice\(0, prefixLength\)/);
    assert.ok((appJs.toString('utf8').match(/m\.thinking\.startsWith\(msg\.thinking\)/g)||[]).length>=2, '生产包缺少 thinking 单调性保护');
    assert.doesNotMatch(appJs.toString('utf8'), /LIVE_THINKING_BODY_FOLD_DELAY_MS = 350/);
    assert.doesNotMatch(appJs.toString('utf8'), /THINKING_FOLD_FALLBACK_MS = 320/);
    assert.match(appJs.toString('utf8'), /thinkingFoldCommittedKeys\.add\(foldKey\)/);
    const html=fs.readFileSync(path.join(staticDir,'index.html'),'utf8');
    const shortHash=buffer=>createHash('sha256').update(buffer).digest('hex').slice(0,10);
    const jsRef=html.match(/\/static\/app\.js\?v=([0-9a-f]+)/), cssRef=html.match(/\/static\/app\.css\?v=([0-9a-f]+)/);
    assert.ok(jsRef&&cssRef, 'index.html 缺少 app.js/app.css 版本参数');
    assert.equal(jsRef[1],shortHash(appJs), 'index.html app.js hash 与生产包不匹配');
    assert.equal(cssRef[1],shortHash(appCss), 'index.html app.css hash 与生产包不匹配');
    assert.ok(zlib.gunzipSync(fs.readFileSync(appJsPath+'.gz')).equals(appJs), 'app.js.gz 与生产包不一致');
    assert.ok(zlib.gunzipSync(fs.readFileSync(appCssPath+'.gz')).equals(appCss), 'app.css.gz 与生产包不一致');
    if(typeof zlib.zstdDecompressSync==='function'){
      assert.ok(zlib.zstdDecompressSync(fs.readFileSync(appJsPath+'.zst')).equals(appJs), 'app.js.zst 与生产包不一致');
      assert.ok(zlib.zstdDecompressSync(fs.readFileSync(appCssPath+'.zst')).equals(appCss), 'app.css.zst 与生产包不一致');
    }

    // 十七、观察器在自然高度增长时优先同帧直接贴底，不再依赖已删除的折叠过渡守卫。
    const bootstrapSource = fs.readFileSync(path.join(root, 'static/src/70_pty_bootstrap.js'), 'utf8');
    const observerSource = bootstrapSource.slice(bootstrapSource.indexOf('const stickObserver'), bootstrapSource.indexOf('stickObserver.observe'));
    assert.doesNotMatch(observerSource, /isThinkingGeometryTransitionActive/);
    assert.match(observerSource, /commitScrollBottomNow\(\)/);
    assert.ok(observerSource.indexOf('commitScrollBottomNow') < observerSource.indexOf('scheduleFollowScrollBottom'), '观察器必须优先同帧直接贴底');
    // 十八、真源必须包含本单五项修复，避免浏览器夹具加载到旧模块。
    const coreSource=fs.readFileSync(path.join(staticDir,'src/20_messages_modes.js'),'utf8');
    assert.ok((coreSource.match(/\(\?:tailai\|crewdeck\)-subagent/g)||[]).length>=2, '真源未同时兼容两个子代理命令品牌');
    assert.match(coreSource, /newThinkingBodyRoundKey\(\)/);
    assert.match(coreSource, /context\.bodyState\.roundKey/);
    assert.match(coreSource, /data-provisional-commentary/);
    assert.match(coreSource, /!segment\.promoted && segment\.key !== segmentKey/);
    assert.match(coreSource, /hash \^= source\.charCodeAt\(index\)/);
    assert.match(coreSource, /const maxScrollTop = Math\.max\(0, anchor\.sc\.scrollHeight - anchor\.sc\.clientHeight\)/);
    assert.doesNotMatch(coreSource, /Math\.abs\(delta\) > anchor\.sc\.clientHeight/);
    assert.match(coreSource, /textNodes\.forEach/);
    assertNoConsoleErrors(errors);
    console.log('思考流式抖动专项通过：摘要稳定 / header 防错位 / 稳定前缀复用 / 合帧贴底 / 终态一次收起 / 截断保真 / commentary 去重 / fastMeta 稳定 / 121-123 滑窗与 thinking 单调性 / AGY 阶段回切 / 运行中自然高度展开 / 双品牌子代理首心跳前自然高度 / 全量轨迹签名 / 阅读锚点与垫块稳定 / 超过一屏锚点补偿 / 贴底跟随无过冲 / 实时状态栏稳高 / iPad 横竖屏遥测稳高 / 强制贴底保底帧 / 运行期阶段回切不折叠 / 非贴底阅读位置稳定 / 生产包与 hash 一致');
  });
}
main().catch(error => { console.error(error); process.exitCode = 1; });
