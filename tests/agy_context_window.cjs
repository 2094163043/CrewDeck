'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const http = require('node:http');
const {spawn} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');

// 极简 VM 中 window.document 可能缺失、为空对象或没有 DOM 方法；配额模块必须安全空转。
const quotaSource = fs.readFileSync(require.resolve('../static/src/89_composer_quota.js'), 'utf8');
const quotaSandboxes = [
  {window: {}},
  {window: {document: null}},
  {window: {document: {}}},
  {window: {document: {getElementById: null}}},
  {window: {document: {readyState: 'loading'}}},
  {window: {}, document: {}},
  {window: {}, document: {getElementById() { return null; }, addEventListener() {}, removeEventListener() {}}},
];
for (const sandbox of quotaSandboxes) {
  assert.doesNotThrow(() => vm.runInNewContext(quotaSource, sandbox, {filename: '89_composer_quota.js'}));
  const api = sandbox.window.CrewDeckComposerQuota;
  assert.equal(api.mount(), false);
  assert.equal(api.installed, false);
  assert.doesNotThrow(() => api.unmount());
}

const js = fs.readFileSync(require.resolve('../static/app.js'),'utf8');
const exported = js.replace('  init();',
  'Object.assign(globalThis,{state,bindMeters,bindOverview,contextCard,computeActiveContextStats,stageDetail,ensureStageMetrics,usageLabel,mergeLiveMessages,mergeAgyWindowMetrics,agyPromptUsage,legacySlimAgyMulti,renderContextChip,refreshOpenContextMeter,applyAgyAutoCompactTokens,getAgyAutoCompactTokens,parseAgyAutoCompactTokens,applyAutoCompactThresholdPct,getAutoCompactThresholdPct,parseAutoCompactThresholdPct,describeAutoCompactThreshold,selectedWindow,openSettingsSheet,applyTheme,closeMeter,openContextBreakdownSheet});');
const model='gemini-4-neon-xhigh', size=1048576;
const bill={input_tokens:1829272,output_tokens:6428,cached_tokens:1761647,exact_usage:true,cache_reported:true};
const prompt={role:'assistant',id:1357,engine:'agy',model,status:'done',context_window:size,duration_ms:327254,
  ...bill,stage_metrics:{...bill,agy_usage_scope:'prompt',agy_prompt_usage:[bill,bill]}};
const snap={source:'agy_acp',used:205292,size,session_id:'native-a',model,observed_at:100.5};
const known={...prompt,stage_metrics:{...prompt.stage_metrics,context_snapshot:snap}};
const native={...known,stage_metrics:{...known.stage_metrics,context_snapshot:{...snap,source:'agy_native_step',
  input_tokens:204073,output_tokens:1219,cached_tokens:186404,cache_reported:true,prev_input_tokens:197058}}};
