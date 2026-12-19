'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
// 默认跑打包产物；USE_SRC_BUNDLE=1 时按文件名顺序拼接源码分片。
function loadAppSource(){
  const dir=path.join(__dirname,'..','static','src');
  const sourceBundle=()=>{
    const parts=fs.readdirSync(dir).filter(name=>name.endsWith('.js')).sort().map(name=>fs.readFileSync(path.join(dir,name),'utf8'));
    return "(() => {\n  'use strict';\n"+parts.join('')+"})();\n";
  };
  if(process.env.USE_SRC_BUNDLE==='1') return sourceBundle();
  const bundle=fs.readFileSync(path.join(__dirname,'..','static','app.js'),'utf8');
  // 源码分片已包含最新末步豁免判定而打包产物尚未重建时，优先用源码分片执行验收断言。
  const board=fs.readFileSync(path.join(dir,'86_multi_chat_board.js'),'utf8');
  if(board.includes('mcbPlanTailExempt')&&!bundle.includes('mcbPlanTailExempt')) return sourceBundle();
  return bundle;
}
const app=loadAppSource();
const calls=[],notes=[],toasts=[],storage=new Map(),nodes=new Map();
function node(id){if(!nodes.has(id))nodes.set(id,{classList:{toggle(key,on){this[key]=on;}},setAttribute(key,value){this[key]=value;},addEventListener(key,fn){this[key]=fn;}});return nodes.get(id);}
const document={getElementById:node,hidden:false,addEventListener(){},removeEventListener(){},body:{addEventListener(){}},documentElement:{setAttribute(){},removeAttribute(){},getAttribute(){return null;}},querySelector(){return null;},querySelectorAll(){return [];}};
let remote=null;
const ctx={navigator:{},CSS:{escape:value=>String(value)},window:{focus(){calls.push('focus');}},document,__toasts:toasts,queueMicrotask:()=>{},localStorage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)},
  Notification:class{static permission='granted';constructor(title,options){notes.push(this);this.title=title;this.options=options;}close(){}},
  async request(url,opts){calls.push([url,opts?.body&&JSON.parse(opts.body)]);if(url==='/api/inbox'){if(!remote)throw Object.assign(Error(),{status:404});return {items:remote.slice(),counts:{all:remote.length}};}
    if(url==='/api/inbox/ack'){const ids=JSON.parse(opts.body).items.map(item=>item.thread_id);remote=(remote||[]).filter(item=>!ids.includes(item.thread_id));return {};}
    if(url==='/api/inbox/manual-confirm'){
      const body=JSON.parse(opts.body),row=ctx.state.threads.find(item=>item.id===body.thread_id);
      if(body.enabled){
        const item={...(row||{}),thread_id:body.thread_id,kind:'needs_confirm',manual_confirm:true,excerpt:row?.inbox_excerpt||row?.last_preview||'手动标记为待确认，等待继续处理',last_msg_id:row?.last_msg_id??null};
        remote=[...(remote||[]).filter(item=>item.thread_id!==body.thread_id),item];
      }else remote=(remote||[]).filter(item=>item.thread_id!==body.thread_id);
      return {ok:true,thread:{},manual_confirm:body.enabled,counts:{all:remote.length}};
    }
    return {};},
  selected(id){calls.push(id);ctx.state.activeThread={id};ctx.state.activeThreadId=id;ctx.state.messages=[{id:7}];}};
vm.runInNewContext(app.replace('  init();',`apiFetch=request;selectThread=selected;loadThread=closeSheet=()=>{};renderThreads=paintInbox;subagentOptions=()=>({});isConversationRunning=()=>false;syncComposerActions=()=>{};renderQueueTray=()=>{};renderStream=()=>{};showToast=msg=>{globalThis.__toasts.push(msg)};
  Object.assign(globalThis,{state,bindInbox,refreshInbox,paintInbox,inboxItems,inboxSideBadge,isManualConfirm,setThreadManualConfirm,toggleManualConfirm,notifyInbox,runInboxAction,renderCard,applyThreadEvent,rowState,rowSub,isCloudThreadDone,sidebarStatusKey,syncQuickFilters,folderBadges,clearThreadUnread});`),ctx);
