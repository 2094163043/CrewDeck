'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs'), vm=require('node:vm');
const nodes=new Map();
function node(id){
  if(!nodes.has(id))nodes.set(id,{hidden:true,style:{},dataset:{},events:{},classList:{toggle(){},add(){},remove(){},contains(){return false;}},
    addEventListener(type,callback){this.events[type]=callback;},setAttribute(name,value){this[name]=value;},
    focus(){},remove(){},getBoundingClientRect(){return {left:140,top:450};},offsetWidth:320});
  return nodes.get(id);
}
// 悬停气泡必须是「标题 + 已用/剩余占比 + Token 明细」三行结构。
const indexHtml=fs.readFileSync(require.resolve('../static/index.html'),'utf8');
assert.match(indexHtml,/id="contextHoverTip"[\s\S]*?ctx-tip-title[^>]*>上下文窗口：[\s\S]*?id="contextHoverTipPct"[\s\S]*?id="contextHoverTipTokens"/);
const env={navigator:{},window:node('window'),document:Object.assign(node('document'),{getElementById:node}),
  localStorage:{getItem:()=>null},requestAnimationFrame(){},innerWidth:900,innerHeight:700};
vm.runInNewContext(fs.readFileSync(require.resolve('../static/app.js'),'utf8').replace('  init();',
  'Object.assign(globalThis,{bindMeters,state,contextCard,statsCard,speedChart,latestSpeed,ensureStageMetrics,openSheet,pricingFor,mergeLiveMessages,updateConversationMeters,computeActiveContextStats,compactMeterNote,setFetch:fn=>apiFetch=fn,setBefore:id=>historyPage.before=id,setBill:fn=>openContextBreakdownSheet=fn});'),env);
const {state,statsCard,contextCard,speedChart}=env, model='gemini-4-neon-xhigh';
const metrics={api_steps:[{input_tokens:40},{input_tokens:20,output_tokens:5,cached_tokens:8,cache_reported:true}],
  input_tokens:60,cached_tokens:24,output_tokens:10,cache_reported:true,estimated_body_tps:12,ttft_ms:250,cost_usd:.25};
const msg={model,role:'assistant',engine:'agy',content:'回答',duration_ms:1000,stage_metrics:metrics};
Object.assign(state,{selectedEngine:'agy',selectedModel:model,contextWindows:{models:{agy:{[model]:{tokens:20,source:'reported'}}}},messages:[{role:'user',content:'长消息'.repeat(100)},msg]});
const card=contextCard(state.messages);
for(const label of ['用户消息','助手正文','深度思考','工具调用与回传','系统与其他上下文','剩余空间','按末步占用等比分摊'])assert.ok(card.includes(label));
const widths=Array.from(card.match(/<div class="ctx-bar">(.*?)<\/div>/)[1].matchAll(/width:([\d.]+)%/g),match=>Number(match[1]));
assert.ok(Math.abs(widths.reduce((sum,n)=>sum+n,0)-100)<1e-8);assert.match(card,/缓存复用上下文<\/span><b>8/);assert.match(card,/本步新增输入<\/span><b>12/);
// AGY 固定使用默认 512k 自动压缩窗口；未知上限断言仅适用于非 AGY 的未知模型。
state.selectedEngine='custom';state.selectedModel='unknown';const unknown=contextCard([msg]);assert.match(unknown,/窗口上限未知/);assert.doesNotMatch(unknown,/剩余空间|已使用 [\d.]+%/);
state.selectedEngine='agy';
assert.doesNotMatch(contextCard([{...msg,stage_metrics:{cache_reported:false}}]),/缓存复用上下文|未上报缓存复用数据/);
// AGY 仅原生末步快照携带可验证的缓存样本；ACP 快照不展示缓存复用区块。
state.selectedModel=model;
const snapshotBase={used:81200,size:1048576,session_id:'native-a',model,observed_at:1796805782};
const nativeStep={...msg,stage_metrics:{agy_usage_scope:'prompt',exact_usage:true,cache_reported:true,
  input_tokens:80000,output_tokens:1200,cached_tokens:72000,
  context_snapshot:{...snapshotBase,source:'agy_native_step',input_tokens:80000,output_tokens:1200,cached_tokens:72000,cache_reported:true}}};
