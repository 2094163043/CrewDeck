'use strict';
// provisional 阶段汇报专项：真实 Chromium 逐帧回放，覆盖原位归档、单向晋升、紧凑摘要与四端截图。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {setTimeout: pause} = require('node:timers/promises');
const {
  STANDARD_VIEWPORTS, assertNoConsoleErrors, assertNoHorizontalOverflow,
  readHorizontalOverflow, until, withBrowserSession,
} = require('./helpers/browser_fixture.cjs');

const root = path.resolve(__dirname, '..');
const staticDir = path.join(root, 'static');
const modules = ['00_state_markdown', '10_shell_threads', '20_messages_modes', '21_thinking_view', '40_settings_history', '50_live_sessions', '88_motion_craft'];
const runtimeTail = `
function syncComposerActions(){}
function renderQueueTray(){}
scheduleMsgNav = () => {};
refreshOverview = () => {};
window.__provisionalTest = {state, cards, updateCard, extractInlineThink, ensureStageMetrics, streamBodyState,
  promotedStreamBody, provisionalStreamBody, resolveNonPromotedStreamBody, effectiveStreamBody, streamCardMeta, PROVISIONAL_BODY_PROMOTE_CHARS,
  __setMorph: fn => { const prev = morph; morph = fn; return prev; }};`;