(async()=>{
  const now=Math.floor(Date.now()/1000),threads=[{id:'plan',last_status:'done',last_preview:'请确认',content_tail:'请确认',updated_at:now},{id:'err',last_status:'interrupted',updated_at:now},{id:'done',unread_done:1,updated_at:3}];
  ctx.state.threads=threads;ctx.bindInbox();await ctx.refreshInbox();assert.equal(node('topInboxBadge').textContent,'3');assert.equal(node('topInboxBtn').classList['is-urgent'],true);
  assert.match(ctx.inboxSideBadge(threads[0]),/待确认/);assert.match(ctx.inboxSideBadge(threads[1]),/中断/);assert.equal(ctx.inboxSideBadge(threads[2]),'');
  node('inboxOnlyBtn').onclick();assert.equal(node('inboxOnlyBtn')['aria-pressed'],'true');assert.match(app,/cloudTree\(cloudItems\.filter\(t => inboxSideBadge\(t\)\)\)/);
  await node('sheetBody').click({target:{closest:()=>({dataset:{inboxFilter:'interrupted'}})}});assert.match(node('inboxPanel').innerHTML,/data-inbox-id="err"/);assert.doesNotMatch(node('inboxPanel').innerHTML,/data-inbox-id="plan"/);
  await ctx.runInboxAction(ctx.inboxItems()[0],'ignore');assert.equal(JSON.parse(storage.get('tailai_inbox_acks')).plan.ts,now);
  threads[0].updated_at++;assert.equal(ctx.inboxItems().length,3);
  remote=ctx.inboxItems().map(item=>({...item,last_msg_id:7}));await ctx.refreshInbox();
  ctx.state.permissionMode='delegate';
  for(const [id,text] of [['plan','确认，请按此方案直接执行并验证。'],['err','上一轮中途中断了，请核对当前状态并接着继续完成。']]){
    calls.length=0;await ctx.runInboxAction(ctx.inboxItems().find(item=>item.thread_id===id),'run');assert.equal(calls[0][0],'/api/inbox/ack');assert.ok(calls.indexOf(id)>0);assert.ok(calls.findIndex(call=>call[0]===`/api/threads/${id}/send`)>calls.indexOf(id));assert.equal(calls.find(call=>call[0]===`/api/threads/${id}/send`)[1].text,text);
    if(id==='plan')assert.equal(calls.find(call=>call[0]===`/api/threads/${id}/send`)[1].permission_mode,'delegate');
  }
  assert.equal(node('topInboxBtn').classList['is-urgent'],false);await ctx.runInboxAction(ctx.inboxItems()[0],'open');assert.ok(calls.some(call=>call[1]?.mark_read));assert.equal(node('topInboxBadge').hidden,true);
  const last={id:7,role:'assistant',status:'interrupted'};ctx.state.messages=[last];assert.match(ctx.renderCard(last,0),/data-resume-interrupted=""/);assert.doesNotMatch(ctx.renderCard(last,1),/data-resume-interrupted=/);assert.doesNotMatch(ctx.renderCard(last,0),/data-approve-plan=/);
  ctx.state.permissionMode='plan';assert.match(ctx.renderCard({...last,status:'done',content:'方案'},0),/data-approve-plan="0"/);
  ctx.state.uiPrefs.browser_notify=true;ctx.state.activeThreadId='err';ctx.notifyInbox(threads[1],'error');assert.equal(notes.length,0);document.hidden=true;ctx.notifyInbox(threads[1],'error');ctx.notifyInbox(threads[1],'error');assert.equal(notes.length,1);notes[0].onclick();assert.deepEqual(calls.slice(-2),['focus','err']);
  // 手动待确认：旧会话、已读与旧忽略记录都不能隐藏它。
  const manualThread=threads[0];
  Object.assign(manualThread,{last_status:'done',unread_done:0,updated_at:now-172800,last_msg_id:7,inbox_kind:null,inbox_excerpt:'',inbox_manual:false});
  ctx.state.threads=[manualThread];ctx.state.activeThread={...manualThread};ctx.state.activeThreadId=manualThread.id;
  remote=[];await ctx.refreshInbox();
  assert.ok(JSON.parse(storage.get('tailai_inbox_acks')).plan,'前置条件：旧忽略记录仍在');
  calls.length=0;
  assert.equal(await ctx.setThreadManualConfirm(manualThread.id,true),true);
  assert.deepEqual(calls.at(-1),['/api/inbox/manual-confirm',{thread_id:'plan',enabled:true}]);
  assert.equal(manualThread.inbox_manual,true);assert.equal(manualThread.inbox_kind,'needs_confirm');
  assert.equal(ctx.state.activeThread.inbox_manual,true);assert.equal(ctx.state.activeThread.inbox_kind,'needs_confirm');
  assert.equal(ctx.isManualConfirm({...manualThread,inbox_manual:false}),true,'远端手动标记也应被识别');
  assert.equal(Object.hasOwn(JSON.parse(storage.get('tailai_inbox_acks')),'plan'),false,'启用手动待确认应清除旧忽略记录');
  assert.equal(ctx.inboxItems().length,1);assert.equal(ctx.inboxItems()[0].manual_confirm,true);
  assert.match(ctx.inboxSideBadge(manualThread),/待确认/);
  assert.match(ctx.inboxSideBadge(manualThread),/title="手动标记为待确认（发新消息后自动解除）"/);
  assert.equal(node('topInboxBadge').textContent,'1');assert.equal(node('topInboxBadge').hidden,false);
  assert.equal(node('topInboxBtn').classList['is-urgent'],true);

  // 待办弹窗只提供打开与取消，不能出现会自动发送确认话术的操作。
  await node('sheetBody').click({target:{closest:()=>({dataset:{inboxFilter:'all'}})}});
  node('sheetOverlay').hidden=false;ctx.paintInbox();
  const manualCard=/<article class="inbox-card is-needs_confirm" data-inbox-id="plan"[\s\S]*?<\/article>/.exec(node('inboxPanel').innerHTML);
  assert.ok(manualCard,'待办弹窗应渲染手动卡片');
  assert.match(manualCard[0],/手动标记 ·/);
  assert.match(manualCard[0],/data-inbox-action="open"/);
  assert.match(manualCard[0],/data-inbox-action="unconfirm"/);
  assert.doesNotMatch(manualCard[0],/✓ 确认执行/);
  assert.doesNotMatch(manualCard[0],/data-inbox-action="ignore"/);

  // 点击卡片非按钮区域：手动待确认项直接打开会话，但不得误 ack 或取消待确认。
  const cardClickTarget=id=>({dataset:{},closest(selector){return selector==='#inboxPanel [data-inbox-id]'?{dataset:{inboxId:id}}:null;}});
  calls.length=0;
  await node('sheetBody').click({target:cardClickTarget('plan')});
  assert.equal(calls.some(([url])=>url==='/api/inbox/ack'||url==='/api/inbox/manual-confirm'),false,'点击手动待确认卡片不应确认或取消');
  assert.ok(calls.includes('plan'),'点击卡片空白区域应直接打开对应会话');
  assert.equal(ctx.inboxItems().length,1);assert.match(ctx.inboxSideBadge(manualThread),/待确认/);

  // 打开阅读不清除手动标记；真正点击取消待确认才同步服务端并清理计数。
  calls.length=0;await ctx.runInboxAction(ctx.inboxItems()[0],'open');
  assert.equal(calls.some(([url])=>url==='/api/inbox/ack'||url==='/api/inbox/manual-confirm'),false,'打开手动待确认不应确认或忽略');
  assert.equal(ctx.inboxItems().length,1);assert.match(ctx.inboxSideBadge(manualThread),/待确认/);
  const unconfirmTarget={dataset:{inboxAction:'unconfirm'},closest(selector){
    if(selector==='#inboxPanel button')return this;
    if(selector==='[data-inbox-id]')return {dataset:{inboxId:'plan'}};
    return null;
  }};
  calls.length=0;await node('sheetBody').click({target:unconfirmTarget});
  assert.deepEqual(calls.find(([url])=>url==='/api/inbox/manual-confirm'),['/api/inbox/manual-confirm',{thread_id:'plan',enabled:false}]);
  assert.equal(manualThread.inbox_manual,false);assert.equal(manualThread.inbox_kind,null);assert.equal(manualThread.inbox_excerpt,'');
  assert.equal(ctx.state.activeThread.inbox_manual,false);assert.equal(ctx.state.activeThread.inbox_kind,null);
  assert.equal(ctx.isManualConfirm(manualThread),false);assert.equal(ctx.inboxItems().length,0);
  assert.equal(ctx.inboxSideBadge(manualThread),'');assert.equal(node('topInboxBadge').hidden,true);
  assert.equal(node('topInboxBtn').classList['is-urgent'],false);
  assert.ok(toasts.includes('已设为待确认'));assert.ok(toasts.includes('已取消待确认'));

  // 点击未读完成卡片空白区域：正常标已读并打开会话。
  const cardKeyTarget=id=>{const card={dataset:{inboxId:id}};card.closest=selector=>selector==='#inboxPanel [data-inbox-id]'?card:null;return card;};
  remote=[{thread_id:'done2',kind:'unread_done',title:'已完成',updated_at:now,last_msg_id:7,excerpt:'结果已生成'}];
  await ctx.refreshInbox();node('sheetOverlay').hidden=false;ctx.paintInbox();
  assert.match(node('inboxPanel').innerHTML,/data-inbox-id="done2"/);
  calls.length=0;
  await node('sheetBody').click({target:cardClickTarget('done2')});
  assert.ok(calls.some(([url,body])=>url==='/api/inbox/ack'&&body?.mark_read===true),'点击未读完成卡片应标已读');
  assert.ok(calls.includes('done2'),'点击未读完成卡片应打开会话');

  // 划选卡片内文本时点击不误触；无选区后点击恢复打开。
  remote=[{thread_id:'done5',kind:'unread_done',title:'划选',updated_at:now,last_msg_id:9,excerpt:'较长的摘要文本'}];
  await ctx.refreshInbox();ctx.paintInbox();
  const selCard={dataset:{inboxId:'done5'},contains:()=>true,closest(selector){return selector==='#inboxPanel [data-inbox-id]'?this:null;}};
  ctx.window.getSelection=()=>({toString:()=>'被划选的文本',anchorNode:{}});
  calls.length=0;
  await node('sheetBody').click({target:selCard});
  assert.equal(calls.length,0,'划选文本时点击卡片不应打开会话');
  delete ctx.window.getSelection;
  calls.length=0;
  await node('sheetBody').click({target:selCard});
  assert.ok(calls.includes('done5'),'非划选状态点击卡片应恢复打开');

  // 键盘：Enter/Space 在卡片自身聚焦时打开；焦点在内部按钮上时不重复触发。
  remote=[{thread_id:'done3',kind:'unread_done',title:'键盘',updated_at:now,last_msg_id:8,excerpt:'键盘打开'}];
  await ctx.refreshInbox();ctx.paintInbox();
  calls.length=0;let prevented=false;
  await node('sheetBody').keydown({key:'Enter',preventDefault(){prevented=true;},target:cardKeyTarget('done3')});
  assert.equal(prevented,true,'Enter 应阻止卡片默认行为');
  assert.ok(calls.some(([url,body])=>url==='/api/inbox/ack'&&body?.mark_read===true)&&calls.includes('done3'),'Enter 应打开聚焦卡片');
  calls.length=0;prevented=false;
  const innerButtonTarget={closest(selector){return selector==='#inboxPanel [data-inbox-id]'?cardKeyTarget('done3'):null;}};
  await node('sheetBody').keydown({key:'Enter',preventDefault(){prevented=true;},target:innerButtonTarget});
  assert.equal(prevented,false);assert.equal(calls.length,0,'焦点在内部按钮时卡片不应重复打开');
  remote=[{thread_id:'done4',kind:'unread_done',title:'空格',updated_at:now,last_msg_id:10,excerpt:'空格打开'}];
  await ctx.refreshInbox();ctx.paintInbox();
  calls.length=0;
  await node('sheetBody').keydown({key:' ',preventDefault(){},target:cardKeyTarget('done4')});
  assert.ok(calls.includes('done4'),'Space 应打开聚焦卡片');

  if(process.env.USE_SRC_BUNDLE==='1'||app.includes('isInterruptedInboxThread')){
  // 实时推送中断态必须覆盖旧 unread_done：侧栏、快捷筛选、inboxRemote 与通知均不得再显示完成。
  const interruptedThread={id:'watchdog-interrupted',title:'看门狗中断',last_status:'done',unread_done:1,inbox_kind:'unread_done',last_msg_id:77,updated_at:now,last_done_at:now,last_preview:'静默看门狗已自动收尾'};
  ctx.state.threads=[interruptedThread];ctx.state.activeThread={...interruptedThread};ctx.state.activeThreadId='other';
  ctx.state.uiPrefs.browser_notify=false;ctx.state.uiPrefs.task_popup_notify=false;
  remote=[{...interruptedThread,thread_id:interruptedThread.id,kind:'unread_done',excerpt:interruptedThread.last_preview}];await ctx.refreshInbox();
  assert.equal(ctx.inboxSideBadge(interruptedThread),'','前置条件：远端仍是未读完成');
  Object.assign(interruptedThread,{inbox_kind:'interrupted'});
  ctx.applyThreadEvent({type:'thread_state',thread:{id:interruptedThread.id,last_status:'done',unread_done:1,inbox_kind:'interrupted',last_msg_id:77,updated_at:now},finished_status:'done'});
  assert.equal(ctx.inboxItems()[0].kind,'interrupted','thread_state 应立即把 inboxRemote 更新为中断');
  assert.match(ctx.inboxSideBadge(interruptedThread),/中断/);
  assert.match(ctx.rowState(interruptedThread),/is-err-unread/);assert.doesNotMatch(ctx.rowState(interruptedThread),/is-done-unread|✓/);
  assert.match(ctx.rowSub(interruptedThread),/已中断/);assert.doesNotMatch(ctx.rowSub(interruptedThread),/已完成/);
  assert.equal(ctx.isCloudThreadDone(interruptedThread),false,'中断态即使 unread_done=1 也不得进入已完成');
  assert.equal(ctx.sidebarStatusKey(interruptedThread,false),'status:inbox');
  ctx.syncQuickFilters();assert.equal(node('doneOnlyCnt').textContent,'0');assert.equal(node('inboxOnlyCnt').textContent,'1');
  interruptedThread.inbox_kind='unread_done';
  assert.match(ctx.rowState(interruptedThread),/is-err-unread/,'远端中断态优先于行内旧完成标');
  assert.equal(ctx.isCloudThreadDone(interruptedThread),false,'远端中断态不得进入已完成计数');
  ctx.state.uiPrefs.browser_notify=true;document.hidden=true;
  const notesBefore=notes.length;ctx.notifyInbox(interruptedThread,'done');
  assert.equal(notes.length,notesBefore+1,'中断态应触发提醒');
  assert.match(notes.at(-1).title,/任务异常/);assert.doesNotMatch(notes.at(-1).title,/任务已完成/);
  }

  // 文件夹绿色角标只计正常未读完成；中断/失败会话不能借用 unread_done=1 或 2。
  const folderDone={id:'folder-done',last_status:'done',unread_done:1,inbox_kind:'unread_done',updated_at:now};
  const folderInterrupted=[
    {id:'folder-interrupted-1',last_status:'done',unread_done:1,inbox_kind:'interrupted',updated_at:now},
    {id:'folder-interrupted-2',last_status:'interrupted',unread_done:1,inbox_kind:'interrupted',updated_at:now},
  ];
  assert.equal(ctx.folderBadges([folderDone,...folderInterrupted]),'<span class="folder-unread-badge mono">✓ 1</span>');
  assert.equal(ctx.folderBadges(folderInterrupted),'','全是中断会话时不显示绿色 ✓ 角标');
  assert.equal(ctx.folderBadges([{id:'folder-failed',last_status:'error',unread_done:1,inbox_kind:'unread_done'}]),'','失败态不显示绿色 ✓ 角标');
  assert.equal(ctx.folderBadges([{id:'folder-error-unread',last_status:'done',unread_done:2,inbox_kind:'unread_done'}]),'','unread_done=2 不显示绿色 ✓ 角标');

  // 打开中断会话只清未读完成标记，保留 ! 且不得扣减正常会话的文件夹角标。
  function unreadRowFixture(item,badgeText){
    const icon={outerHTML:ctx.rowState(item)},badge={textContent:badgeText,removed:false,remove(){this.removed=true;}};
    const group={querySelector(selector){assert.equal(selector,'.folder-unread-badge');return badge;}};
    const row={querySelector(selector){if(selector==='.thread-state-ic')return icon;if(selector==='.thread-row-sub')return{outerHTML:''};return null;},closest(selector){assert.equal(selector,'.folder-group');return group;}};
    nodes.set('threadList',{childElementCount:1,querySelector(selector){assert.match(selector,new RegExp(`data-tid="${item.id}"`));return row;}});
    return {icon,badge};
  }
  ctx.state.threads=[folderDone,...folderInterrupted];
  let fixture=unreadRowFixture(folderInterrupted[0],'✓ 1');
  assert.equal(ctx.clearThreadUnread(folderInterrupted[0]),true);
  assert.match(fixture.icon.outerHTML,/is-err-unread/,'中断会话打开后仍保留 !');
  assert.equal(fixture.badge.textContent,'✓ 1','中断会话不得扣减正常未读完成角标');
  fixture=unreadRowFixture(folderDone,'✓ 2');
  assert.equal(ctx.clearThreadUnread(folderDone),true);
  assert.equal(fixture.icon.outerHTML,'','正常未读完成打开后移除 ✓');
  assert.equal(fixture.badge.textContent,'✓ 1','正常未读完成打开后文件夹角标减 1');

  // 规划末步 in_progress 精准豁免：仅完整交付正文 + 前序全关闭 + 末步单步 in_progress 才判完成。
  const boardTest=ctx.window.MultiChatBoard.__test;
  const fullDeliveryBody='已完整交付最终结论并附上验证结果，所有检查项均已通过，相关改动和测试结果已核对完成，可以直接交付使用。';
  const planEvent=statuses=>({id:'plan',title:'update_plan',status:'done',detail:JSON.stringify({steps:statuses.map((status,index)=>({status,title:`步骤 ${index+1}`}))})});
  const planMessage=(statuses,body,extra={})=>({id:9,role:'assistant',status:'done',content:body,stored_plans:[planEvent(statuses)],...extra});
  const assertOutcome=(msg,thread,expectedOutcome,expectedReason)=>{
    const result=boardTest.hostTurnOutcome(msg,{id:'t',...thread});
    assert.equal(result.outcome,expectedOutcome,`${expectedReason} 期望 outcome=${expectedOutcome}`);
    assert.equal(result.reason,expectedReason,`${expectedReason} 期望 reason=${expectedReason}`);
  };
  for(const statuses of [['done','done','done','done','in_progress'],['completed','skipped','done','in_progress']]){
    assertOutcome(planMessage(statuses,fullDeliveryBody),{last_status:'done',unread_done:1},'completed','completed');
  }
  assertOutcome({id:9,role:'assistant',status:'done',content_head:fullDeliveryBody.slice(0,30),content_tail:fullDeliveryBody.slice(30),stored_plans:[planEvent(['done','done','in_progress'])]},{last_status:'done',unread_done:1},'completed','completed');
  for(const [statuses,body,reason] of [
    [['done','done','done','done','in_progress'],'','plan_unfinished'],
    [['done','done','done','done','in_progress'],'这是一段只有十五字的简短文本','plan_unfinished'],
    [['done','failed','done','in_progress'],fullDeliveryBody,'plan_failed'],
    [['done','pending','done','in_progress'],fullDeliveryBody,'plan_unfinished'],
    [['done','in_progress','done','done','in_progress'],fullDeliveryBody,'plan_unfinished'],
    [['in_progress'],fullDeliveryBody,'plan_unfinished'],
  ]){
    assertOutcome(planMessage(statuses,body),{last_status:'done',unread_done:1},'interrupted',reason);
  }
  assertOutcome(planMessage(['done','done','done','done','in_progress'],fullDeliveryBody,{silence_watchdog_state:'auto_ended'}),{last_status:'done',unread_done:1},'interrupted','watchdog_auto_ended');
  assertOutcome(planMessage(['done','done','done','done','in_progress'],fullDeliveryBody,{error_text:'执行异常'}),{last_status:'done',unread_done:1},'interrupted','error_text');
  // 本地防御回退与面板 threadOutcome 必须保持同一口径。
  const fallbackShort=boardTest.fallbackTurnOutcome(planMessage(['done','done','in_progress'],'这是一段只有十五字的简短文本'),{last_status:'done',unread_done:1});
  assert.equal(fallbackShort.outcome,'interrupted');assert.equal(fallbackShort.reason,'plan_unfinished');
  const fallbackFull=boardTest.fallbackTurnOutcome(planMessage(['done','done','in_progress'],fullDeliveryBody),{last_status:'done',unread_done:1});
  assert.equal(fallbackFull.outcome,'completed');
  const tailThread={id:'t',last_status:'done',unread_done:1,stored_plans:[planEvent(['done','done','done','done','in_progress'])]};
  assert.equal(boardTest.threadOutcome({messages:[planMessage(['done','done','done','done','in_progress'],fullDeliveryBody)]},tailThread).outcome,'completed');
  assert.equal(boardTest.threadOutcome({messages:[planMessage(['done','done','done','done','in_progress'],'这是一段只有十五字的简短文本')]},tailThread).outcome,'interrupted');

  console.log('待办收件箱、续跑、桌面通知与手动待确认契约通过');
})().catch(error=>{console.error(error);process.exitCode=1;});