const nativeCard=contextCard([nativeStep]);
assert.match(nativeCard,/缓存复用上下文 vs 本步新增输入/);
assert.match(nativeCard,/缓存复用上下文<\/span><b>72\.0k/);assert.match(nativeCard,/本步新增输入<\/span><b>8\.0k/);
const acpCard=contextCard([{...nativeStep,stage_metrics:{...nativeStep.stage_metrics,context_snapshot:{...snapshotBase,source:'agy_acp'}}}]);
assert.doesNotMatch(acpCard,/缓存复用上下文|未上报缓存复用数据/);
state.selectedModel='unknown';
const alt={...msg,model:'unknown',stage_metrics:{...metrics,estimated_body_tps:18}};
assert.equal(env.ensureStageMetrics(msg).cost_usd,.000262);
assert.match(statsCard([msg],false),/\$0\.00</);const mixed=statsCard([msg,alt],false);
for(const text of ['2 / 4','累计 Token</span><b>140','平均速度</span><b>15.0','峰值速度</span><b>18.0','最近速度</span><b>18.0','40.0%','$0.25'])assert.ok(mixed.includes(text),text);
assert.match(statsCard([alt],false),/API 参考费用<\/span><b>\$0\.25/);
for(const points of [[],[{turn:1,speed:12,cache:40}],[{turn:1,speed:0},{turn:2,speed:2}]]){
  const svg=speedChart(points);assert.doesNotMatch(svg,/NaN|Infinity/);
  if(!points.length)assert.match(svg,/暂无速度采样/);
  else if(points.length===1){assert.match(svg,/stroke-dasharray/);assert.equal((svg.match(/<circle cx="150"/g)||[]).length,2);assert.doesNotMatch(svg,/fill="url/);}
  else {assert.match(svg,/无缓存数据/);assert.match(svg,/fill="url/);}
}
env.bindMeters();const context=node('contextPopover'),stats=node('statsPopover'),speed=node('speedChip');
const ctxClick=()=>node('contextChipBtn').events.click(),statsClick=()=>speed.events.click();
ctxClick();assert.equal(context.hidden,false);ctxClick();assert.equal(context.hidden,true);ctxClick();statsClick();assert.ok(context.hidden&&!stats.hidden);statsClick();assert.ok(stats.hidden);statsClick();
const hit={closest:()=>hit,getAttribute:()=> '第 1 轮 · 12.0 tok/s · 40.0% 缓存'},caption={dataset:{caption:'近 1 次 均值 12.0 tok/s'}};
stats.querySelector=()=>caption;for(const [on,off] of [['mouseenter','mouseleave'],['focus','blur']]){stats.events[on]({target:hit});assert.equal(caption.textContent,hit.getAttribute());stats.events[off]({target:hit});assert.equal(caption.textContent,caption.dataset.caption);}
assert.match(stats.innerHTML,/模型用时[\s\S]*工具用时[\s\S]*首 Token 延迟/);
const more=Object.assign(node('more'),{closest:key=>key==='[data-more]'?more:null,nextElementSibling:{hidden:true}});
stats.events.click({target:more});assert.equal(more.nextElementSibling.hidden,false);stats.events.click({target:more});assert.equal(more.nextElementSibling.hidden,true);
env.openSheet('检查','');assert.ok(stats.hidden);assert.equal(speed['aria-expanded'],'false');
env.setBill(()=>{throw new Error('上下文浮层不应再提供账单入口');});ctxClick();
assert.equal(context.innerHTML.includes('ctx-actions'),false);
for(const selector of ['.ctx-actions','[data-ctx-compact]','[data-bill]','[data-cli-diag]'])assert.doesNotMatch(context.innerHTML,new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
assert.equal(env.latestSpeed([msg,{role:'assistant',status:'streaming'}]),12);
for(const depth of ['low','medium','high','xhigh'])assert.equal(env.pricingFor('gemini-4-neon-'+depth,'agy').matched_model,'gemini-4-neon');

(async()=>{
  const thread='aabbccddeeff', history=[{role:'user',id:1,content:'问题'},{...msg,id:2,status:'done'}];
  const shell={id:3,role:'assistant',status:'streaming',engine:'agy',content:'',input_tokens:0,stage_metrics:{}};
  Object.assign(state,{activeThreadId:thread,selectedModel:model,contextWindows:{models:{agy:{[model]:{tokens:100,source:'reported'}}}},
    messages:[...history,{...shell,stage_metrics:{input_tokens:1,usage_source:'estimated'}}]});
  // 无实报的流式占位不应覆盖上一轮末步（20 in + 5 out）。
  env.updateConversationMeters();
  assert.equal(env.computeActiveContextStats().activeUsed,25);
  assert.match(node('contextChipText').textContent,/25%$/);
  // 圆环进度弧按 25% 更新，三行气泡的两行动态文案同步展示已用/剩余与 Token 明细。
  const arc25=String(node('contextWindowArc')['stroke-dasharray']).split(/\s+/).map(Number);
  assert.equal(arc25.length,2);
  assert.ok(Math.abs(arc25[0]-25*40.84/100)<0.05,`25% 圆环弧长异常：${arc25[0]}`);
  assert.equal(arc25[1],40.84);
  assert.equal(node('contextHoverTipPct').textContent,'25% 已用（剩余 75%）');
  assert.equal(node('contextHoverTipTokens').textContent,'已用 25 Tokens，共 100');
  // 若浮层处于打开态先正常收起，再在关闭态验证三行气泡悬停显隐。
  if(!context.hidden)await ctxClick();
  node('contextChipBtn').hidden=false;
  node('contextChipBtn').events.pointerenter({pointerType:'mouse'});
  assert.equal(node('contextHoverTip').hidden,false);
  assert.equal(node('contextHoverTip')['aria-hidden'],'false');
  node('contextChipBtn').events.pointerleave();
  assert.equal(node('contextHoverTip').hidden,true);
  assert.equal(node('contextHoverTip')['aria-hidden'],'true');
  let peekRequests=0;
  if(!context.hidden)await ctxClick();
  env.setBefore(1);
  env.setFetch(async (path,opts)=>{
    assert.equal(path,`/api/threads/${thread}?peek=1`);assert.equal(opts.silent,true);peekRequests++;
    return {messages:[...history,shell],before:null};
  });
  await ctxClick();
  assert.equal(peekRequests,1);
  assert.match(context.innerHTML,/已使用 25\.0%/);
  assert.match(context.innerHTML,/缓存复用上下文<\/span><b>8/);
  const live={...shell,content:'实时回复',stage_metrics:{input_tokens:50,output_tokens:10,cached_tokens:40,cache_reported:true,
    estimated_body_tps:20,api_steps:[{input_tokens:50,output_tokens:10,cached_tokens:40,cache_reported:true,exact_usage:true}]}};
  state.messages=[...history,live];
  env.updateConversationMeters();
  assert.match(node('contextChipText').textContent,/60%$/);
  // 60% 时圆环弧长与气泡文案继续同步刷新。
  const arc60=String(node('contextWindowArc')['stroke-dasharray']).split(/\s+/).map(Number);
  assert.ok(Math.abs(arc60[0]-60*40.84/100)<0.05,`60% 圆环弧长异常：${arc60[0]}`);
  assert.equal(arc60[1],40.84);
  assert.equal(node('contextHoverTipPct').textContent,'60% 已用（剩余 40%）');
  assert.equal(node('contextHoverTipTokens').textContent,'已用 60 Tokens，共 100');
  assert.match(context.innerHTML,/已使用 60\.0%/);
  assert.match(context.innerHTML,/缓存复用上下文<\/span><b>40/);
  assert.equal(env.mergeLiveMessages([...history,shell]).at(-1).stage_metrics,live.stage_metrics);
  await ctxClick();await ctxClick(); // 已有实时报量，再返回空壳快照也不能倒退。
  assert.equal(peekRequests,2);
  assert.match(context.innerHTML,/已使用 60\.0%/);
  assert.match(context.innerHTML,/缓存复用上下文<\/span><b>40/);

  const status={mode:'native',source:'native_transcript',compact_count:3,compacted_turns:8,pre_tokens:378791,post_tokens:5283};
  const waiting=/；下轮对话后刷新上下文占比。/;
  const done={...live,status:'done'};
  state.compactEvents=[{mode:'web_fallback',after_msg_id:2}];
  state.compactionStatus={...status,refreshed_after_compact:false};
  assert.match(env.compactMeterNote([...history,done]),/共 3 次 · 已压缩前 8 轮（378\.8k → 5\.3k）/);
  assert.match(env.compactMeterNote([...history,done]),waiting); // 新协议以原生标记为准，不猜测。
  state.compactionStatus={...status,refreshed_after_compact:true};
  assert.doesNotMatch(env.compactMeterNote(history),waiting);
  state.compactionStatus=status;
  assert.doesNotMatch(env.compactMeterNote(history),waiting); // 只有显式 false 才提示。
  state.compactionStatus=null;
  assert.match(env.compactMeterNote([...history,shell,{...done,id:4,status:'cancelled'},{role:'user',id:5,content:'新提问'}]),waiting);
  assert.doesNotMatch(env.compactMeterNote([...history,done]),waiting);
})().catch(err=>{console.error(err);process.exitCode=1;});