const old={...prompt,stage_metrics:{...bill,api_steps:[{...bill,duration_ms:327253}]}};
const env={navigator:{},window:{},document:{addEventListener(){},getElementById(){return null;}},localStorage:{getItem:()=>null,setItem:()=>{}},setTimeout:()=>0,clearTimeout:()=>{},queueMicrotask:()=>{}};
const context=vm.createContext(env);
vm.runInContext(exported,context);
// app.js 是既有构建产物；单测直接叠加白名单源码中的最新函数，避免依赖被禁止的构建步骤。
const shellSource=fs.readFileSync(require.resolve('../static/src/10_shell_threads.js'),'utf8');
const mergeStart=shellSource.indexOf('  const finishedAgyTurn=');
const mergeEnd=shellSource.indexOf('  const latestCompactEvent=',mergeStart);
assert.ok(mergeStart>=0&&mergeEnd>mergeStart,'未能定位 mergeLiveMessages 源码');
const liveSource=fs.readFileSync(require.resolve('../static/src/50_live_sessions.js'),'utf8');
const liveEnv={applyThreadEvent(){},state:{},console};
vm.runInNewContext(liveSource+'\nObject.assign(globalThis,{bindPair,preserveTraceStreamFullText,connectThreadWs,connectPcSessionWs,isTerminalMessageStatus});',liveEnv);
env.preserveTraceStreamFullText=liveEnv.preserveTraceStreamFullText;
vm.runInContext(shellSource.slice(mergeStart,mergeEnd)+'\nglobalThis.mergeLiveMessages=mergeLiveMessages;',context);
const {state,contextCard,computeActiveContextStats:stats,applyAgyAutoCompactTokens,getAgyAutoCompactTokens,parseAgyAutoCompactTokens,applyAutoCompactThresholdPct,getAutoCompactThresholdPct,parseAutoCompactThresholdPct,selectedWindow}=env;
Object.assign(state,{selectedEngine:'agy',selectedModel:model,contextWindows:{models:{agy:{[model]:{tokens:size,source:'reported'}}}}});
assert.equal(getAgyAutoCompactTokens(),512000);
assert.equal(selectedWindow().tokens,512000);
assert.equal(parseAgyAutoCompactTokens('1.05M'),1048576);
assert.equal(parseAgyAutoCompactTokens('640k'),640000);
assert.equal(parseAgyAutoCompactTokens('default'),512000);
assert.equal(parseAgyAutoCompactTokens(true),null);
assert.equal(parseAgyAutoCompactTokens('乱码'),null);
assert.equal(stats([known]).ctxLimit,512000);
assert.equal(stats([known]).win.theoreticalTokens,1048576);
assert.equal(stats([known]).pct,205292*100/512000);
// 多引擎通用自动压缩阈值：解析边界、百分比折算与单行分段胶囊默认态。
assert.equal(getAutoCompactThresholdPct(),0);
assert.equal(parseAutoCompactThresholdPct('75'),75);
assert.equal(parseAutoCompactThresholdPct('85%'),85);
assert.equal(parseAutoCompactThresholdPct('default'),0);
assert.equal(parseAutoCompactThresholdPct('auto'),0);
assert.equal(parseAutoCompactThresholdPct(24),null);
assert.equal(parseAutoCompactThresholdPct('乱码'),null);
assert.equal(parseAutoCompactThresholdPct(true),null);
assert.equal(applyAutoCompactThresholdPct(75,{silent:true}),75);
assert.equal(getAutoCompactThresholdPct(),75);
assert.equal(getAgyAutoCompactTokens(),786432);
assert.equal(stats([known]).ctxLimit,786432);
assert.match(contextCard([known]),/data-auto-compact-scope="popover"/);
assert.match(contextCard([known]),/data-auto-compact-pct="75"[^>]*aria-pressed="true"/);
assert.match(contextCard([known]),/data-auto-compact-editor="1" hidden/);
assert.doesNotMatch(contextCard([known]),/data-agy-compact-preset/);
assert.equal(applyAutoCompactThresholdPct(0,{silent:true}),0);
assert.equal(getAutoCompactThresholdPct(),0);
assert.equal(getAgyAutoCompactTokens(),512000);
assert.match(contextCard([known]),/512k/);
assert.match(contextCard([known]),/理论容量 1\.05M/);
assert.match(contextCard([known]),/data-auto-compact-pct="0"[^>]*aria-pressed="true"/);
assert.equal((contextCard([known]).match(/data-auto-compact-pct="/g)||[]).length,5);
assert.match(contextCard([known]),/data-auto-compact-custom-open="1"/);
assert.equal(stats([known]).activeUsed,205292);
assert.equal(stats([known]).cacheHitPct,null);
assert.equal(stats([known]).deltaTokens,null);
assert.equal(stats([native]).deltaTokens,7015);
assert.equal(stats([native]).cacheHitPct.toFixed(3),'91.342');
// 历史落库可能使用带思考档位的模型名，快照仍保存基础模型名。
const historical={...known,stage_metrics:{...known.stage_metrics,context_snapshot:{...snap,model:'gemini-4-neon'}}};
assert.equal(stats([historical]).activeUsed,205292);
assert.notEqual(stats([historical]).pct,null);
state.selectedModel='gemini-4-neon-high';
assert.notEqual(stats([historical]).pct,null);
assert.notEqual(stats([known]).pct,null);
state.selectedModel=model;
// 空快照模型名、不同基础模型与编排器模型都不能共享上下文。
const emptyModel={...known,stage_metrics:{...known.stage_metrics,context_snapshot:{...snap,model:''}}};
assert.equal(stats([emptyModel]).pct,null);
state.selectedModel='gemini-4-carbon-high';
assert.equal(stats([known]).pct,null);
state.selectedModel=model;
const differentBase={...known,stage_metrics:{...known.stage_metrics,context_snapshot:{...snap,model:'gemini-4-carbon'}}};
assert.equal(stats([differentBase]).pct,null);
const orchestrator={...known,model:'gemini-pro-orchestrator-neon',stage_metrics:{...known.stage_metrics,
  context_snapshot:{...snap,model:'gemini-pro-orchestrator'}}};
assert.equal(stats([orchestrator]).pct,null);
const orchestratorSelection={...orchestrator,stage_metrics:{...orchestrator.stage_metrics,
  context_snapshot:{...orchestrator.stage_metrics.context_snapshot,model:'gemini-pro-orchestrator-neon'}}};
state.selectedModel='gemini-pro-orchestrator';
assert.equal(stats([orchestratorSelection]).pct,null);
state.selectedModel=model;
assert.match(contextCard([old]),/暂无已验证/);
assert.doesNotMatch(contextCard([old]),/ctx-alert|缓存复用上下文<\/span>/);
const slim={...old,stage_metrics:{...bill,ctx_stats:[0,1,bill.input_tokens,bill.output_tokens,bill.cached_tokens]}};
assert.equal(stats([slim]).pct,null);
const slimMulti={...old,stage_metrics:{...bill,ctx_stats:[0,3,900000,3000,850000]}};
const ambiguous=stats([native,slimMulti]);
assert.equal(ambiguous.pct,null);
assert.equal(ambiguous.cacheHitPct,null);
assert.equal(ambiguous.deltaTokens,null);
assert.equal(stats([{...slimMulti,context_window:0}]).pct,null);
assert.equal(stats([{...old,stage_metrics:{...old.stage_metrics,agy_usage_scope:'step'}}]).activeUsed,1835700);
const invalidSession={...known,stage_metrics:{...known.stage_metrics,context_snapshot:{...snap,session_id:''}}};
assert.equal(stats([invalidSession]).pct,null);
state.selectedModel='other';
assert.equal(stats([known]).pct,null);
state.selectedModel=model;
state.compactionStatus={engine:'agy',session_id:'unrelated',last_compacted_at:102};
assert.equal(stats([known]).activeUsed,205292);
state.compactionStatus.session_id='native-a';
assert.equal(stats([known]).pct,null);
const zero={...known,status:'streaming',stage_metrics:{...known.stage_metrics,context_snapshot:{...snap,used:0,observed_at:104}}};
assert.equal(stats([zero]).pct,0);
assert.equal(stats(env.mergeLiveMessages([zero],[{id:1357,status:'streaming',stage_metrics:{}}])).pct,0);
state.compactionStatus=null;
function frame(at,used,body,status='streaming'){
  return {...known,content:body,status,stage_metrics:{...known.stage_metrics,
    agy_context_updated_at:at,agy_context_size:size,context_snapshot:used==null?null:{...snap,used,observed_at:at}}};
}
const early=frame(120,40000,'早流帧'),later=frame(121,30000,'较新详情'),cleared=frame(122,null,'压缩');
const merge=(http,memory)=>env.mergeLiveMessages([http],[memory])[0];
assert.equal(stats([merge(later,early)]).activeUsed,30000);
assert.equal(merge(later,early).content,'早流帧');
assert.equal(stats([merge(early,later)]).activeUsed,30000);
assert.equal(stats([merge(cleared,later)]).activeUsed,null);
assert.equal(stats([merge(later,cleared)]).activeUsed,null);
assert.equal(env.mergeAgyWindowMetrics(later.stage_metrics,cleared.stage_metrics).context_snapshot,null);
assert.equal(env.mergeAgyWindowMetrics(cleared.stage_metrics,later.stage_metrics).context_snapshot,null);
assert.equal(stats([merge(cleared,frame(123,0,'压缩后'))]).activeUsed,0);
const finished=frame(124,21000,'最终正文','done');
assert.equal(merge(finished,frame(125,900,'迟到流帧')),finished);
assert.equal(merge(frame(125,900,'迟到详情'),finished).status,'done');
assert.equal(merge(later,{...early,id:1358}).stage_metrics.context_snapshot.used,30000);
assert.equal(stats(env.mergeLiveMessages([early],[later],true)).activeUsed,30000);
const otherEngine={id:1357,role:'assistant',engine:'codex',status:'streaming',content:'原详情'};
const liveNonAgy={...otherEngine,thinking:'已经展示的完整思考',stage_metrics:{input_tokens:7,trace_stream:[
  {id:'trace-1',kind:'thinking',text:'完整轨迹正文',truncated:false}]}};
const snapshotNonAgy={...otherEngine,content:'快照权威正文',model:'snapshot-model',input_tokens:99,thinking:'瘦身片段',
  stage_metrics:{input_tokens:99,trace_stream:[{id:'trace-1',kind:'thinking',text:'短',truncated:true}]}};
const mergedNonAgy=env.mergeLiveMessages([snapshotNonAgy],[liveNonAgy],true)[0];
assert.notEqual(mergedNonAgy,snapshotNonAgy,'非 Antigravity 同 ID 流式快照应合并内存保真字段');
assert.equal(mergedNonAgy.content,'快照权威正文','非 Antigravity 快照标量正文仍以 snapshot 为准');
assert.equal(mergedNonAgy.model,'snapshot-model','非 Antigravity 快照标量模型仍以 snapshot 为准');
assert.equal(mergedNonAgy.input_tokens,99,'非 Antigravity 快照顶层标量仍以 snapshot 为准');
assert.equal(mergedNonAgy.thinking,'已经展示的完整思考','非 Antigravity 瘦身快照不得冲短 thinking');
assert.equal(mergedNonAgy.stage_metrics.input_tokens,99,'trace 合并不得覆盖 snapshot 阶段标量');
assert.equal(mergedNonAgy.stage_metrics.trace_stream[0].text,'完整轨迹正文','非 Antigravity 瘦身快照不得冲短 trace_stream');
assert.equal(mergedNonAgy.stage_metrics.trace_stream[0].truncated,false,'trace 保真沿用旧条目的未截断标记');
const savedPreserve=env.preserveTraceStreamFullText;
env.preserveTraceStreamFullText=undefined;
const standaloneNonAgy=env.mergeLiveMessages([snapshotNonAgy],[liveNonAgy],true)[0];
assert.equal(standaloneNonAgy.thinking,'已经展示的完整思考','单独加载缺少保真助手时仍保留长 thinking');
assert.equal(standaloneNonAgy.stage_metrics.trace_stream[0].text,'完整轨迹正文','单独加载缺少保真助手时仍保留长 trace_stream');
env.preserveTraceStreamFullText=savedPreserve;

// 稳定 ID、kind+ts 匹配仍优先；同下标回退只兜底等长同构且无 ID 冲突的瘦身帧。
const preserve=liveEnv.preserveTraceStreamFullText;
const byId=preserve({trace_stream:[{id:'b',kind:'tool',text:'新B'},{id:'a',kind:'thinking',text:'短A'}]},
  {trace_stream:[{id:'a',kind:'thinking',text:'完整A',truncated:false},{id:'b',kind:'tool',text:'旧B'}]});
assert.deepEqual(Array.from(byId.trace_stream,item=>[item.id,item.text]),[['b','新B'],['a','完整A']],'ID 匹配不受同下标回退影响');
const byKindTs=preserve({trace_stream:[{kind:'thinking',ts_ms:20,text:'短'},{kind:'tool',ts_ms:10,text:'工具'}]},
  {trace_stream:[{kind:'thinking',ts_ms:20,text:'完整思考',truncated:false},{kind:'tool',ts_ms:10,text:'旧工具'}]});
assert.equal(byKindTs.trace_stream[0].text,'完整思考','kind+ts 匹配仍能恢复全文');
const byIndex=preserve({trace_stream:[{kind:'thinking',text:'短'},{kind:'tool',text:'新工具'}]},
  {trace_stream:[{kind:'thinking',text:'完整思考',truncated:false},{kind:'tool',text:'旧工具',truncated:true}]});
assert.equal(byIndex.trace_stream[0].text,'完整思考','省略 ID/ts 的等长同 kind 快照按同下标保真');
assert.equal(byIndex.trace_stream[1].text,'新工具','同下标保真仍保留新增长内容');
assert.equal(byIndex.trace_stream[0].truncated,false,'同下标保真保留未截断标记');
const idConflict=preserve({trace_stream:[{id:'new-id',kind:'thinking',text:'短'}]},
  {trace_stream:[{id:'old-id',kind:'thinking',text:'完整思考'}]});
assert.equal(idConflict.trace_stream[0].text,'短','同下标 ID 冲突时不得复用旧全文');
const kindMismatch=preserve({trace_stream:[{kind:'tool',text:'短'}]},
  {trace_stream:[{kind:'thinking',text:'完整思考'}]});
assert.equal(kindMismatch.trace_stream[0].text,'短','同下标 kind 不一致时不得复用旧全文');
const lengthMismatch=preserve({trace_stream:[{kind:'thinking',text:'短'}]},
  {trace_stream:[{kind:'thinking',text:'完整思考'},{kind:'tool',text:'旧工具'}]});
assert.equal(lengthMismatch.trace_stream.length,1,'轨迹长度变化时保守跳过同下标回退');

// 临时 ID 绑定正式 ID 时，子代理与运行计时不能闪丢。
liveEnv.cards=new Map();
const tempPair=[{id:'tmpu',role:'user',content:'问题'},{id:'tmpa',role:'assistant',status:'streaming',content:'',thinking:'实时思考',
  subagent_runs:[{id:'run-1',status:'running'}],_lastProgressAt:123456,_promptDispatched:true}];
const realAssistant={id:200,role:'assistant',status:'streaming',content:''};
liveEnv.bindPair(tempPair,{user_message:{id:199,role:'user',content:'问题'},assistant_message:realAssistant});
assert.equal(tempPair[1].id,200,'临时助手卡绑定正式 ID');
assert.equal(realAssistant.subagent_runs[0].id,'run-1','bindPair 同步保留 subagent_runs');
assert.equal(realAssistant._lastProgressAt,123456,'bindPair 同步保留 _lastProgressAt');
assert.equal(realAssistant._promptDispatched,true,'bindPair 同步保留 _promptDispatched');
assert.equal(realAssistant.thinking,'实时思考','bindPair 保留已到达思考');

// 云端与 PC 的迟到进度帧均不能把终态消息切回 streaming。
const liveSockets=[];
Object.assign(liveEnv,{
  location:{protocol:'https:',host:'local.test'},performance:{now:()=>100},validVersion:()=>false,
  WebSocket:class{constructor(url){this.url=url;liveSockets.push(this);}close(){}},
  syncControlsUI(){},syncStreamingMeters(){},scheduleTurn(){},renderStream(){},mergeAgyWindowMetrics:next=>next,
  cards:new Map(),stageCache:new Map()
});
const cloudDone={id:301,role:'assistant',status:'done',content:'最终正文',thinking:'完整思考'};
liveEnv.state={activeThreadId:'t1',activePcSessionId:'pc1',messages:[cloudDone]};
liveEnv.connectThreadWs('t1');
liveSockets.at(-1).onmessage({data:JSON.stringify({type:'turn_update',thread_id:'t1',message_id:301,content:'迟到正文',thinking:'短片段'})});
assert.equal(cloudDone.status,'done','云端终态消息忽略迟到 turn_update');
assert.equal(cloudDone.content,'最终正文','云端迟到帧不得覆盖终态正文');
assert.equal(cloudDone.thinking,'完整思考','云端迟到帧不得冲短终态思考');
const pcDone={id:302,role:'assistant',status:'error',content:'PC 最终正文',thinking:'PC 完整思考'};
liveEnv.state={activeThreadId:'t1',activePcSessionId:'pc1',messages:[pcDone]};
liveEnv.connectPcSessionWs('pc1');
liveSockets.at(-1).onmessage({data:JSON.stringify({type:'turn_update',session_id:'pc1',message_id:302,content:'PC 迟到正文',thinking:'PC 短片段'})});
assert.equal(pcDone.status,'error','PC 终态消息忽略迟到 turn_update');
assert.equal(pcDone.content,'PC 最终正文','PC 迟到帧不得覆盖终态正文');
assert.equal(pcDone.thinking,'PC 完整思考','PC 迟到帧不得冲短终态思考');

// 非前缀短串是典型瘦身尾部片段：必须忽略，但后续更长的真实增量仍要继续显示。
const cloudStream={id:303,role:'assistant',status:'streaming',content:'',thinking:'完整思考ABC'};
liveEnv.state={activeThreadId:'t1',activePcSessionId:'pc1',messages:[cloudStream]};
liveEnv.connectThreadWs('t1');
const cloudWs=liveSockets.at(-1);
cloudWs.onmessage({data:JSON.stringify({type:'turn_update',thread_id:'t1',message_id:303,thinking:'思考ABC'})});
assert.equal(cloudStream.thinking,'完整思考ABC','云端非前缀瘦身短串不得回退已展示思考');
cloudWs.onmessage({data:JSON.stringify({type:'turn_update',thread_id:'t1',message_id:303,thinking:'完整思考ABCD'})});
assert.equal(cloudStream.thinking,'完整思考ABCD','云端更长的思考增量仍正常更新');
const pcStream={id:304,role:'assistant',status:'streaming',content:'',thinking:'PC 完整思考ABC'};
liveEnv.state={activeThreadId:'t1',activePcSessionId:'pc1',messages:[pcStream]};
liveEnv.connectPcSessionWs('pc1');
const pcWs=liveSockets.at(-1);
pcWs.onmessage({data:JSON.stringify({type:'turn_update',session_id:'pc1',message_id:304,thinking:'完整思考ABC'})});
assert.equal(pcStream.thinking,'PC 完整思考ABC','PC 非前缀瘦身短串不得回退已展示思考');
pcWs.onmessage({data:JSON.stringify({type:'turn_update',session_id:'pc1',message_id:304,thinking:'PC 完整思考ABCD'})});
assert.equal(pcStream.thinking,'PC 完整思考ABCD','PC 更长的思考增量仍正常更新');
const over={...known,stage_metrics:{...known.stage_metrics,context_snapshot:{...snap,used:1100000}}};
assert.match(contextCard([over]),/214\.8%/);
assert.match(contextCard([over]),/ctx-alert critical/);
assert.equal(applyAgyAutoCompactTokens('1.05M',{silent:true}),1048576);
assert.equal(stats([known]).ctxLimit,1048576);
assert.match(contextCard([over]),/104\.9%/);
assert.equal(applyAgyAutoCompactTokens('640k',{silent:true}),640000);
assert.equal(stats([known]).ctxLimit,640000);
assert.equal(applyAgyAutoCompactTokens(512000,{silent:true}),512000);
assert.equal(stats([known]).ctxLimit,512000);
assert.match(env.stageDetail(env.ensureStageMetrics(prompt),prompt),/本轮回执实报[\s\S]*本轮各请求回执[\s\S]*参考费率/);
const codex={...known,engine:'codex',_lastApiStep:{input_tokens:200,output_tokens:30,exact_usage:true}};
state.selectedEngine='codex';
assert.equal(stats([known,codex]).activeUsed,230);
console.log('候选 JS 回放通过｜账单、旧槽精简、模型隔离、压缩、零占用、真实超限与 Codex 优先级');

const chromium=process.env.CHROMIUM_BIN||'/tmp/chromium';
if(!fs.existsSync(chromium)){
  console.log('跳过 Chromium｜启动器缺失');
  process.exit(0);
}
const viewports=[[1440,900,'light'],[1440,900,'dark'],[1024,768,'light'],[820,1180,'light'],[390,844,'light']];
const index=fs.readFileSync(require.resolve('../static/index.html'),'utf8');
const css=fs.readFileSync(require.resolve('../static/app.css'));
const server=http.createServer((req,res)=>{
  const path=new URL(req.url,'http://127.0.0.1').pathname;
  if(path==='/'){
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end(index);
  }else if(path==='/static/app.js'){
    res.setHeader('Content-Type','application/javascript; charset=utf-8');
    res.end(exported);
  }else if(path==='/static/app.css'){
    res.setHeader('Content-Type','text/css');res.end(css);
  }else if(path==='/api/ui-prefs'){
    res.setHeader('Content-Type','application/json');res.end('{"ui_prefs":{}}');
  }else if(path==='/api/auth/status'){
    // 上下文 UI 用例不需要登录门禁，显式返回已解锁，避免锁屏遮挡真实点击。
    res.setHeader('Content-Type','application/json');res.end('{"unlocked":true,"authenticated":true,"auth_enabled":false}');
  }else{
    res.statusCode=404;res.end();
  }
});
async function until(check){
  for(let i=0;i<80;i++){const value=await check();if(value)return value;await delay(40);}
  throw Error('等待 Chromium 状态超时：'+String(check).slice(0,260));
}
server.listen(0,'127.0.0.1',async()=>{
  const profile=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'agy-context-ui-'));
  const browser=spawn(chromium,['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage',
    '--no-proxy-server','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],
    {stdio:'ignore'});
  let socket;
  try{
    const filename=profile+'/DevToolsActivePort';
    const port=await until(()=>fs.existsSync(filename)&&fs.readFileSync(filename,'utf8').split('\n')[0]);
    const tabs=await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(3000)}).then(r=>r.json());
    socket=new WebSocket(tabs.find(t=>t.type==='page').webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
    let serial=0;
    const pending=new Map();
    socket.onmessage=e=>{const msg=JSON.parse(e.data);const cb=pending.get(msg.id);if(cb){pending.delete(msg.id);cb(msg);}};
    function send(method,params={}){
      return new Promise((resolve,reject)=>{
        const id=++serial;
        pending.set(id,msg=>msg.error?reject(Error(msg.error.message)):resolve(msg.result));
        socket.send(JSON.stringify({id,method,params}));
      });
    }
    async function evalPage(expression){
      const result=await send('Runtime.evaluate',{expression,returnByValue:true});
      if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description||expression);
      return result.result.value;
    }
    async function click(selector){
      const point=await evalPage('(function(){const el=document.querySelector('+JSON.stringify(selector)+');if(!el)throw new Error('+JSON.stringify('缺少元素 '+selector)+');el.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"});const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()');
      await send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',...point,clickCount:1});
      await send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',...point,clickCount:1});
    }
    async function rects(selector){
      return evalPage('Array.from(document.querySelectorAll('+JSON.stringify(selector)+'),el=>{const r=el.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom};})');
    }
    function assertNoOverlap(items,label){
      for(let i=0;i<items.length;i++)for(let j=i+1;j<items.length;j++){
        const a=items[i],b=items[j];
        const overlapX=Math.min(a.right,b.right)-Math.max(a.left,b.left);
        const overlapY=Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top);
        assert.ok(overlapX<=0.01||overlapY<=0.01,label+' 预设按钮矩形重叠：'+JSON.stringify({a,b,overlapX,overlapY}));
      }
    }
    // 自动压缩阈值控件快照：统一读取分段胶囊、原地内联编辑条与容器溢出指标。
    async function inspectAutoCompact(scopeSelector){
      return evalPage(`(()=>{const scope=document.querySelector(${JSON.stringify(scopeSelector)});if(!scope)return {missing:true};
        const seg=scope.querySelector('.is-auto-compact-seg'),editor=scope.querySelector('[data-auto-compact-editor]'),input=scope.querySelector('[data-auto-compact-input]'),control=scope.matches('.auto-compact-control')?scope:scope.querySelector('.auto-compact-control'),card=scope.closest('[data-setting-row-card]'),summary=card?card.querySelector('[data-auto-compact-summary="settings"]'):scope.querySelector('[data-auto-compact-summary="popover"]');if(!seg||!editor||!input||!control)return {missing:true,debug:{seg:Boolean(seg),editor:Boolean(editor),input:Boolean(input),control:Boolean(control)}};
        const btns=Array.from(seg.querySelectorAll('button'),el=>{const b=el.getBoundingClientRect();return {text:el.textContent.trim(),pct:el.dataset.autoCompactPct??null,custom:el.hasAttribute('data-auto-compact-custom-open'),pressed:el.getAttribute('aria-pressed'),left:b.left,right:b.right,top:b.top,bottom:b.bottom,width:b.width,height:b.height};});
        const p=document.querySelector('#contextPopover'),pane=document.getElementById('settingsPane'),panel=document.getElementById('sheetPanel'),bar=document.getElementById('settingsSaveBar');
        return {missing:false,segVisible:!seg.hidden&&getComputedStyle(seg).display!=='none',editorVisible:!editor.hidden&&getComputedStyle(editor).display!=='none',editorHeight:editor.getBoundingClientRect().height,controlHeight:control.getBoundingClientRect().height,cardHeight:card?card.getBoundingClientRect().height:null,fontSize:parseFloat(getComputedStyle(input).fontSize),placeholderFontSize:getComputedStyle(input,'::placeholder').fontSize,summary:summary?.textContent||'',btns,overflowPopover:p?p.scrollWidth>p.clientWidth+1:false,popRect:p?{left:p.getBoundingClientRect().left,right:p.getBoundingClientRect().right}:null,paneOverflow:pane?pane.scrollWidth>pane.clientWidth+1:false,panelOverflow:panel?panel.scrollWidth>panel.clientWidth+1:false,barHidden:!bar||bar.hidden,dirty:bar?.dataset.dirty??null,saveDisabled:document.getElementById('settingsSaveBtn')?.disabled??null};})()`);
    }
    function assertCapsule(info,label){
      assert.ok(!info.missing,label+' 缺少自动压缩阈值控件 '+JSON.stringify(info.debug||null));
      assert.ok(info.segVisible&&!info.editorVisible,label+' 默认应仅单行展示分段胶囊');
      assert.equal(info.btns.length,6,label+' 胶囊按钮数量应为 6');
      assert.deepEqual(info.btns.map(b=>b.text),['默认','50%','75%','85%','95%','自定义'],label+' 胶囊档位错误');
      assert.equal(info.btns.filter(b=>b.custom).length,1,label+' 缺少自定义入口');
      assert.equal(info.btns.find(b=>b.pct==='0')?.pressed,'true',label+' 默认档位未选中');
      assert.ok(info.btns.every(b=>b.width>0&&b.height>0),label+' 胶囊按钮存在空矩形');
      const tops=info.btns.map(b=>Math.round(b.top));
      assert.ok(Math.max(...tops)-Math.min(...tops)<=1,label+' 胶囊未保持单行 '+JSON.stringify(tops));
      assertNoOverlap(info.btns.map(b=>({left:b.left,right:b.right,top:b.top,bottom:b.bottom})),label+' 胶囊按钮');
    }
    async function exerciseAutoCompact(scopeSelector,label){
      const before=await inspectAutoCompact(scopeSelector);
      assertCapsule(before,label);
      const isSettings=scopeSelector.includes('settings');
      await click(scopeSelector+' [data-auto-compact-pct="75"]');
      await until(()=>evalPage(`getAutoCompactThresholdPct()===75&&getAgyAutoCompactTokens()===786432&&document.querySelector(${JSON.stringify(scopeSelector+' [data-auto-compact-pct="75"]')})?.getAttribute('aria-pressed')==='true'`));
      let info=await inspectAutoCompact(scopeSelector);
      assert.ok(isSettings?info.summary.includes('75%'):info.summary.includes('786.4k'),label+' 75% 摘要未刷新 '+info.summary);
      if(isSettings) assert.ok(info.barHidden||info.dirty==='false',label+' 75% 即时保存触发脏表单');
      await click(scopeSelector+' [data-auto-compact-pct="0"]');
      await until(()=>evalPage(`getAutoCompactThresholdPct()===0&&getAgyAutoCompactTokens()===512000&&document.querySelector(${JSON.stringify(scopeSelector+' [data-auto-compact-pct="0"]')})?.getAttribute('aria-pressed')==='true'`));
      await click(scopeSelector+' [data-auto-compact-custom-open="1"]');
      await until(()=>evalPage(`(()=>{const s=document.querySelector(${JSON.stringify(scopeSelector)}),e=s.querySelector('[data-auto-compact-editor]'),g=s.querySelector('.is-auto-compact-seg');return !e.hidden&&getComputedStyle(e).display!=='none'&&g.hidden&&getComputedStyle(g).display==='none';})()`));
      const opened=await inspectAutoCompact(scopeSelector);
      assert.ok(opened.editorVisible&&!opened.segVisible,label+' 自定义未原地切换为内联编辑条');
      assert.ok(Math.abs(opened.controlHeight-before.controlHeight)<=1,label+' 内联编辑条行高突变 '+JSON.stringify({before:before.controlHeight,opened:opened.controlHeight}));
      if(before.cardHeight!=null) assert.ok(Math.abs(opened.cardHeight-before.cardHeight)<=1,label+' 设置行卡高度突变 '+JSON.stringify({before:before.cardHeight,opened:opened.cardHeight}));
      assert.ok(opened.editorHeight<=42,label+' 编辑条出现双层纵向堆叠 '+opened.editorHeight);
      assert.ok(opened.fontSize>=16,label+' 输入框字号不足 16px '+opened.fontSize);
      assert.ok(!opened.overflowPopover&&!opened.paneOverflow&&!opened.panelOverflow,label+' 编辑态横向溢出');
      await evalPage(`(()=>{const el=document.querySelector(${JSON.stringify(scopeSelector+' [data-auto-compact-input]')});el.value='80';el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await click(scopeSelector+' [data-auto-compact-apply="1"]');
      await until(()=>evalPage(`getAutoCompactThresholdPct()===80&&getAgyAutoCompactTokens()===838861&&document.querySelector(${JSON.stringify(scopeSelector+' [data-auto-compact-editor]')}).hidden&&!document.querySelector(${JSON.stringify(scopeSelector+' .is-auto-compact-seg')}).hidden&&document.querySelector(${JSON.stringify(scopeSelector+' [data-auto-compact-custom-open]')}).textContent.trim()==='80%'`));
      info=await inspectAutoCompact(scopeSelector);
      assert.ok(info.segVisible&&!info.editorVisible,label+' 应用自定义后未返回分段胶囊');
      assert.equal(info.btns.find(b=>b.custom)?.pressed,'true',label+' 自定义项未选中');
      assert.ok(isSettings?info.summary.includes('80%'):info.summary.includes('838.9k'),label+' 80% 摘要未刷新 '+info.summary);
      if(isSettings) assert.ok(info.barHidden||info.dirty==='false',label+' 80% 即时保存触发脏表单');
      await click(scopeSelector+' [data-auto-compact-custom-open="1"]');
      await until(()=>evalPage(`(()=>{const s=document.querySelector(${JSON.stringify(scopeSelector)}),e=s.querySelector('[data-auto-compact-editor]');return !e.hidden&&getComputedStyle(e).display!=='none';})()`));
      await click(scopeSelector+' [data-auto-compact-cancel="1"]');
      await until(()=>evalPage(`(()=>{const s=document.querySelector(${JSON.stringify(scopeSelector)}),e=s.querySelector('[data-auto-compact-editor]'),g=s.querySelector('.is-auto-compact-seg');return e.hidden&&getComputedStyle(e).display==='none'&&!g.hidden&&getComputedStyle(g).display!=='none';})()`));
      assert.equal(await evalPage('getAutoCompactThresholdPct()'),80,label+' 取消编辑不得改动阈值');
      await click(scopeSelector+' [data-auto-compact-pct="0"]');
      await until(()=>evalPage('getAutoCompactThresholdPct()===0&&getAgyAutoCompactTokens()===512000'));
    }
    for(const [width,height,theme] of viewports){
      await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
      await send('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/?w='+width+'&t='+theme});
      await until(()=>evalPage('typeof bindMeters==="function" && document.readyState==="complete" && location.search==="?w='+width+'&t='+theme+'"'));
      await evalPage('applyTheme('+JSON.stringify(theme)+')');
      assert.equal(await evalPage('document.documentElement.dataset.theme'),theme);
      await evalPage('try{localStorage.removeItem("crewdeck_settings_legacy_v1");localStorage.removeItem("crewdeck_lab_settings_v2");}catch(_){};Object.assign(state,'+JSON.stringify({selectedEngine:'agy',selectedModel:model,messages:[native]})+');state.uiPrefs.auto_compact_threshold_pct=0;state.uiPrefs.agy_auto_compact_tokens=512000;for(let el=document.getElementById("contextChipBtn");el;el=el.parentElement){el.hidden=false;if(getComputedStyle(el).display==="none")el.style.display="block";}document.querySelector(".main-stage")?.classList.remove("is-empty");bindOverview();bindMeters();renderContextChip(computeActiveContextStats())');
      await click('#contextChipBtn');
      const data=await evalPage(`(()=>{const p=document.querySelector('#contextPopover'),r=p.getBoundingClientRect(),input=p.querySelector('[data-auto-compact-input]');
        return {open:!p.hidden,text:p.textContent,left:r.left,right:r.right,width:innerWidth,fontSize:parseFloat(getComputedStyle(input).fontSize),overflow:p.scrollWidth>p.clientWidth+1};})()`);
      assert.ok(data.open&&data.text.includes('40.1%')&&data.text.includes('91.3%')&&data.text.includes('理论容量 1.05M'),JSON.stringify(data));
      assert.ok((await evalPage('document.querySelector("#contextChipBtn").title')).includes('理论容量 1.05M'));
      assert.ok(data.fontSize>=16&&!data.overflow,JSON.stringify(data));
      assert.ok(data.left>=-1&&data.right<=width+1&&data.width===width,JSON.stringify(data));
      assert.equal(await evalPage('Boolean(document.querySelector("#contextPopover [data-agy-compact-preset]"))'),false,'旧 AGY 预设选择器应已移除');
      await exerciseAutoCompact('#contextPopover [data-auto-compact-scope="popover"]','上下文弹层 '+width+'×'+height+' '+theme);
      const popAfter=await inspectAutoCompact('#contextPopover [data-auto-compact-scope="popover"]');
      assert.ok(popAfter.popRect.left>=-1&&popAfter.popRect.right<=width+1,'上下文弹层越界 '+JSON.stringify(popAfter.popRect));
      assert.equal(await evalPage('Boolean(document.querySelector("#contextPopover .ctx-actions,#contextPopover [data-bill]"))'), false);
      // 非 AGY 引擎（codex / claude）共用同一单行自动压缩阈值胶囊，按各自窗口生成摘要。
      for(const [engine,engModel,win,defaultSummary,triggerSummary] of [
        ['codex','gpt-5.4',272000,'跟随引擎默认 · 上限 272k','约 204k 触发 · 上限 272k'],
        ['claude','claude-sonnet-4-5',200000,'跟随引擎默认 · 上限 200k','约 150k 触发 · 上限 200k'],
      ]){
        await evalPage(`(()=>{state.contextWindows=state.contextWindows||{};state.contextWindows.models=state.contextWindows.models||{};state.contextWindows.models[${JSON.stringify(engine)}]={[${JSON.stringify(engModel)}]:{tokens:${win},source:'reported'}};state.selectedEngine=${JSON.stringify(engine)};state.selectedModel=${JSON.stringify(engModel)};state.messages=[];state.uiPrefs.auto_compact_threshold_pct=0;renderContextChip(computeActiveContextStats());refreshOpenContextMeter();})()`);
        await until(()=>evalPage('!document.querySelector("#contextPopover").hidden&&document.querySelector("#contextPopover").textContent.includes('+JSON.stringify(defaultSummary)+')'));
        const nonAgy=await inspectAutoCompact('#contextPopover [data-auto-compact-scope="popover"]');
        assertCapsule(nonAgy,'上下文弹层 '+engine+' '+width+'×'+height+' '+theme);
        assert.ok(nonAgy.summary.includes(defaultSummary),'非 AGY 摘要错误 '+engine+' '+nonAgy.summary);
        assert.ok(!nonAgy.overflowPopover&&!nonAgy.paneOverflow&&!nonAgy.panelOverflow,'非 AGY 横向溢出 '+engine);
        assert.ok(nonAgy.popRect.left>=-1&&nonAgy.popRect.right<=width+1,'非 AGY 浮层越界 '+engine+' '+JSON.stringify(nonAgy.popRect));
        await click('#contextPopover [data-auto-compact-pct="75"]');
        await until(()=>evalPage('getAutoCompactThresholdPct()===75&&document.querySelector("#contextPopover").textContent.includes('+JSON.stringify(triggerSummary)+')'));
        await click('#contextPopover [data-auto-compact-pct="0"]');
        await until(()=>evalPage('getAutoCompactThresholdPct()===0'));
      }
      await evalPage(`(()=>{state.selectedEngine='agy';state.selectedModel=${JSON.stringify(model)};state.messages=${JSON.stringify([native])};state.uiPrefs.auto_compact_threshold_pct=0;state.uiPrefs.agy_auto_compact_tokens=512000;renderContextChip(computeActiveContextStats());})()`);
      await evalPage('closeMeter();openContextBreakdownSheet()');
      await until(()=>evalPage('document.querySelector("#contextPopover").hidden&&document.body.textContent.includes("本轮回执实报")'));
      // 经典设置：设置 -> 通用 -> 高级上下文配置内的单行自动压缩阈值。
      await evalPage("openSettingsSheet('general',{forceLegacy:true})");
      await until(()=>evalPage('!document.getElementById("sheetOverlay").hidden&&document.getElementById("settingsPane")?.dataset.tab==="general"&&Boolean(document.querySelector("#settingsPane [data-auto-compact-scope=\\"settings\\"]"))'));
      if(await evalPage('Boolean(document.getElementById("advancedContextFold"))&&!document.getElementById("advancedContextFold").open')){
        await click('#advancedContextFold > summary');
        await until(()=>evalPage('document.getElementById("advancedContextFold").open===true'));
      }
      const settings=await evalPage(`(()=>{const pane=document.getElementById('settingsPane'),scope=pane.querySelector('[data-auto-compact-scope="settings"]'),card=scope.closest('[data-setting-row-card]'),bar=document.getElementById('settingsSaveBar');
        return {text:card.textContent,title:card.querySelector('.setting-copy strong')?.textContent||'',overflow:pane.scrollWidth>pane.clientWidth+1,panelOverflow:document.getElementById('sheetPanel').scrollWidth>document.getElementById('sheetPanel').clientWidth+1,
          barHidden:!bar||bar.hidden,dirty:bar?.dataset.dirty??null,saveDisabled:document.getElementById('settingsSaveBtn')?.disabled??null,oldCount:document.querySelectorAll('[data-agy-setting-preset]').length};})()`);
      assert.equal(settings.title,'自动压缩阈值','经典设置标题错误 '+JSON.stringify(settings));
      assert.ok(settings.text.includes('跟随各引擎默认策略'),'经典设置摘要缺失 '+JSON.stringify(settings));
      assert.ok(!settings.overflow&&!settings.panelOverflow,JSON.stringify(settings));
      assert.ok(settings.barHidden||settings.dirty==='false',JSON.stringify(settings));
      assert.equal(settings.oldCount,0,'旧 AGY 设置预设选择器应已移除');
      await exerciseAutoCompact('#settingsPane [data-auto-compact-scope="settings"]','经典设置 '+width+'×'+height+' '+theme);
      // V2 设置：设置 -> 对话子页内的同源单行自动压缩阈值。
      await evalPage("try{localStorage.setItem('crewdeck_lab_settings_v2','1');}catch(_){};openSettingsSheet('dialog',{discardDirty:true})");
      await until(()=>evalPage('!document.getElementById("sheetOverlay").hidden&&document.getElementById("sheetPanel")?.classList.contains("is-settings-v2")&&document.getElementById("settingsPane")?.dataset.tab==="dialog"&&Boolean(document.querySelector("#settingsPane [data-v2-anchor=\\"agy_auto_compact\\"] [data-auto-compact-scope=\\"settings\\"]"))'));
      const v2=await inspectAutoCompact('#settingsPane [data-v2-anchor="agy_auto_compact"] [data-auto-compact-scope="settings"]');
      assertCapsule(v2,'V2 设置 '+width+'×'+height+' '+theme);
      assert.ok(!v2.paneOverflow&&!v2.panelOverflow,'V2 设置横向溢出 '+JSON.stringify(v2));
      await exerciseAutoCompact('#settingsPane [data-v2-anchor="agy_auto_compact"] [data-auto-compact-scope="settings"]','V2 设置 '+width+'×'+height+' '+theme);
      await evalPage('try{localStorage.removeItem("crewdeck_lab_settings_v2");}catch(_){}');
      console.log('Chromium 上下文与设置深层入口通过｜'+width+'×'+height+'｜'+theme);
    }
  }catch(error){console.error(error.message);process.exitCode=1;}
  finally{
    socket?.close();browser.kill();server.close();
    await new Promise(resolve=>{browser.once('exit',resolve);setTimeout(resolve,1500).unref();});
    fs.rmSync(profile,{recursive:true,force:true});
  }
});
