'use strict';
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const read=name=>fs.readFileSync(require.resolve('../'+name),'utf8');
const app=read('static/app.js'),html=read('static/index.html'),css=read('static/app.css');
for(const asset of ['app.css','app.js'])assert.match(html,new RegExp('/static/'+asset+'\\?v=[0-9a-f]{10}"'));
assert.match(html,/id="taskPopupStack"[^>]+aria-live="polite"/);
assert.match(css,/\.task-popup-stack\s*\{[^}]+z-index:\s*1280/);assert.match(css,/\.ux-toast\s*\{[^}]+z-index:\s*1300/);
assert.match(css,/@media \(max-width: 640px\)\s*\{\s*\.task-popup-stack/);assert.match(css,/prefers-reduced-motion: reduce\)\s*\{\s*\.task-popup/);
let depth=0;for(const brace of css.match(/[{}]/g)){depth+=brace==='{'?1:-1;assert.ok(depth>=0);}assert.equal(depth,0);
assert.doesNotMatch(read('static/src/40_settings_history.js'),/<select\b/i);
class Element {
  children=[];events={};dataset={};classList={toggle(){}};
  addEventListener(type,fn){(this.events[type]??=new Set()).add(fn);}
  removeEventListener(type,fn){this.events[type]?.delete(fn);}
  async fire(type,event={}){for(const fn of this.events[type]||[])await fn(event);}
  appendChild(el){this.children.push(el);el.remove=()=>{this.children=this.children.filter(item=>item!==el);};}
  setAttribute(){} contains(el){return el===this;}
}
const document=new Element(),nodes=new Map(),node=id=>{if(!nodes.has(id))nodes.set(id,new Element());return nodes.get(id);};
Object.assign(document,{hidden:false,visibilityState:"visible",hasFocus:()=>true,createElement:()=>new Element(),getElementById:node,documentElement:{dataset:{theme:'light'}}});
const stack=node('taskPopupStack'),calls=[],notes=[],fallback=[],timers=new Map();let now=1000,seq=0,sessions=[],permission='denied',requests=0,fail=false;
function tick(ms){const end=now+ms;for(;;){const next=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];if(!next||next[1].at>end)break;now=next[1].at;timers.delete(next[0]);next[1].fn();}now=end;}
const ctx={document,navigator:{serviceWorker:{ready:Promise.resolve({showNotification:(...args)=>fallback.push(args)})}},location:{protocol:'https:',host:'hub'},WebSocket:class{close(){}},
  window:{focus:()=>calls.push('focus')},localStorage:{getItem(){},setItem(){}},Date:class extends Date{static now(){return now;}},
  setTimeout(fn,ms){timers.set(++seq,{at:now+ms,fn});return seq;},clearTimeout:id=>timers.delete(id),
  Notification:class{static permission='granted';static async requestPermission(){requests++;return permission;}constructor(title,options){if(fail)throw Error();Object.assign(this,{title,options});notes.push(this);} close(){}},
  cloud:(id,reconnect)=>calls.push(['cloud',id,reconnect]),pc:(id,reconnect)=>calls.push(['pc',id,reconnect]),bottom:()=>calls.push('bottom'),
  settings:tab=>calls.push(tab),request:async()=>({sessions:sessions.map(row=>({...row}))}),noop(){}};
vm.runInNewContext(app.replace('  init();',`apiFetch=request;selectThread=cloud;selectPcSession=pc;scrollBottom=bottom;openSettingsSheet=settings;
  renderThreads=refreshOverview=syncControlsUI=syncPcStatusUI=refreshInbox=handleCompactResult=renderStream=scheduleTurn=refreshSlashDirectory=scheduleDiff=closeSheet=noop;
  Object.assign(globalThis,{state,notifyInbox,applyThreadEvent,connectThreadWs,connectPcSessionWs,fetchPcSessions,bindInbox,bindOverview,settingsContent,inboxContent});`),ctx);
