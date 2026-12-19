'use strict';
// 思考点击卡顿源码级回归测试：直接加载 static/src，不依赖静态构建产物。
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.join(__dirname,'..');
const modules=['00_state_markdown','10_shell_threads','20_messages_modes','21_thinking_view','30_usage_analytics',
  '40_settings_history','50_live_sessions','60_composer_commands','70_pty_bootstrap','90_events_init'];
const source="(() => {\n'use strict';\n"+modules.map(name=>fs.readFileSync(path.join(root,'static/src',name+'.js'),'utf8')).join('')+
  `\nreturn {state,mergeLiveMessages,shouldReadDeferredTrace,readTrace,renderCard,updateCard,cards,
    toggleTraceItemDom,worklogRenderMd,buildTurnSegments,ensureStageMetrics,thinkTranslationKey,getThinkingDisplayMode,handleChatStreamClick,
    computeThinkingViewState,thinkingViewState,thinkingSummary,extractInlineThink,streamCardMeta,updateStreamingThinkingSlot,computeActiveContextStats,runText,
    effectiveStreamBody,collectQuestionBriefCommentaries};})();`;
const prefsKey='tailai_ui_prefs_v1';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
let checks=0;
function ok(value,label){assert.ok(value,label);checks++;}
function equal(actual,expected,label){assert.equal(actual,expected,label);checks++;}
function deep(actual,expected,label){assert.deepEqual(actual,expected,label);checks++;}
class El{
  constructor(tag='div',cls=''){
    this.nodeName=tag.toUpperCase();this.nodeType=1;this.nodeValue=null;this.childNodes=[];this.childElementCount=0;
    this.attributes=[];this.dataset={};this.style={setProperty(){}};this.innerHTML='';this.textContent='';
    this.className=cls;this.classList={
      contains:value=>this.className.split(/\s+/).includes(value),
      add:(...values)=>{const names=new Set(this.className.split(/\s+/).filter(Boolean));for(const value of values)names.add(value);this.className=[...names].join(' ');},
      remove:(...values)=>{const removed=new Set(values);this.className=this.className.split(/\s+/).filter(value=>value&&!removed.has(value)).join(' ');},
      toggle:(value,force)=>{const has=this.classList.contains(value),on=force===undefined?!has:Boolean(force);if(on)this.classList.add(value);else this.classList.remove(value);return on;},
    };
    this.content={childNodes:[],firstElementChild:null};this.open=false;this.parentElement=null;
  }
  get lastChild(){ return this.childNodes.at(-1) || null; }
  get firstChild(){ return this.childNodes[0] || null; }
  get nextElementSibling(){const siblings=this.parentElement?.childNodes||[],index=siblings.indexOf(this);return siblings[index+1]||null;}
  append(...nodes){for(const node of nodes){const items=node&&node.nodeType===undefined&&Array.isArray(node.childNodes)?[...node.childNodes]:[node];for(const item of items){item.parentElement=this;this.childNodes.push(item);}}this.childElementCount=this.childNodes.length;}
  insertBefore(node,ref){const items=node&&node.nodeType===undefined&&Array.isArray(node.childNodes)?[...node.childNodes]:[node];for(const item of items){item.parentElement=this;const index=this.childNodes.indexOf(ref);if(index<0)this.childNodes.push(item);else this.childNodes.splice(index,0,item);}this.childElementCount=this.childNodes.length;return node;}
  replaceChildren(...nodes){this.childNodes=[];this.childElementCount=0;this.append(...nodes);}
  remove(){if(this.parentElement){this.parentElement.childNodes=this.parentElement.childNodes.filter(node=>node!==this);this.parentElement.childElementCount=this.parentElement.childNodes.length;}}
  setAttribute(name,value){this.attributes=this.attributes.filter(attr=>attr.name!==name);this.attributes.push({name,value:String(value)});if(name==='class')this.className=String(value);if(name==='open')this.open=true;}
  getAttribute(name){return this.attributes.find(attr=>attr.name===name)?.value??null;}
  hasAttribute(name){return this.attributes.some(attr=>attr.name===name);}
  removeAttribute(name){this.attributes=this.attributes.filter(attr=>attr.name!==name);if(name==='open')this.open=false;}
  addEventListener(type,fn){(this.listeners||(this.listeners={}))[type]=fn;}
  matchesSingle(sel) {
    let s = sel.trim().replace(/^:scope\s*>\s*/, '');
    const attrs = [...s.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)];
    s = s.replace(/\[[^\]]+\]/g, '');
    const [tag, ...classes] = s.split('.');
    if (tag && this.nodeName !== tag.toUpperCase()) return false;
    if (classes.some(c => c && !this.classList.contains(c))) return false;
    for (const [, attr, val] of attrs) {
      const camel = attr.startsWith('data-') ? attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase()) : '';
      const has = this.hasAttribute(attr) || (camel && this.dataset[camel] !== undefined);
      if (!has) return false;
      if (val !== undefined) {
        const actual = this.hasAttribute(attr) ? this.getAttribute(attr) : String(this.dataset[camel]);
        if (actual !== val) return false;
      }
    }
    return true;
  }
  matches(selector) {
    return selector.split(',').some(raw => {
      const trimmed = raw.trim().replace(/^:scope\s*>\s*/, '');
      if (trimmed.includes('>')) {
        const [parentSel, childSel] = trimmed.split('>').map(x => x.trim());
        return this.matchesSingle(childSel) && Boolean(this.parentElement?.matchesSingle(parentSel));
      }
      return this.matchesSingle(trimmed);
    });
  }
  isEqualNode(){return false;}
  querySelectorAll(selector){
    const found=[];
    const walk=node=>{for(const child of node.childNodes){if(child.matches?.(selector))found.push(child);walk(child);}};
    walk(this);return found;
  }
  querySelector(selector){
    if(selector===':scope > summary')return this.childNodes.find(node=>node.nodeName==='SUMMARY')||null;
    const scoped=/^:scope\s*>\s*(.+)$/.exec(selector);
    if(scoped)return this.childNodes.find(node=>node.matches?.(scoped[1]))||null;
    return this.querySelectorAll(selector)[0]||null;
  }
  replaceWith(){}
  getBoundingClientRect(){return {top:0,bottom:0};}
  closest(selector){let node=this;while(node){if(node.matches(selector))return node;node=node.parentElement;}return null;}
}
function lightElement(){const node=new El();node.content={childNodes:[],firstElementChild:null};return node;}
function storage(){const map=new Map();return {getItem:key=>map.get(key)||null,setItem:(key,value)=>map.set(key,String(value))};}
function boot(remote={}){
  const calls=[],stream=new El('section'),elements=new Map([['chatStream',stream],['chatScroll',new El('div')]]);
  for(const id of ['sheetBody','sheetOverlay'])elements.set(id,new El('div'));
  const ctx={window:{getSelection:()=>null},navigator:{},Node:{ELEMENT_NODE:1,TEXT_NODE:3},localStorage:storage(),innerWidth:1280,innerHeight:800,
    mdCalls:[],__renderMd:(text,key)=>{ctx.mdCalls.push({text,key});return `<p>${String(text).replace(/[<&]/g,'')}</p>`;},
    location:{protocol:'https:',host:'example.test'},console,setTimeout,clearTimeout,performance:{now:()=>0},
    document:{hidden:false,documentElement:{dataset:{},style:{setProperty(){}},getAttribute:()=>null},
      body:new El('body'),getElementById:id=>elements.get(id)||lightElement(),querySelector:()=>null,querySelectorAll:()=>[],
      createElement:tag=>{
        if(tag!=='template')return new El(tag);
        const node=new El(tag);let html='';
        Object.defineProperty(node,'innerHTML',{get:()=>html,set:value=>{
          html=value;node.content.childNodes=[];node.content.firstElementChild=null;
          let root=new El(value.includes('<article ')?'article':'div');
          if(value.includes('worklog-body')){
            const body=new El('div','worklog-body');body.innerHTML=value;
            if(/^<details\b/.test(value)){
              root=new El('details');
              const attrs=/^<details\s+([^>]*)>/.exec(value)?.[1]||'';
              for(const [,name,val] of attrs.matchAll(/([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g))root.setAttribute(name,val??'');
              const summary=new El('summary');root.append(summary);
            }
            root.append(body);
          }
          else if(value.includes('<article ')){const prose=new El('div');prose.setAttribute('data-prose-idx','0');prose.innerHTML='<p>最终正文</p>';root.append(prose);}
          node.content.childNodes=[root];node.content.firstElementChild=root;
        }});return node;
      },
      createTextNode:data=>{const node=new El('#text');node.nodeType=3;node.nodeName='#text';node.data=String(data??'');node.nodeValue=node.data;node.length=node.data.length;node.appendData=text=>{node.data+=String(text??'');node.nodeValue=node.data;node.length=node.data.length;};node.replaceData=(start,count,text)=>{node.data=node.data.slice(0,start)+String(text??'')+node.data.slice(start+count);node.nodeValue=node.data;node.length=node.data.length;};return node;},
    },
    __apiFetch:async(url,options={})=>{calls.push({url,body:options.body?JSON.parse(options.body):null});
      if(url.endsWith('/trace'))return remote;
      if(url.endsWith('/translate-thinking'))return {ok:true,translated:'中文思考译文'};
      return {ok:true,ui_prefs:{}};},
  };
  const patch="apiFetch=__apiFetch;showToast=(message)=>{throw Error(message)};renderMarkdown=(text,key)=>__renderMd(text,key);enhanceRichContent=()=>{};";
  const runtime=vm.runInNewContext(source.replace('  init();','').replaceAll('renderStream();','if (typeof __renderStream === "function") __renderStream();').replace("'use strict';","'use strict';"+patch),ctx);
  Object.assign(ctx,runtime);ctx.calls=calls;ctx.stream=stream;ctx.elements=elements;
  return ctx;
}
function msg(overrides={}){return {id:7,role:'assistant',engine:'codex',model:'test',status:'streaming',content:'',thinking:'',tool_events:[],...overrides};}
function full(overrides={}){return msg({thinking:'**检查接口**\nFirst thought.',content:'',status:'streaming',
  stage_metrics:{thinking_ms:2500,phases:{thinking:{duration_ms:2500}},trace_stream:[{kind:'thinking',text:'**检查接口**\nFirst thought.',ts_ms:10}]},
  tool_events:[{id:'t1',title:'Shell',status:'done',detail:'pwd',output:'/workspace'}],...overrides});}
function slim(overrides={}){return msg({status:'done',content:'完成',thinking:'',trace_deferred:true,has_thinking:true,thinking_chars:120,
  stage_metrics:{thinking_ms:2500,total_tokens:20},...overrides});}
function worklogDom(runtime,message,tkey){
  const card=new El('article');card.dataset.msgIdx='0';card.setAttribute('data-msg-idx','0');
  const det=new El('details','trace-item is-thinking is-worklog codex-worklog');det.setAttribute('data-trace-key',tkey);det.open=true;
  const summary=new El('summary');const body=new El('div','worklog-body');det.append(summary,body);card.append(det);return {card,det,summary,body};
}
async function main(){
  // 1. 两种引擎在 agyOnly 路径下均保留内存轨迹，服务端标量仍为权威。
  for(const engine of ['codex','agy']){
    const runtime=boot(),memory=full({engine}),slimDone=slim({engine});
    const merged=runtime.mergeLiveMessages([slimDone],[memory],true)[0];
    equal(merged.trace_deferred,false,engine+' slim 完成帧不得继续延迟');
    equal(merged.thinking,memory.thinking,engine+' 保留内存思考原文');
    equal(merged.tool_events,memory.tool_events,engine+' 保留内存工具引用');
    equal(merged.stage_metrics.trace_stream,memory.stage_metrics.trace_stream,engine+' 保留内存延迟轨迹');
    equal(merged.stage_metrics.total_tokens,20,engine+' 服务端最新标量覆盖');
    equal(merged.stage_metrics.phases,memory.stage_metrics.phases,engine+' 保留 phases');
    equal(runtime.shouldReadDeferredTrace(merged,0),false,engine+' 完整内存轨迹不触发 /trace');
  }
  // 2. 两类截断都先展示内存内容，同时后台仅升级一次，且不闪回加载态。
  for(const truncated of ['truncated','output_truncated']){
    const remote=boot({thinking:'**完整远端思考**\nFull upgraded reasoning.',tool_events:[{id:'t1',title:'Shell',status:'done',output:'完整输出'}],
      stage_metrics:{thinking_ms:2500,trace_stream:[{kind:'thinking',text:'**完整远端思考**\nFull upgraded reasoning.'}]}});
    remote.state.activeThreadId='thread';remote.state.uiPrefs.thinking_display='expanded';
    const memory=full({stage_metrics:{thinking_ms:2500,phases:{thinking:{duration_ms:2500}},trace_stream:[{kind:'thinking',text:'**检查接口**\nFirst thought.',[truncated]:true}]},
      tool_events:[{id:'t1',title:'Shell',status:'done',output:'截断输出',[truncated]:true}]});
    const merged=remote.mergeLiveMessages([slim({engine:memory.engine})],[memory],true)[0];
    equal(merged.trace_deferred,false,'截断合并后立即解除延迟');
    equal(merged._traceNeedsFullUpgrade,true,'截断必须等待后台升级全文');
    const immediate=remote.renderCard(merged,0);
    ok(immediate.includes('First thought.'),'升级前立即显示内存轨迹');
    ok(!immediate.includes('正在读取明细…'),'升级前不得显示永久加载态');
    equal(remote.shouldReadDeferredTrace(merged,0),true,'截断消息应后台升级');
    await remote.readTrace(merged);await tick();
    equal(merged._traceNeedsFullUpgrade,false,'升级完成清除标记');
    equal(remote.calls.filter(call=>call.url.endsWith('/trace')).length,1,'仅触发一次 trace 升级');
    equal(remote.shouldReadDeferredTrace(merged,0),false,'升级后不重复读取');
  }
  // 3. 非延迟完成消息严格保持服务端引用契约。
  const refs=boot(),doneMsg=msg({id:8,status:'done',content:'完成'}),stale=msg({id:8,status:'streaming',content:'旧流帧'});
  equal(refs.mergeLiveMessages([doneMsg],[stale],true)[0],doneMsg,'非 trace_deferred 完成帧引用严格相等');
  // 4. 显式展开态覆盖 :think_1，且不受末尾三条与显示模式限制。
  const explicit=boot();explicit.state.activeThreadId='thread';explicit.state.uiPrefs.thinking_display='auto';
  explicit.state.messages=Array.from({length:6},(_,id)=>msg({id,status:'done',trace_deferred:true}));
  explicit.state.traceOpenOverrides.set('thread_0:think_1',true);
  equal(explicit.shouldReadDeferredTrace(explicit.state.messages[0],0),true,':think_1 显式展开必须读取');
  equal(explicit.shouldReadDeferredTrace(explicit.state.messages[1],1),false,'无关旧消息不得读取');
  explicit.state.traceOpenOverrides.clear();explicit.state.messages[0]._traceNeedsFullUpgrade=true;
  equal(explicit.shouldReadDeferredTrace(explicit.state.messages[0],0),false,'自动模式且未显式展开时不升级');
  explicit.state.traceOpenOverrides.set('thread_0:report',true);
  equal(explicit.shouldReadDeferredTrace(explicit.state.messages[0],0),true,'报告展开也视为显式轨迹展开');
  // 5. 工作日志缓存随文本增长更新，原文未变时零重复解析。
  const cache=boot();cache.state.activeThreadId='thread-a';
  const first=cache.worklogRenderMd('第一帧','think_7_0_0');cache.mdCalls=[];
  equal(cache.worklogRenderMd('第一帧','think_7_0_0'),first,'相同原文命中缓存');equal(cache.mdCalls.length,0,'缓存命中不得调用 Markdown');
  const grown=cache.worklogRenderMd('第一帧已增长','think_7_0_0');ok(grown.includes('已增长'),'流式增长必须更新');equal(cache.mdCalls.length,1,'新原文只解析一次');
  cache.state.activeThreadId='thread-b';cache.mdCalls=[];
  ok(cache.worklogRenderMd('第一帧','think_7_0_0').includes('第一帧'),'跨会话同 ID 不串缓存');equal(cache.mdCalls.length,1,'跨会话必须重新解析');
  // 6. 真实树桩：展开、收起、再展开，正文与工作日志均零重复 Markdown。
  const tree=boot();tree.state.activeThreadId='thread';tree.state.messages=[full({status:'done',content:'最终正文'})];
  const message=tree.state.messages[0],tkey='thread_7:think',dom=worklogDom(tree,message,tkey);
  equal(tree.toggleTraceItemDom(dom.det,message,0,tkey,true),true,'展开走局部 DOM 快路径');
  const renderedSubtree=dom.det.childNodes[1];
  const renderedWorklog=dom.det.querySelector('.worklog-body');
  ok(renderedSubtree&&renderedWorklog,'首次展开挂载真实工作日志子树');
  const renderedHtml=renderedWorklog.innerHTML,firstMdCount=tree.mdCalls.length;
  ok(firstMdCount>=1,'首次展开生成工作日志 Markdown');
  equal(tree.toggleTraceItemDom(dom.det,message,0,tkey,false),true,'收起走局部 DOM 快路径');
  equal(dom.det.open,false,'收起立即生效');equal(dom.det.childNodes[1],renderedSubtree,'收起不得销毁正文子树');
  tree.mdCalls=[];equal(tree.toggleTraceItemDom(dom.det,message,0,tkey,true),true,'二次展开复用 DOM');
  equal(tree.mdCalls.length,0,'二次展开工作日志零重复 Markdown');
  equal(dom.det.childNodes[1],renderedSubtree,'二次展开正文节点原样保留');equal(dom.det.querySelector('.worklog-body').innerHTML,renderedHtml,'二次展开正文不变');
  // updateCard 的未变正文只渲染一次，强制失效卡片签名也不重复解析正文。
  tree.cards.set(message.id,{node:dom.card,sig:null,index:0,cardMode:tree.state.permissionMode,thinkingDisplay:tree.getThinkingDisplayMode(),last:true,status:'done',renderedBody:'最终正文',proseHtml:'<p>最终正文</p>'});
  const prose=new El('div');prose.setAttribute('data-prose-idx','0');prose.innerHTML='<p>最终正文</p>';dom.card.append(prose);
  tree.mdCalls=[];tree.updateCard(message,0);equal(tree.mdCalls.filter(call=>call.key===message.id).length,0,'未变正文不得重复 renderMarkdown');
  // 7. 真实点击处理器：纯 slim 与插话后的 :think_1 均触发读取，英文思考自动补译。
  const remote={thinking:'Remote English reasoning step two.',tool_events:[],stage_metrics:{trace_stream:[{kind:'thinking',text:'Remote English reasoning step two.'}]}};
  const slimClick=boot(remote);
  slimClick.state.activeThreadId='thread';slimClick.state.uiPrefs.auto_translate_thinking=true;slimClick.state.uiPrefs.thinking_display='auto';
  const slimMsg=msg({status:'done',content:'完成',trace_deferred:true,thinking:'',has_thinking:true,thinking_chars:120});
  slimClick.state.messages=[slimMsg];
  const slimDom=worklogDom(slimClick,slimMsg,'thread_7:think');slimDom.det.open=false;
  slimClick.handleChatStreamClick({target:slimDom.summary,preventDefault(){}});await tick();
  equal(slimMsg._traceReadRequested,true,'点击纯 slim 思考必须请求 trace');
  equal(slimClick.calls.filter(call=>call.url.endsWith('/trace')).length,1,'纯 slim 点击只读取一次');
  ok(slimClick.calls.some(call=>call.url.endsWith('/translate-thinking')),'纯 slim 拉回英文思考后自动补译');
  equal(slimDom.det.open,true,'纯 slim 局部点击后保持展开');

  const click=boot(remote);
  click.state.activeThreadId='thread';click.state.uiPrefs.auto_translate_thinking=true;click.state.uiPrefs.thinking_display='auto';
  const segmented=msg({status:'done',content:'完成',thinking:'',trace_deferred:false,has_thinking:true,thinking_chars:120,_traceNeedsFullUpgrade:true,
    instructions:[{id:'i1',text:'补充要求',status:'accepted',ts_ms:50}],
    stage_metrics:{trace_stream:[{kind:'thinking',text:'First English thought.',ts_ms:10,truncated:true},
      {kind:'steer',instruction_id:'i1',ts_ms:50},{kind:'thinking',text:'Second English thought.',ts_ms:80}]}});
  click.state.messages=[segmented];
  const clicked=worklogDom(click,segmented,'thread_7:think_1');clicked.det.open=false;
  click.handleChatStreamClick({target:clicked.summary,preventDefault(){}});await tick();
  equal(segmented._traceReadRequested,true,'点击 :think_1 必须请求 trace');
  equal(click.calls.filter(call=>call.url.endsWith('/trace')).length,1,'点击插话分段只读取一次');
  ok(click.calls.some(call=>call.url.endsWith('/translate-thinking')),':think_1 必须触发自动翻译');
  equal(clicked.det.open,true,'局部点击后保持展开');

  // 8. 待回答态优先于工具/思考阶段：自动收起、暂停文案、快速签名与底栏/侧栏同步。
  const awaiting=boot();
  awaiting.state.activeThreadId='thread';
  awaiting.state.activeThread={id:'thread',awaiting_input:false,pending_question:null};
  awaiting.state.uiPrefs.thinking_display='auto';
  const awaitingMsg=full();awaiting.state.messages=[awaitingMsg];
  const awaitingParsed=awaiting.extractInlineThink(awaitingMsg.content,awaitingMsg.thinking);
  const beforeAwaitingSig=awaiting.streamCardMeta(awaitingMsg,awaitingParsed,true,0).thinkSig;
  const awaitingViewOpen=()=>awaiting.computeThinkingViewState(awaitingMsg,awaiting.ensureStageMetrics(awaitingMsg),awaitingParsed.content,{segIndex:0,final:true}).open;
  equal(awaitingViewOpen(),true,'待回答前自动模式保持展开');
  awaiting.state.activeThread.awaiting_input=true;
  const afterAwaitingSig=awaiting.streamCardMeta(awaitingMsg,awaitingParsed,true,0).thinkSig;
  ok(afterAwaitingSig!==beforeAwaitingSig,'awaiting_input 必须进入 thinkSig 触发局部刷新');
  equal(awaitingViewOpen(),false,'待回答时 auto 自动收起思考');
  const awaitingSummary=awaiting.thinkingSummary(awaitingMsg,awaiting.ensureStageMetrics(awaitingMsg),awaitingParsed);
  ok(awaitingSummary.includes('已暂停思考 · 等待你回答'),'待回答摘要显示暂停提示');
  ok(awaitingSummary.includes('thinking-dot is-awaiting'),'待回答摘要使用静态暖色点');
  ok(!awaitingSummary.includes('正在思考')&&!awaitingSummary.includes('正在执行工具'),'待回答不得误报思考或工具执行');
  const awaitingHtml=awaiting.renderCard(awaitingMsg,0);
  ok(/<details class="trace-item is-thinking[^>]*data-trace-key="[^"]+"(?![^>]* open)/.test(awaitingHtml),'待回答整卡渲染思考默认收起');
  equal(awaiting.computeActiveContextStats().liveMsg.phaseKey,'awaiting','底栏阶段 key 为待回答');
  equal(awaiting.computeActiveContextStats().liveMsg.phase,'待回答','底栏阶段文案为待回答');
  awaiting.state.liveProgress.set('thread',{phase:'thinking',startedAtMs:Date.now(),tokens:0});
  ok(awaiting.runText('thread',Date.now()).startsWith('待回答 · '),'侧栏运行时钟优先显示待回答');
  ok(!awaiting.runText('thread',Date.now()).includes('思考中'),'侧栏待回答不得显示思考中');
  awaiting.state.activeThread.awaiting_input=false;
  awaiting.state.activeThread.pending_question={message_id:awaitingMsg.id};
  ok(awaitingViewOpen(),'pending_question 强制展开思考框');
  const pendingSummary=awaiting.thinkingSummary(awaitingMsg,awaiting.ensureStageMetrics(awaitingMsg),awaitingParsed);
  ok(pendingSummary.includes('待你回答 · 1 题'),'pending_question 摘要显示待你回答');
  ok(pendingSummary.includes('thinking-dot is-awaiting'),'pending_question 摘要使用静态暖色点');
  const afterPendingSig=awaiting.streamCardMeta(awaitingMsg,awaitingParsed,true,0).thinkSig;
  ok(afterPendingSig!==afterAwaitingSig,'pending_question 必须进入 thinkSig 触发局部刷新');
  const pendingHtml=awaiting.renderCard(awaitingMsg,0);
  ok(/<details class="trace-item is-thinking[^>]*data-trace-key="[^"]+"[^>]* open>/.test(pendingHtml),'待回答整卡强制展开思考框');
  ok(pendingHtml.includes('is-awaiting-question'),'待回答思考框带锁定类');
  ok(pendingHtml.includes('inline-question-card is-pending'),'待回答提问卡片在思考框内原位渲染');
  awaiting.state.activeThread.pending_question=null;
  equal(awaiting.streamCardMeta(awaitingMsg,awaitingParsed,true,0).thinkSig,beforeAwaitingSig,'解除待回答后签名恢复');

  // 9. hidden 模式流式与完成消息均有入口；委托点击原地展开，再点 summary 收起并恢复入口。
  function hiddenDom(runtime,message,triggerClass){
    const tkey=`thread_${message.id}:think`;
    const dom=worklogDom(runtime,message,tkey);dom.det.open=false;
    const feed=new El('div','worklog-compact-feed');
    const trigger=new El('button',triggerClass);trigger.type='button';
    trigger.setAttribute('data-open-trace-key',tkey);trigger.dataset.openTraceKey=tkey;
    feed.append(trigger);dom.card.append(feed);
    return {...dom,feed,trigger,tkey};
  }
  for(const status of ['streaming','done']){
    const hidden=boot();hidden.state.activeThreadId='thread';hidden.state.uiPrefs.thinking_display='hidden';
    const hiddenMsg=full({status,content:status==='done'?'最终正文':''});hidden.state.messages=[hiddenMsg];
    const hiddenHtml=hidden.renderCard(hiddenMsg,0);
    const triggerClass='worklog-hidden-think-toggle';
    ok(hiddenHtml.includes('data-open-trace-key="thread_7:think"'),status+' hidden 渲染思考展开入口');
    ok(hiddenHtml.includes(triggerClass),status+' hidden 使用可点击入口类名');
    ok(!/<details class="trace-item is-thinking[^>]*is-user-opened/.test(hiddenHtml),status+' 未手动展开时不覆盖隐藏规则');
    const dom=hiddenDom(hidden,hiddenMsg,triggerClass);
    hidden.handleChatStreamClick({target:dom.trigger,preventDefault(){}});
    equal(dom.det.open,true,status+' 点击入口立即展开');
    ok(dom.det.classList.contains('is-user-opened'),status+' 点击入口添加 is-user-opened');
    ok(dom.det.querySelector('.worklog-body'),status+' 展开后挂载思考正文');
    equal(dom.trigger.hidden,true,status+' 展开后隐藏入口触发器');
    hidden.handleChatStreamClick({target:dom.summary,preventDefault(){}});
    equal(dom.det.open,false,status+' 再点 summary 立即收起');
    ok(!dom.det.classList.contains('is-user-opened'),status+' 收起移除 is-user-opened');
    equal(dom.trigger.hidden,false,status+' 收起恢复入口触发器');
    equal(hidden.state.traceOpenOverrides.get(dom.tkey),false,status+' 收起写回显式覆盖');
  }
  const phaseHidden=boot();phaseHidden.state.activeThreadId='thread';phaseHidden.state.uiPrefs.thinking_display='hidden';
  const phaseHiddenMsg=msg({thinking:'仅有思考内容'});phaseHidden.state.messages=[phaseHiddenMsg];
  const phaseHiddenHtml=phaseHidden.renderCard(phaseHiddenMsg,0);
  ok(phaseHiddenHtml.includes('worklog-compact-item is-phase is-think-trigger'),'hidden 流式无工具行时保留 phase 可点击入口');
  ok(phaseHiddenHtml.includes('data-open-trace-key="thread_7:think"'),'hidden phase 入口绑定正确 trace key');
  const deferredHidden=boot();deferredHidden.state.activeThreadId='thread';deferredHidden.state.uiPrefs.thinking_display='hidden';
  const deferredHiddenMsg=slim();deferredHidden.state.messages=[deferredHiddenMsg];
  ok(deferredHidden.renderCard(deferredHiddenMsg,0).includes('data-open-trace-key="thread_7:think"'),'hidden 延迟历史思考也提供展开入口');

  // 10. auto / awaiting 收起后手动点开，并在后续流式槽位刷新中持续保持展开；新契约不再有旧自动折叠中间态。
  for(const awaitingInput of [false,true]){
    const persistent=boot();persistent.state.activeThreadId='thread';
    persistent.state.activeThread={id:'thread',awaiting_input:awaitingInput,pending_question:null};
    persistent.state.uiPrefs.thinking_display='auto';persistent.state.messages=[full()];
    const current=persistent.state.messages[0],parsed=persistent.extractInlineThink(current.content,current.thinking);
    const dom=worklogDom(persistent,current,'thread_7:think');dom.det.open=false;
    persistent.handleChatStreamClick({target:dom.summary,preventDefault(){}});
    equal(dom.det.open,true,(awaitingInput?'待回答':'流式')+'收起后点击 summary 立即展开');
    ok(!dom.det.classList.contains('is-auto-folding')&&!dom.det.classList.contains('is-live-viewport'),'点击不引入旧折叠/内滚视窗类');
    current.thinking+='\n后续流式帧继续增长。';current.stage_metrics.trace_stream[0].text=current.thinking;
    persistent.updateStreamingThinkingSlot(dom.card,current,persistent.extractInlineThink(current.content,current.thinking));
    equal(dom.det.open,true,(awaitingInput?'待回答':'流式')+'首次刷新保持展开');
    persistent.updateStreamingThinkingSlot(dom.card,current,persistent.extractInlineThink(current.content,current.thinking));
    equal(dom.det.open,true,(awaitingInput?'待回答':'流式')+'后续刷新仍保持展开');
    ok(dom.det.classList.contains('is-user-opened'),'刷新后保留用户展开类');
  }

  // 11. 待回答态受理：提问前说明留在思考框原时间位，待回答表单卡片在思考框内原位展示，框外正文不重复。
  const briefText='建议选择方案 A：改动范围更小，可以先验证主流程；方案 B 更适合后续长期扩展。';
  const occurrences=(text,needle)=>text.split(needle).length-1;
  const formalProse=html=>{const match=/<div class="md-prose" data-prose-idx="\d+">([\s\S]*?)<\/div>/.exec(html);return match?.[1]||'';};
  const formalProseText=html=>formalProse(html).replace(/<[^>]*>/g,'').trim();
  const thinkingHtml=html=>html.slice(0,html.indexOf('<div class="md-prose" data-prose-idx='));
  function briefMessage(overrides={}){
    return full({content:'',tool_events:[{id:'q1',title:'ask_question',status:'running'}],
      stage_metrics:{thinking_ms:2500,trace_stream:[
        {id:'th1',kind:'thinking',text:'**检查接口**\nFirst thought.',ts_ms:10},
        {id:'c1',kind:'commentary',text:briefText,ts_ms:20},
        {id:'q1',kind:'tool',tool_id:'q1',ts_ms:30}]},...overrides});
  }
  for(const mode of ['auto','compact','hidden','expanded']){
    const runtime=boot();runtime.state.activeThreadId='thread';
    runtime.state.activeThread={id:'thread',awaiting_input:true,pending_question:null};
    runtime.state.uiPrefs.thinking_display=mode;
    const message=briefMessage();runtime.state.messages=[message];
    runtime.state.activeThread.pending_question={id:'p1',message_id:message.id,title:'请选择发布方案',questions:[{id:'q1',question:'选择发布策略',options:[{label:'稳定方案',recommended:true},{label:'灰度方案'}]}]};
    const html=runtime.renderCard(message,0),prose=formalProse(html),thought=thinkingHtml(html);
    equal(formalProseText(html),'',mode+' 待回答判断内容不得提升到框外正文');
    equal(occurrences(html,briefText),1,mode+' 提问前说明全卡只展示一次');
    ok(thought.includes(briefText),mode+' 提问前说明保留在思考框原时间位');
    ok(html.includes('inline-question-card is-pending'),mode+' 待回答提问卡片在思考框内原位渲染');
    ok(html.includes('is-awaiting-question'),mode+' 待回答思考框带强制展开锁定类');
    ok(/<details class="trace-item is-thinking[^>]*data-trace-key="[^"]+"[^>]* open>/.test(html),mode+' 待回答思考框强制展开');
    ok(html.includes('待你回答 · 1 题'),mode+' 待回答摘要显示待你回答');
    equal(prose.includes(briefText),false,mode+' 框外正文不重复提问前说明');
  }
  // 归档重复残留也不得把提问前说明提升到框外，仍只在思考框原时间位展示一次。
  const archivedResidue=briefText.slice(0,18);
  for(const mode of ['expanded','compact','hidden','auto']){
    const runtime=boot();runtime.state.activeThreadId='thread';
    runtime.state.activeThread={id:'thread',awaiting_input:true,pending_question:null};
    runtime.state.uiPrefs.thinking_display=mode;
    const message=briefMessage({content:archivedResidue});runtime.state.messages=[message];
    runtime.state.activeThread.pending_question={id:'p1',message_id:message.id,title:'请选择发布方案',questions:[{id:'q1',question:'选择发布策略',options:[{label:'稳定方案',recommended:true},{label:'灰度方案'}]}]};
    const html=runtime.renderCard(message,0),thought=thinkingHtml(html);
    equal(formalProseText(html),'',mode+' 归档残留场景正文不滞留提问前说明');
    equal(occurrences(html,briefText),1,mode+' 归档残留场景提问前说明全卡仅一次');
    ok(thought.includes(briefText),mode+' 归档残留场景思考区保留提问前说明');
    ok(html.includes('inline-question-card is-pending'),mode+' 归档残留场景原位展示待回答卡片');
  }
  // 普通工具打断后，旧阶段汇报绝不能提升为正式正文。
  const interrupted=boot();interrupted.state.activeThreadId='thread';
  interrupted.state.activeThread={id:'thread',awaiting_input:true,pending_question:null};
  interrupted.state.uiPrefs.thinking_display='expanded';
  const interruptedMsg=briefMessage({tool_events:[{id:'r1',title:'read_file',status:'done'},{id:'q1',title:'ask_question',status:'running'}],
    stage_metrics:{trace_stream:[{kind:'commentary',text:'我先读一下 README',ts_ms:1},{kind:'tool',tool_id:'r1',ts_ms:2},
      {kind:'thinking',text:'读完后再确认选项',ts_ms:3},{kind:'tool',tool_id:'q1',ts_ms:4}]}});
  interrupted.state.messages=[interruptedMsg];
  interrupted.state.activeThread.pending_question={id:'p1',message_id:interruptedMsg.id,title:'请选择发布方案',questions:[{id:'q1',question:'选择发布策略'}]};
  const interruptedHtml=interrupted.renderCard(interruptedMsg,0);
  equal(formalProse(interruptedHtml).replace(/<[^>]*>/g,'').trim(),'','普通工具打断时不提升旧 commentary');
  ok(thinkingHtml(interruptedHtml).includes('我先读一下 README'),'负向用例旧 commentary 仍留在思考区');
  // 解除待回答且提问工具完成后，正文立即清除旧判断内容，展开思考区可恢复查看。
  const restored=boot();restored.state.activeThreadId='thread';
  restored.state.activeThread={id:'thread',awaiting_input:true,pending_question:null};
  restored.state.uiPrefs.thinking_display='expanded';
  const restoredMsg=briefMessage();restored.state.messages=[restoredMsg];
  restored.state.activeThread.pending_question={id:'p1',message_id:restoredMsg.id,title:'请选择发布方案',questions:[{id:'q1',question:'选择发布策略'}]};
  ok(formalProseText(restored.renderCard(restoredMsg,0))===''&&thinkingHtml(restored.renderCard(restoredMsg,0)).includes(briefText),'恢复用例初始状态提问前说明只留在思考框');
  restored.state.activeThread.awaiting_input=false;restored.state.activeThread.pending_question=null;restoredMsg.tool_events[0].status='done';
  const restoredHtml=restored.renderCard(restoredMsg,0);
  equal(formalProseText(restoredHtml),'','解除待回答后正文不滞留旧 commentary');
  ok(thinkingHtml(restoredHtml).includes(briefText),'解除待回答后原 commentary 在思考区仍可见');
  // 原始正文非空也不能压过待回答摘要；提问工具运行态独立触发思考槽刷新。
  const rawAwaiting=boot();rawAwaiting.state.activeThreadId='thread';
  rawAwaiting.state.activeThread={id:'thread',awaiting_input:true,pending_question:null};
  rawAwaiting.state.uiPrefs.thinking_display='auto';
  const rawMsg=briefMessage({content:'引擎保留的原始正文'});rawAwaiting.state.messages=[rawMsg];
  const rawParsed=rawAwaiting.extractInlineThink(rawMsg.content,rawMsg.thinking);
  ok(rawAwaiting.thinkingSummary(rawMsg,rawAwaiting.ensureStageMetrics(rawMsg),rawParsed,{msgIndex:0}).includes('已暂停思考 · 等待你回答'),'原始正文非空时仍优先显示待回答摘要');
  rawAwaiting.state.activeThread.awaiting_input=false;
  const runningSig=rawAwaiting.streamCardMeta(rawMsg,rawParsed,true,0).thinkSig;
  rawMsg.tool_events[0].status='done';
  ok(rawAwaiting.streamCardMeta(rawMsg,rawParsed,true,0).thinkSig!==runningSig,'提问工具 running/done 变化必须触发思考槽刷新');

  // 13. 提问确认后流式执行期与终态回放：question_brief 主气泡顶部保留 + 工具过程折叠去重。
  const finalSummary='已完成方案改造并验证主流程。';
  const stageReport='我先确认一下目录结构再继续';
  // 构造确认后普通工具执行中的消息：带 question_brief 标记的确认前说明 + 普通阶段汇报 + 普通工具。
  function flaggedBriefMessage(overrides={}){
    return full({content:'',tool_events:[
        {id:'q1',title:'ask_question',status:'done'},
        {id:'r1',title:'Shell',status:'running',detail:'ls',output:''}],
      stage_metrics:{thinking_ms:2500,trace_stream:[
        {id:'th1',kind:'thinking',text:'**检查接口**\nFirst thought.',ts_ms:10},
        {id:'c1',kind:'commentary',text:briefText,question_brief:true,ts_ms:20},
        {id:'q1',kind:'tool',tool_id:'q1',ts_ms:30},
        {id:'c2',kind:'commentary',text:stageReport,ts_ms:40},
        {id:'r1',kind:'tool',tool_id:'r1',ts_ms:50}]},...overrides});
  }
  // 13a. 确认提问后普通工具 running 期间（含后续新增普通 commentary）：四种思考显示模式下，
  // 确认前说明作为 question_brief 留在思考框原时间位，框外正文不混入说明；普通阶段汇报与工具照常保留。
  for(const mode of ['auto','expanded','compact','hidden']){
    const runtime=boot();runtime.state.activeThreadId='thread';
    runtime.state.activeThread={id:'thread',awaiting_input:false,pending_question:null};
    runtime.state.uiPrefs.thinking_display=mode;
    const message=flaggedBriefMessage();runtime.state.messages=[message];
    equal(runtime.collectQuestionBriefCommentaries(message,runtime.ensureStageMetrics(message),0).length,1,mode+' 收集器命中打标 brief');
    const html=runtime.renderCard(message,0),prose=formalProse(html),thought=thinkingHtml(html);
    equal(formalProseText(html),'',mode+' 确认后工具执行期间正文不得混入确认前说明');
    equal(occurrences(html,briefText),1,mode+' 确认前说明全卡仅展示一次');
    ok(thought.includes(briefText),mode+' 确认前说明保留在思考框内原时间位');
    ok(thought.includes(stageReport),mode+' 普通阶段汇报 commentary 仍折叠在工具过程');
    ok(thought.includes('is-tool-seg'),mode+' 普通工具照常渲染');
    if(mode==='expanded'||mode==='auto')ok(thought.includes('inline-question-card is-answered'),mode+' 已答提问说明在思考框内以紧凑卡片归档');
  }
  // 13b. 确认提问后开始流式输出最终收尾正文：框外正文只含收尾正文，增量前缀稳定。
  {
    const runtime=boot();runtime.state.activeThreadId='thread';
    const message=flaggedBriefMessage({tool_events:[{id:'q1',title:'ask_question',status:'done'},{id:'r1',title:'Shell',status:'done',detail:'ls',output:'src'}]});
    runtime.state.messages=[message];
    const sm=runtime.ensureStageMetrics(message);
    const body1=runtime.effectiveStreamBody(message,sm,'总结第一段',0);
    equal(body1,'总结第一段','收尾正文流式时主气泡不前置确认前说明');
    message.content='总结第一段';
    const parsed1=runtime.extractInlineThink(message.content,message.thinking);
    const body2=runtime.effectiveStreamBody(message,sm,parsed1.content,0);
    equal(body2,body1,'同一正文帧的 effectiveStreamBody 稳定');
    const fast1=runtime.streamCardMeta(message,parsed1,true,0).fastMeta;
    message.content='总结第一段 续写';
    const parsed2=runtime.extractInlineThink(message.content,message.thinking);
    const body3=runtime.effectiveStreamBody(message,sm,parsed2.content,0);
    ok(body3.startsWith(body2),'收尾正文增长期间增量前缀稳定命中快速流式路径');
    const fast2=runtime.streamCardMeta(message,parsed2,true,0).fastMeta;
    equal(fast1,fast2,'收尾正文增长期间 fastMeta 签名稳定不击穿整卡重绘');
  }
  // 13c. 终态 done 消息（兼容旧历史正文含 brief 前缀 + 收尾总结）：框外正文剥离 brief 只留最终结论，思考框保留 brief 原时间位。
  {
    const doneContent=`${briefText}\n\n${finalSummary}`;
    const doneTools=[{id:'q1',title:'ask_question',status:'done'},{id:'r1',title:'Shell',status:'done',detail:'ls',output:'src'}];
    const runtime=boot();runtime.state.activeThreadId='thread';runtime.state.uiPrefs.thinking_display='expanded';
    const message=flaggedBriefMessage({status:'done',content:doneContent,tool_events:doneTools});
    runtime.state.messages=[message];
    const html=runtime.renderCard(message,0),prose=formalProse(html),thought=thinkingHtml(html);
    ok(prose.includes(finalSummary)&&!prose.includes(briefText),'终态框外正文只保留最终结论');
    equal(occurrences(html,briefText),1,'终态展开 worklog 中确认前说明仅展示一次');
    ok(thought.includes(briefText),'终态确认前说明保留在思考框原时间位');
    ok(thought.includes(stageReport),'终态普通阶段汇报保留在工具过程');
    equal(runtime.effectiveStreamBody(message,runtime.ensureStageMetrics(message),runtime.extractInlineThink(message.content,message.thinking).content,0),finalSummary,'终态正文剥离旧历史 brief 前缀');
    const runtimeH=boot();runtimeH.state.activeThreadId='thread';runtimeH.state.uiPrefs.thinking_display='hidden';
    const messageH=flaggedBriefMessage({status:'done',content:doneContent,tool_events:doneTools});
    runtimeH.state.messages=[messageH];
    const htmlH=runtimeH.renderCard(messageH,0);
    ok(formalProse(htmlH).includes(finalSummary)&&!formalProse(htmlH).includes(briefText),'hidden 终态框外正文只保留最终结论');
    equal(occurrences(htmlH,briefText),1,'hidden 终态紧凑流中确认前说明仅展示一次');
    ok(thinkingHtml(htmlH).includes(briefText)&&thinkingHtml(htmlH).includes(stageReport),'hidden 终态紧凑流保留 brief 与普通汇报');
    const tkey='thread_7:think',dom=worklogDom(runtimeH,messageH,tkey);dom.det.open=false;
    equal(runtimeH.toggleTraceItemDom(dom.det,messageH,0,tkey,true),true,'hidden 终态点开走局部渲染');
    const openedBody=dom.det.querySelector('.worklog-body');
    ok(openedBody&&openedBody.innerHTML.includes(briefText),'hidden 终态展开思考正文保留确认前说明');
    ok(openedBody&&openedBody.innerHTML.includes(stageReport),'hidden 终态展开思考正文保留普通汇报');
  }
  // 13f. 瞬态终态帧：status 已 done 但 msg.content 仅含收尾正文时，框外正文仍是收尾正文，brief 留在思考框原时间位。
  {
    const runtime=boot();runtime.state.activeThreadId='thread';runtime.state.uiPrefs.thinking_display='expanded';
    const message=flaggedBriefMessage({status:'done',content:finalSummary});
    runtime.state.messages=[message];
    const html=runtime.renderCard(message,0),prose=formalProse(html),thought=thinkingHtml(html);
    ok(prose.includes(finalSummary)&&!prose.includes(briefText),'瞬态终态帧框外正文只保留收尾正文');
    equal(occurrences(html,briefText),1,'瞬态终态帧展开 worklog 中确认前说明仅展示一次');
    ok(thought.includes(briefText)&&thought.includes(stageReport),'瞬态终态帧思考框保留 brief 与普通汇报');
    const runtimeH=boot();runtimeH.state.activeThreadId='thread';runtimeH.state.uiPrefs.thinking_display='hidden';
    const messageH=flaggedBriefMessage({status:'done',content:finalSummary});
    runtimeH.state.messages=[messageH];
    const htmlH=runtimeH.renderCard(messageH,0);
    ok(formalProse(htmlH).includes(finalSummary)&&!formalProse(htmlH).includes(briefText),'hidden 瞬态终态帧框外正文只保留收尾正文');
    equal(occurrences(htmlH,briefText),1,'hidden 瞬态终态帧紧凑流中确认前说明仅展示一次');
    ok(thinkingHtml(htmlH).includes(briefText)&&thinkingHtml(htmlH).includes(stageReport),'hidden 瞬态终态帧紧凑流保留 brief 与普通汇报');
  }
  // 13d. 结构化轨迹存在且旧历史正文含 brief：剥离正文 brief 后正文为空，不回退渲染混有归档原文的 parsed.thinking；无轨迹老消息仍回退。
  {
    const runtime=boot();runtime.state.activeThreadId='thread';runtime.state.uiPrefs.thinking_display='expanded';
    const message=flaggedBriefMessage({status:'done',content:briefText,thinking:`${briefText}\n归档残留`,tool_events:[],
      stage_metrics:{thinking_ms:2500,trace_stream:[{id:'c1',kind:'commentary',text:briefText,question_brief:true,ts_ms:20}]}});
    runtime.state.messages=[message];
    const html=runtime.renderCard(message,0);
    equal(formalProseText(html),'','旧历史正文剥离 brief 后框外正文为空');
    equal(occurrences(html,briefText),1,'有结构化轨迹时 parsed.thinking 兜底不复现归档 brief');
    ok(thinkingHtml(html).includes(briefText),'有结构化轨迹时 brief 仅在思考框原时间位展示');
    const legacy=full({status:'done',content:'',thinking:'**仅思考**\nLegacy reasoning.',stage_metrics:{thinking_ms:100},tool_events:[]});
    runtime.state.messages=[legacy];
    ok(thinkingHtml(runtime.renderCard(legacy,0)).includes('Legacy reasoning.'),'无结构化轨迹老消息仍回退渲染 parsed.thinking');
  }
  // 13e. 同一轮两次提问多段 brief：思考框内按时间序保留两段 brief 与两张已答卡片，最终正文只保留最终结论。
  {
    const brief2='第二个问题前的补充说明';
    const multiContent=`${briefText}\n\n${brief2}\n\n${finalSummary}`;
    const runtime=boot();runtime.state.activeThreadId='thread';runtime.state.uiPrefs.thinking_display='expanded';
    const message=full({status:'done',content:multiContent,thinking:'',
      tool_events:[{id:'q1',title:'ask_question',status:'done'},{id:'q2',title:'ask_question',status:'done'}],
      stage_metrics:{thinking_ms:2500,trace_stream:[
        {id:'c1',kind:'commentary',text:briefText,question_brief:true,ts_ms:10},
        {id:'q1',kind:'tool',tool_id:'q1',ts_ms:20},
        {id:'c3',kind:'commentary',text:brief2,question_brief:true,ts_ms:30},
        {id:'q2',kind:'tool',tool_id:'q2',ts_ms:40}]}});
    runtime.state.messages=[message];
    const sm=runtime.ensureStageMetrics(message);
    const briefs=runtime.collectQuestionBriefCommentaries(message,sm,0);
    equal(briefs.length,2,'两次提问收集到两段 brief');
    equal(briefs.map(entry=>entry.text).join('\n\n'),`${briefText}\n\n${brief2}`,'多段 brief 按轨迹时间序排列');
    equal(runtime.effectiveStreamBody(message,sm,'',0),'','流式正文为空时不再把 brief 前置到框外正文');
    equal(runtime.effectiveStreamBody(message,sm,runtime.extractInlineThink(message.content,message.thinking).content,0),finalSummary,'旧历史多段 brief 正文剥离后只留最终结论');
    const html=runtime.renderCard(message,0),prose=formalProse(html),thought=thinkingHtml(html);
    ok(prose.includes(finalSummary)&&!prose.includes(briefText)&&!prose.includes(brief2),'终态框外正文只保留最终结论');
    equal(occurrences(html,briefText),1,'第一段 brief 全卡仅一次');
    equal(occurrences(html,brief2),1,'第二段 brief 全卡仅一次');
    const thoughtMarkers=[briefText,'inline-question-card is-answered',brief2,'inline-question-card is-answered'];
    let thoughtCursor=0,thoughtOrdered=true;
    for(const marker of thoughtMarkers){const pos=thought.indexOf(marker,thoughtCursor);if(pos<0){thoughtOrdered=false;break;}thoughtCursor=pos+marker.length;}
    ok(thoughtOrdered,'两段 brief 与两张已答卡片在思考框内按时间序串联');
    equal((html.match(/inline-question-card is-answered/g)||[]).length,2,'两次提问归档为两张已答卡片');
    // 普通无提问轮次：流式工具期间正文保持为空，终态正文原样返回，普通 commentary 留在工具过程。
    const normalStream=full({content:'',tool_events:[{id:'r1',title:'Shell',status:'running',detail:'ls',output:''}],
      stage_metrics:{trace_stream:[{id:'c1',kind:'commentary',text:stageReport,ts_ms:10},{id:'r1',kind:'tool',tool_id:'r1',ts_ms:20}]}});
    runtime.state.messages=[normalStream];
    equal(runtime.effectiveStreamBody(normalStream,runtime.ensureStageMetrics(normalStream),runtime.extractInlineThink(normalStream.content,normalStream.thinking).content,0),'','普通无提问轮次流式工具期间正文保持为空');
    ok(thinkingHtml(runtime.renderCard(normalStream,0)).includes(stageReport),'普通 commentary 仍折叠在工具过程');
    const plainDone=full({status:'done',content:'普通轮次正文',stage_metrics:{thinking_ms:2500,trace_stream:[{kind:'thinking',text:'**检查接口**\nFirst thought.',ts_ms:10}]}});
    runtime.state.messages=[plainDone];
    equal(runtime.effectiveStreamBody(plainDone,runtime.ensureStageMetrics(plainDone),runtime.extractInlineThink(plainDone.content,plainDone.thinking).content,0),'普通轮次正文','普通无提问终态正文不受影响');
  }

  // 12. 委托只注册一次，隐藏规则与暖色静态点保持生产样式契约。
  const eventsSource=fs.readFileSync(path.join(root,'static/src/90_events_init.js'),'utf8');
  equal((eventsSource.match(/\$\('chatStream'\)\.addEventListener\('click', handleChatStreamClick\)/g)||[]).length,1,'chatStream 思考点击监听不得重复注册');
  const css=fs.readFileSync(path.join(root,'static/app.css'),'utf8');
  ok(/\.chat-stream\.is-hide-thinking \.trace-item\.is-thinking:not\(\.is-user-opened\)\s*\{[^}]*display:\s*none !important/.test(css),'hidden 规则允许用户展开块覆盖');
  ok(/\.codex-worklog \.thinking-dot\.is-awaiting\s*\{[^}]*background:\s*var\(--warn\)[^}]*animation:\s*none/.test(css),'待回答暖色点静态显示');
  console.log(`思考点击卡顿回归通过：${checks} 项断言`);
}
main().catch(error=>{console.error(error);process.exitCode=1;});