const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/static/app.css"></head><body class="app">
<main id="mainStage"><div id="chatScroll"><div id="chatStream"></div></main>
<script src="/static/vendor/markdown-it.min.js"></script><script src="/static/vendor/purify.min.js"></script>
<script src="/runtime.js"></script><script>
(() => {
  const t = window.__provisionalTest;
  t.state.activeThreadId = 77; t.state.activePcSessionId = null;
  t.state.uiPrefs.thinking_display = 'auto'; t.state.uiPrefs.auto_translate_thinking = false;
  t.state.exits = []; window.apiFetch = async () => ({ok:true}); window.showToast = () => {};
  window.__prov = {articleMorphs:0};
  const previousMorph = t.__setMorph(function(node, next, opts) {
    if (node?.nodeName === 'ARTICLE' || next?.nodeName === 'ARTICLE') window.__prov.articleMorphs++;
    return previousMorph(node, next, opts);
  });
  let current;
  const reset = patch => {
    document.getElementById('chatStream').replaceChildren(); t.cards.clear();
    t.state.messages = []; t.state.traceOpenOverrides.clear();
    current = {id:1, role:'assistant', engine:'agy', model:'test', status:'streaming', content:'', thinking:'', tool_events:[], ...patch};
    t.state.messages.push(current); t.updateCard(current, 0); return current;
  };
  const update = patch => {
    const before = String(current.content || '').length;
    Object.assign(current, patch);
    if (String(current.content || '').length > before) current._lastBodyGrowAt = Date.now();
    t.updateCard(current, 0);
  };
  const snapshot = () => {
    const card = document.querySelector('article.turn-assistant'), det = document.querySelector('details.codex-worklog');
    const body = det?.querySelector('.worklog-body');
    const rows = [...(det?.querySelectorAll('[data-provisional-commentary="1"]') || [])];
    const commentaryRows = [...(det?.querySelectorAll('.worklog-step.is-commentary') || [])];
    const commentary = rows[0] || commentaryRows.at(-1);
    return {open:det?.open, cardHeight:card?.getBoundingClientRect().height || 0,
      prose:document.querySelector('[data-prose-idx]')?.textContent || '',
      status:document.querySelector('.turn-live-label')?.textContent || '',
      summary:det?.querySelector(':scope > summary')?.textContent || '',
      stepsOpen:Boolean(document.querySelector('.codex-steps-worklog')?.open),
      worklog:det?.textContent || '', provisionalCount:rows.length,
      provisionalVisible:rows.filter(row=>row.getClientRects().length>0).length,
      commentaryTop:commentary&&body ? commentary.getBoundingClientRect().top-body.getBoundingClientRect().top : null};
  };
  window.__run = {reset, update, snapshot, current:() => current,
    think:() => document.querySelector('details.codex-worklog')};
  window.__run.reset({thinking:'正在分析问题'});
})();
</script></body></html>`;


function assertNoHeightDrop(samples, label) {
  for (let i = 1; i < samples.length; i++) {
    assert.ok(samples[i].cardHeight >= samples[i - 1].cardHeight - 4,
      `${label} 第 ${i} 帧卡片高度回落 ${samples[i - 1].cardHeight}→${samples[i].cardHeight}`);
  }
}

async function main() {
  const result = await withBrowserSession({
    rootDir: root, modules, runtimeTail, page, viewport: STANDARD_VIEWPORTS[0],
  }, async session => {
    const {dev, evaluate, errors, captureScreenshot, setViewport} = session;
    try { await until(() => evaluate('document.readyState === "complete" && !!window.__run && !!document.querySelector("details.codex-worklog")'), '专项页面就绪'); }
    catch (error) { throw new Error(error.message + '；页面错误：' + errors.join(' | ')); }

    // a) 首个工具前：3 秒 provisional 增长 → 归档清空正文；思考常开、正文不闪、状态不误报、高度不回落。
    const firstTool = await evaluate(`(async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms)), phase='正在检查相关配置与运行状态';
      const think={id:'think-1',kind:'thinking',text:'第一阶段思考',ts_ms:1};
      __run.reset({engine:'agy',thinking:think.text,_livePhase:'thinking',stage_metrics:{current_phase:'thinking',trace_stream:[think]}});
      const samples=[__run.snapshot()]; let text=phase;
      for(let i=1;i<=30;i++){
        text=phase+'，继续核对边界条件'.repeat(i);
        __run.update({content:text,_livePhase:'answer',stage_metrics:{current_phase:'answer',trace_stream:[think]}});
        await pause(100); samples.push(__run.snapshot());
      }
      const comm={id:'comm-1',kind:'commentary',text,ts_ms:2};
      const tool={id:'tool-1',kind:'tool',tool_id:'tool-1',text:'Bash',ts_ms:3};
      __run.update({content:'',_livePhase:'tools',tool_events:[{id:'tool-1',name:'Bash',status:'running',output:'',detail:'echo ok'}],
        stage_metrics:{current_phase:'tools',trace_stream:[think,comm,tool]}});
      await pause(40); samples.push(__run.snapshot());
      return {phase,samples};
    })()`);
    assert.ok(firstTool.samples.every(s => s.open), 'a) 首个工具前后思考框发生开合');
    assert.ok(firstTool.samples.every(s => !s.prose.includes(firstTool.phase)), 'a) provisional 闪入正文区');
    assert.ok(firstTool.samples.every(s => !s.status.includes('正在输出回复')), 'a) provisional 被状态栏误判为正式回复');
    assert.ok(firstTool.samples.slice(1, -1).every(s => s.provisionalCount === 1), 'a) provisional 未稳定渲染为一条 commentary');
    assertNoHeightDrop(firstTool.samples, 'a) 首个工具前');
    assert.equal(firstTool.samples.at(-1).provisionalCount, 0, 'a) 归档后 provisional 未去重');

    // b) 多步循环：provisional 增长不击穿整卡；第 2 步覆盖 plan + 子代理，归档始终原位。
    const loop = await evaluate(`(async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms));
      const think={id:'think-loop',kind:'thinking',text:'循环思考',ts_ms:1};
      const trace=[think], tools=[]; let runs=[];
      __run.reset({engine:'agy',thinking:think.text,tool_events:[],stage_metrics:{current_phase:'thinking',trace_stream:[...trace]}});
      const samples=[__run.snapshot()], morphDeltas=[];
      for(let step=1;step<=3;step++){
        const phrase='第'+step+'步正在核对实现细节与回归结果';
        for(let frame=1;frame<=3;frame++){
          const before=window.__prov.articleMorphs;
          __run.update({content:phrase+'，持续补充上下文'.repeat(frame),_livePhase:'answer',stage_metrics:{current_phase:'answer',trace_stream:[...trace]}});
          await pause(25); morphDeltas.push(window.__prov.articleMorphs-before); samples.push(__run.snapshot());
        }
        const comm={id:'comm-loop-'+step,kind:'commentary',text:__run.current().content,ts_ms:step*10};
        trace.push(comm);
        if(step===2){
          tools.push({id:'plan-1',title:'update_steps',status:'done',detail:JSON.stringify({steps:[{title:'检查',status:'completed'},{title:'验证',status:'in_progress'}]})});
          runs=[{id:'run-1',status:'running',harness_name:'agy',tool_count:1,activity_text:'正在复核'}];
        }else tools.push({id:'tool-'+step,name:'Bash',status:step===3?'running':'done',output:'ok',detail:'echo ok'});
        const toolItem={id:'trace-tool-'+step,kind:'tool',tool_id:step===2?'plan-1':'tool-'+step,text:'Bash',ts_ms:step*10+1};
        trace.push(toolItem);
        __run.update({content:'',_livePhase:step===3?'tools':'thinking',tool_events:[...tools],subagent_runs:runs,
          stage_metrics:{current_phase:step===3?'tools':'thinking',trace_stream:[...trace]}});
        await pause(35); samples.push(__run.snapshot());
      }
      return {samples,morphDeltas,phrases:[1,2,3].map(i=>'第'+i+'步正在核对实现细节与回归结果')};
    })()`);
    assert.ok(loop.samples.every(s => s.open), 'b) 多步/plan/子代理循环中思考框收起');
    assert.ok(loop.samples.every(s => loop.phrases.every(p => !s.prose.includes(p))), 'b) 多步 provisional 闪入正文');
    assert.ok(loop.samples.every(s => !s.status.includes('正在输出回复')), 'b) 多步状态栏误报正式回复');
    assert.ok(loop.morphDeltas.every(n => n === 0), 'b) provisional 增减触发整卡重绘：' + JSON.stringify(loop.morphDeltas));
    assertNoHeightDrop(loop.samples, 'b) 多步循环');

    // c) 归档帧与 provisional 同帧：只出现一次，且相对 worklog 顶部位置不变。
    const sameFrame = await evaluate(`(async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms)), phase='同帧归档必须保持原位';
      const think={id:'think-c',kind:'thinking',text:'同帧思考',ts_ms:1};
      __run.reset({thinking:think.text,content:phase,stage_metrics:{current_phase:'answer',trace_stream:[think]}});
      await pause(30); const before=__run.snapshot();
      const comm={id:'comm-c',kind:'commentary',text:phase,ts_ms:2};
      const tool={id:'tool-c',kind:'tool',tool_id:'tool-c',text:'Bash',ts_ms:3};
      __run.update({content:phase,tool_events:[{id:'tool-c',name:'Bash',status:'running',output:'',detail:'echo ok'}],
        stage_metrics:{current_phase:'tools',trace_stream:[think,comm,tool]}});
      await pause(40); const det=__run.think();
      return {before,after:__run.snapshot(),count:(det.textContent.match(/同帧归档必须保持原位/g)||[]).length};
    })()`);
    assert.equal(sameFrame.count, 1, 'c) 归档 commentary 与 provisional 重复');
    assert.equal(sameFrame.after.provisionalCount, 0, 'c) 同帧归档后仍保留 provisional');
    assert.equal(sameFrame.after.commentaryTop, sameFrame.before.commentaryTop, 'c) 归档前后 commentary 位置跳变');

    // c2) 已晋升正文遇到迟到 commentary 不得回退；仅明确结束/新轮次或新消息才重置。
    const stickyPromotion = await evaluate(`(async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms)),t=window.__provisionalTest;
      const final='正式回复内容'.repeat(100),think={id:'sticky-think',kind:'thinking',text:'持续思考',ts_ms:1};
      __run.reset({thinking:think.text,content:final.slice(0,480),_livePhase:'answer',stage_metrics:{current_phase:'answer',trace_stream:[think]}});
      const promoted=t.streamBodyState(__run.current(),__run.current().stage_metrics,final.slice(0,480),0);
      const comm={id:'late-comm',kind:'commentary',text:'迟到但不同的阶段汇报',ts_ms:2};
      __run.update({content:final,stage_metrics:{current_phase:'answer',trace_stream:[think,comm]}});await pause(30);
      const late=t.streamBodyState(__run.current(),__run.current().stage_metrics,final,0),lateSnapshot=__run.snapshot();
      __run.update({status:'done'});await pause(20);
      const done=t.streamBodyState(__run.current(),__run.current().stage_metrics,final,0);
      __run.update({status:'streaming',content:'新轮次短正文',stage_metrics:{current_phase:'answer',trace_stream:[think]}});
      const newRound=t.streamBodyState(__run.current(),__run.current().stage_metrics,'新轮次短正文',0);
      const newMessage={...__run.current(),id:2};
      const switched=t.streamBodyState(newMessage,{trace_stream:[think]},'另一条消息短正文',1);
      return {final,promoted,late,done,newRound,switched,lateSnapshot};
    })()`);
    assert.equal(stickyPromotion.promoted.promoted, true, 'c2) 夹具未先晋升正文');
    assert.equal(stickyPromotion.late.promoted, true, 'c2) 迟到 commentary 将已晋升正文重置');
    assert.equal(stickyPromotion.late.body, stickyPromotion.final, 'c2) 迟到 commentary 截断了已晋升正文');
    assert.equal(stickyPromotion.late.provisionalBody, '', 'c2) 已晋升正文回退到 provisional');
    assert.equal(stickyPromotion.late.segmentKey, 1, 'c2) 迟到 commentary 未增长段号');
    assert.ok(stickyPromotion.lateSnapshot.prose.includes('正式回复内容'), 'c2) 迟到 commentary 后正文区丢失内容');
    assert.equal(stickyPromotion.done.promoted, true);
    assert.equal(stickyPromotion.newRound.promoted, false, 'c2) 明确新轮次未重置晋升状态');
    assert.equal(stickyPromotion.switched.promoted, false, 'c2) 切换消息未重置晋升状态');

    // c3) 仅隐藏完全一致或尚未分叉的归档残留；共同前缀后的新正文与任意包含关系均须保留。
    const residue = await evaluate(`(() => {
      const t=window.__provisionalTest,msg={id:3,role:'assistant',status:'streaming'};
      const comm={kind:'commentary',text:'共同前缀：旧阶段汇报已经归档。'};
      const sm={trace_stream:[comm]},resolve=text=>t.resolveNonPromotedStreamBody(msg,sm,text);
      const prefix='共同前缀：旧阶段汇报已经归档。',diverged='共同前缀：这是已经分叉的新正文，继续输出。';
      const exact=resolve(prefix),partial=resolve('共同前缀：旧阶段汇报已经归档'),shared=resolve(diverged);
      const longer='共同前缀：旧阶段汇报已经归档。但正文继续补写了新内容。';
      const commentaryGrew=resolve(longer);
      const subSm={trace_stream:[{kind:'commentary',text:'前言'+diverged+'后记'}]};
      const contained=t.resolveNonPromotedStreamBody(msg,subSm,diverged);
      const spaced=t.resolveNonPromotedStreamBody(msg,{trace_stream:[{kind:'commentary',text:'正在检查  配置与状态'}]},'正在检查 配置与状态');
      msg.status='done';const done=t.resolveNonPromotedStreamBody(msg,sm,diverged);
      return {exact,partial,shared,commentaryGrew,contained,spaced,done,diverged,longer};
    })()`);
    assert.equal(residue.exact, '', 'c3) 完全一致的归档残留未隐藏');
    assert.equal(residue.partial, '', 'c3) 尚未分叉的 commentary 前缀残留未隐藏');
    assert.equal(residue.shared, residue.diverged, 'c3) 共享前缀但已分叉的新正文被误藏');
    assert.equal(residue.commentaryGrew, residue.longer, 'c3) 正文继承归档前缀并继续分叉后被误藏');
    assert.equal(residue.contained, residue.diverged, 'c3) 宽泛包含关系仍会隐藏新正文');
    assert.equal(residue.spaced, '', 'c3) 空白归一化后的同句残留未隐藏');
    assert.equal(residue.done, residue.diverged, 'c3) 终态原文被残留规则隐藏');

    // d) 最终回复：479→480 仅晋升一次，之后增长不退；done 正文完整且思考框只收起一次。
    const promotion = await evaluate(`(async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms)), final='最终回复内容'.repeat(100);
      __run.reset({thinking:'最终思考',content:final.slice(0,479),_livePhase:'answer',stage_metrics:{current_phase:'answer'}});
      const before=__run.snapshot(), beforeMorphs=window.__prov.articleMorphs;
      const det=__run.think(); let closes=0;
      const observer=new MutationObserver(()=>{if(!det.open)closes++;}); observer.observe(det,{attributes:true,attributeFilter:['open']});
      __run.update({content:final.slice(0,480)}); await pause(360);
      const at480=__run.snapshot(), promotionMorphs=window.__prov.articleMorphs-beforeMorphs;
      __run.update({content:final}); await pause(30);
      const grown=__run.snapshot(), growthMorphs=window.__prov.articleMorphs-beforeMorphs-promotionMorphs;
      __run.update({status:'done',content:final}); await pause(80); observer.disconnect();
      return {final,before,at480,grown,promotionMorphs,growthMorphs,closes,done:__run.snapshot()};
    })()`);
    assert.equal(promotion.before.provisionalVisible, 1, 'd) 479 字未保持 provisional');
    assert.equal(promotion.before.prose, '', 'd) 479 字提前进入正文');
    assert.equal(promotion.at480.provisionalCount, 0, 'd) 480 字晋升后 provisional 节点仍留在思考框内');
    assert.equal(promotion.at480.provisionalVisible, 0, 'd) 480 字晋升后 provisional 仍可见');
    assert.equal(promotion.at480.open, true, 'd) 480 字晋升后思考框仍应保持展开');
    assert.equal(promotion.grown.open, true, 'd) 晋升后继续流式输出思考框仍应保持展开');
    assert.ok(promotion.at480.prose.includes('最终回复内容'), 'd) 480 字未晋升正文');
    assert.equal(promotion.promotionMorphs, 1, 'd) 晋升触发多次整卡转换');
    assert.equal(promotion.growthMorphs, 0, 'd) 晋升后继续增长又触发整卡转换');
    assert.equal(promotion.grown.provisionalCount, 0, 'd) 晋升后 provisional 节点仍留在思考框内');
    assert.equal(promotion.grown.provisionalVisible, 0, 'd) 晋升后 provisional 仍可见');
    assert.ok(promotion.done.prose.includes(promotion.final), 'd) done 后正文不完整');
    assert.equal(promotion.done.open, false, 'd) done 后思考框未收起');
    assert.equal(promotion.closes, 1, 'd) 思考框收起次数不是一次');

    // e) 短回复无工具：流式在思考框内，done 后完整进入正文。
    const short = await evaluate(`(async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms)), text='这是一段不足四百八十字的最终短回复。';
      __run.reset({thinking:'短回复思考',content:text,_livePhase:'answer',stage_metrics:{current_phase:'answer'}});
      const streaming=__run.snapshot(); __run.update({status:'done',content:text}); await pause(50);
      return {streaming,done:__run.snapshot()};
    })()`);
    assert.equal(short.streaming.provisionalCount, 1, 'e) 短回复流式未进入思考框');
    assert.equal(short.streaming.prose, '', 'e) 短回复流式提前进入正文');
    assert.ok(short.done.prose.includes('这是一段不足四百八十字的最终短回复。'), 'e) done 后短回复缺失');

    // f) 有步骤清单无子代理：思考框关闭，单行摘要显示 provisional 最新一句，正文区为空。
    const closed = await evaluate(`(async () => {
      const pause=ms=>new Promise(r=>setTimeout(r,ms));
      const plan={id:'plan-f',title:'update_steps',status:'done',detail:JSON.stringify({steps:[{title:'检查',status:'in_progress'}]})};
      __run.reset({thinking:'步骤轮思考',content:'第一句说明。第二句最新进展。',tool_events:[plan],stage_metrics:{current_phase:'answer'}});
      await pause(30); const auto=__run.snapshot();
      window.__provisionalTest.state.uiPrefs.thinking_display='compact'; __run.update({}); await pause(30);
      const compact=__run.snapshot(); window.__provisionalTest.state.uiPrefs.thinking_display='auto';
      return {auto,compact};
    })()`);
    assert.equal(closed.auto.open, false, 'f) 纯步骤轮次按 plan 例外保持原规则关闭思考框');
    assert.equal(closed.auto.stepsOpen, true, 'f) 纯步骤轮次运行中步骤块应保持展开');
    assert.ok(closed.auto.summary.includes('第二句最新进展。'), 'f) 收起摘要未显示 provisional 最新一句');
    assert.equal(closed.auto.prose, '', 'f) 收起场景 provisional 进入正文');
    assert.ok(closed.compact.worklog.includes('第二句最新进展。'), 'f) 紧凑流未显示 provisional 最新一句');
    assert.equal(closed.compact.prose, '', 'f) 紧凑流场景 provisional 进入正文');

    // g) 真源包含同一 helper 与阈值；浏览器夹具也直接加载该文件，不依赖尚未构建的 app.js。
    const sourceJs = fs.readFileSync(path.join(staticDir, 'src/20_messages_modes.js'), 'utf8');
    for (const token of ['PROVISIONAL_BODY_PROMOTE_CHARS = 480', 'function streamBodyState(', 'function promotedStreamBody(', 'data-provisional-commentary']) {
      assert.ok(sourceJs.includes(token), 'g) 真源缺少 helper：' + token);
    }

    // 四端目视截图与手机端已晋升截图；每端同时检查 console 与横向溢出，默认不落盘。
    const viewportResults = [];
    for (const viewport of STANDARD_VIEWPORTS) {
      const {width, height} = viewport;
      await setViewport(viewport);
      await evaluate(`(async () => {
        const pause=ms=>new Promise(r=>setTimeout(r,ms));
        __run.reset({engine:'agy',thinking:'正在逐项核对实现与回归结果。\\n\\n这一步会检查原位归档、状态栏与卡片高度。',
          content:'正在检查相关配置与运行状态。\\n\\n随后会验证工具调用前后的显示稳定性。',_livePhase:'answer',
          stage_metrics:{current_phase:'answer',trace_stream:[{id:'shot-think',kind:'thinking',text:'正在逐项核对实现与回归结果。',ts_ms:1}]}});
        document.getElementById('chatScroll').scrollTop=0; await pause(60);
      })()`);
      const check = await readHorizontalOverflow(evaluate);
      assertNoHorizontalOverflow(check, `${width}×${height}`);
      const contentCheck = await evaluate(`({open:__run.think().open,
        provisional:__run.snapshot().provisionalCount,prose:__run.snapshot().prose})`);
      assert.equal(contentCheck.open, true, `${width}×${height} 截图思考框未展开`);
      assert.equal(contentCheck.provisional, 1, `${width}×${height} 截图缺少 provisional`);
      assert.equal(contentCheck.prose, '', `${width}×${height} 截图正文区不干净`);
      const shotPath = await captureScreenshot(`provisional-${width}x${height}`);
      viewportResults.push({viewport:`${width}×${height}`, path:shotPath, scrollWidth:check.scrollWidth, innerWidth:check.innerWidth});
    }
    await evaluate(`__run.reset({thinking:'晋升后的思考',content:'正式回复已经达到晋升阈值。'.repeat(40),_livePhase:'answer',stage_metrics:{current_phase:'answer'}})`);
    await pause(60);
    const promotedCheck = await readHorizontalOverflow(evaluate);
    assertNoHorizontalOverflow(promotedCheck, '手机端已晋升');
    const promotedProse = await evaluate('__run.snapshot().prose');
    assert.ok(promotedProse.includes('正式回复已经达到晋升阈值。'), '手机端已晋升截图正文缺失');
    const promotedPath = await captureScreenshot('provisional-390x844-promoted');
    assertNoConsoleErrors(errors);

    return {viewportResults, promotedPath, promotedCheck};
  });

  console.log('provisional commentary 专项通过：a 首工具前 3 秒原位流式 / b 多步与 plan+子代理无整卡重击 / c 同帧归档去重且 offsetTop 不变 / c2 晋升粘滞与新轮次重置 / c3 分叉正文不误藏 / d 480 字单向晋升与 done 单次收起 / e 短回复终态完整 / f 关闭场景最新句摘要 / g 真源 helper 一致');
  for (const viewportResult of result.viewportResults) {
    console.log(`截图 ${viewportResult.path || '未启用（SCREENSHOT_DIR opt-in）'}｜console errors=0｜scrollWidth=${viewportResult.scrollWidth}<=innerWidth=${viewportResult.innerWidth}`);
  }
  console.log(`截图 ${result.promotedPath || '未启用（SCREENSHOT_DIR opt-in）'}｜console errors=0｜scrollWidth=${result.promotedCheck.scrollWidth}<=innerWidth=${result.promotedCheck.innerWidth}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