const {state}=ctx,card=()=>stack.children.at(-1),size=()=>stack.children.length;
const click=(el,close=false)=>el.onclick({target:{closest:()=>close?{}:null}});
const finish=(id,status='done',fields={})=>ctx.applyThreadEvent({type:'thread_state',finished_status:status,thread:{id,title:'样例',last_preview:'真实结果',last_msg_id:42,last_duration_ms:12000,last_status:status,...fields}});
const send=(socket,msg)=>socket.onmessage({data:JSON.stringify(msg)});
(async()=>{
  assert.equal(state.uiPrefs.task_popup_notify,true);assert.equal(state.uiPrefs.browser_notify,false);
  finish('cloud');assert.match(card().innerHTML,/任务已完成[\s\S]*耗时 12s[\s\S]*样例[\s\S]*真实结果/);click(card());assert.deepEqual(calls.at(-1),['cloud','cloud',undefined]);assert.equal(size(),0);
  finish('plan','done',{last_preview:'请确认'});assert.match(card().innerHTML,/任务已完成 · 待确认/);tick(7999);assert.equal(size(),1);tick(1);assert.equal(size(),0);
  finish('err','error');assert.match(card().innerHTML,/任务异常中断/);click(card(),true);assert.equal(size(),0);
  finish('stop','cancelled');finish('running','done',{running:true});ctx.applyThreadEvent({type:'thread_state',thread:{id:'compact'},finished_status:'done',compact_result:{}});
  ctx.applyThreadEvent({type:'events_snapshot',threads:[{id:'old',last_status:'done'}]});assert.equal(size(),0);
  state.activeThreadId='both';ctx.connectThreadWs('both');finish('both');await send(state.threadWs,{type:'turn_done',thread_id:'both',message_id:42,status:'done'});assert.equal(size(),1);click(card());assert.equal(calls.at(-1),'bottom');
  state.activeThreadId='mixed';ctx.connectThreadWs('mixed');
  ctx.applyThreadEvent({type:'thread_state',finished_status:'done',thread:{id:'mixed',last_done_at:999}});
  assert.equal(size(),1);const mixedCard=card();
  await send(state.threadWs,{type:'turn_done',thread_id:'mixed',message_id:88,status:'done',thread:{last_done_at:999}});
  assert.equal(size(),1);assert.equal(card(),mixedCard);
  state.activePcSessionId='mixed';const beforeClick=calls.length;click(card());
  assert.deepEqual(calls.slice(beforeClick),[['cloud','mixed',undefined]]);state.activePcSessionId=null;
  finish('no-duration','done',{last_duration_ms:null,last_preview:'  第一行\n  第二行  '});assert.doesNotMatch(card().innerHTML,/<small>/);assert.match(card().innerHTML,/<p>第一行 第二行<\/p>/);click(card(),true);
  finish('long-duration','done',{last_duration_ms:75000});assert.match(card().innerHTML,/<small>耗时 1m 15s<\/small>/);click(card(),true);
  finish('short-duration','done',{last_duration_ms:400});assert.match(card().innerHTML,/<small>耗时 &lt;1s<\/small>/);click(card(),true);
  state.threads.push({id:'implicit',running:true});finish('implicit',null,{running:false,last_status:'failed'});assert.match(card().className,/error/);click(card(),true);
  finish('first');const first=card();for(const id of ['second','third','fourth'])finish(id);assert.equal(size(),3);assert.ok(!stack.children.includes(first));tick(6000);assert.equal(size(),0);
  finish('pause');tick(2000);card().onmouseenter();tick(9000);await card().fire('focusin');card().onmouseleave();tick(6000);await card().fire('focusout',{relatedTarget:null});tick(3999);assert.equal(size(),1);tick(1);assert.equal(size(),0);
  document.hidden=true;document.visibilityState=document.hidden ? "hidden" : "visible";finish('hidden');tick(8000);assert.equal(size(),1);document.hidden=false;document.visibilityState=document.hidden ? "hidden" : "visible";await document.fire('visibilitychange');tick(6000);assert.equal(size(),0);
  state.activePcSessionId='desk';state.pcSessions=[{id:'desk',running:true,last_started_at:123,title:'桌面会话'}];ctx.connectPcSessionWs('desk');sessions=[{id:'desk',running:false,last_preview:'任务结果'}];
  await send(state.pcWs,{type:'turn_done',session_id:'desk',ok:false,error_text:'失败原因'});assert.equal(size(),1);assert.match(card().innerHTML,/任务异常中断[\s\S]*本机 PC[\s\S]*失败原因/);click(card());assert.equal(state.sideScope,'pc');assert.deepEqual(calls.at(-1),['pc','desk',undefined]);
  for(const [id,status,unread] of [['other','done',1],['other-error','error',2],['desk','done',undefined]]){
    state.pcSessions=[{id,running:true,last_started_at:321}];sessions=[{id,last_status:status,last_preview:'列表结束'}];await ctx.fetchPcSessions();
    assert.equal(size(),1);assert.match(card().innerHTML,/列表结束/);assert.equal(state.pcUnreadDone.get(id),unread);click(card(),true);
  }
  state.uiPrefs.task_popup_notify=false;state.uiPrefs.browser_notify=true;state.activeThreadId='focused';finish('focused');assert.equal(size(),0);assert.equal(notes.length,0);
  document.hasFocus=()=>false;finish('focused');assert.equal(notes.length,1);assert.equal(notes[0].options.icon,'/static/apple-touch-icon.png');assert.match(notes[0].options.body,/真实结果 · 耗时 12s/);notes[0].onclick();assert.deepEqual(calls.slice(-2),['focus',['cloud','focused',undefined]]);
  document.hasFocus=()=>true;document.hidden=true;document.visibilityState=document.hidden ? "hidden" : "visible";finish('focused','done',{last_msg_id:43});assert.equal(notes.length,2);fail=true;finish('fallback');await Promise.resolve();assert.equal(fallback.length,1);assert.equal(fallback[0][1].data.id,'fallback');
  state.uiPrefs.browser_notify=false;ctx.bindInbox();ctx.bindOverview();node('settingsPane').dataset.tab='channels';
  const action=(dataset,inbox=false)=>node('sheetBody').fire('click',{target:{closest:selector=>selector==='#inboxPanel button'&&!inbox?null:{dataset}}});
  await action({setting:'browser_notify',value:'true'});assert.equal(requests,1);assert.equal(state.uiPrefs.browser_notify,false);permission='granted';await action({setting:'browser_notify',value:'true'});assert.equal(requests,2);assert.equal(state.uiPrefs.browser_notify,true);
  await action({setting:'task_popup_notify',value:'true'});assert.match(ctx.inboxContent([]),/action="popup" aria-pressed="true"/);await action({inboxAction:'popup'},true);assert.match(ctx.settingsContent('channels'),/role="switch" aria-checked="false"[^>]*data-setting="task_popup_notify" data-value="true"/);
  await action({inboxAction:'notify'},true);assert.equal(state.uiPrefs.browser_notify,false);
  const handlers={},swCalls=[];let clients=[{url:'https://elsewhere.test/'},{url:'https://hub/',focus:()=>swCalls.push('focus'),postMessage:msg=>swCalls.push(JSON.stringify(msg))}];
  vm.runInNewContext(read('static/sw.js'),{URL,self:{location:{origin:'https://hub'},addEventListener:(type,fn)=>handlers[type]=fn,clients:{matchAll:async()=>clients,openWindow:path=>swCalls.push(path)}}});
  async function notificationClick(){let job;handlers.notificationclick({notification:{data:{scope:'pc',id:'desk'},close:()=>swCalls.push('close')},waitUntil:promise=>job=promise});await job;}
  await notificationClick();assert.deepEqual(swCalls,['close','focus',JSON.stringify({type:'tailai_open_task',scope:'pc',id:'desk'})]);clients=[];await notificationClick();assert.equal(swCalls.at(-1),'/');
  console.log('任务完成弹窗、双路事件、系统通知与开关联动通过');
})().catch(error=>{console.error(error);process.exitCode=1;});
