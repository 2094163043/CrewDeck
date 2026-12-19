'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),{pathToFileURL}=require('node:url');
const useSrc=process.env.BRANCH_USE_SRC!=='0';
let sourcePromise;
function appSource(){
  if(!useSrc)return Promise.resolve(fs.readFileSync(require.resolve('../static/app.js'),'utf8'));
  // 直接复用构建脚本导出的模块顺序，只拼装源码，不执行构建或写入静态产物。
  sourcePromise??=import(pathToFileURL(path.resolve(__dirname,'../scripts/build_app_js.mjs')).href).then(({FRONTEND_MODULES})=>
    "(() => {\n  'use strict';\n"+FRONTEND_MODULES.map(name=>fs.readFileSync(path.resolve(__dirname,'../static/src',name),'utf8')).join('')+'})();\n');
  return sourcePromise;
}
function nodeStore(){
  const nodes={};
  function makeNode(tag='div',id=''){
    const el={id,nodeName:String(tag).toUpperCase(),nodeType:1,value:'',scrollHeight:0,scrollTop:0,clientHeight:0,
      style:{},dataset:{},hidden:false,disabled:false,isConnected:true,listeners:{},className:'',outerHTML:'',textContent:'',
      childNodes:[],parentElement:null,content:{childNodes:[],firstElementChild:null},attributes:{},
      classList:{toggle(name,force){const on=force===undefined?!this.contains(name):Boolean(force);on?this.add(name):this.remove(name);return on;},add(...names){el.className=[...new Set([...el.className.split(/\s+/).filter(Boolean),...names])].join(' ');},remove(...names){const removed=new Set(names);el.className=el.className.split(/\s+/).filter(name=>name&&!removed.has(name)).join(' ');},contains(name){return el.className.split(/\s+/).includes(name);}},
      getAttribute(name){return Object.hasOwn(this.attributes,name)?this.attributes[name]:(this[name]??null);},
      setAttribute(name,value){this.attributes[name]=String(value);if(name==='class')this.className=String(value);if(name==='open')this.open=true;if(name.startsWith('data-')){const key=name.slice(5).replace(/-([a-z])/g,(_,ch)=>ch.toUpperCase());this.dataset[key]=String(value);}},
      removeAttribute(name){delete this.attributes[name];delete this[name];if(name==='open')this.open=false;},
      hasAttribute(name){return Object.hasOwn(this.attributes,name)||Object.hasOwn(this,name);},
      append(...children){for(const child of children){child.parentElement=this;this.childNodes.push(child);}this.childElementCount=this.childNodes.length;},
      appendChild(child){this.append(child);return child;},insertBefore(child){this.append(child);return child;},
      replaceChildren(...children){this.childNodes=[];this.childElementCount=0;this.append(...children);},
      before(child){if(this.parentElement){child.parentElement=this.parentElement;this.parentElement.childNodes.splice(this.parentElement.childNodes.indexOf(this),0,child);}},
      remove(){if(this.parentElement)this.parentElement.childNodes=this.parentElement.childNodes.filter(item=>item!==this);},
      replaceWith(child){if(this.parentElement){const index=this.parentElement.childNodes.indexOf(this);if(index>=0)this.parentElement.childNodes[index]=child;child.parentElement=this.parentElement;}},
      focus(){},scrollIntoView(){},contains(child){return child===this;},matches(){return false;},isEqualNode(){return false;},
      addEventListener(type,handler){(this.listeners[type]??=[]).push(handler);},removeEventListener(type,handler){this.listeners[type]=(this.listeners[type]||[]).filter(item=>item!==handler);},
      fire(type,event={}){for(const handler of this.listeners[type]||[])handler(event);return event;},
      querySelector(){return null;},querySelectorAll(){return [];}};
    return el;
  }
  function node(id){return nodes[id]??=makeNode('div',id);}
  function parseRoots(html){
    const source=String(html||''),roots=[],re=/<(article|div)\b[^>]*\bdata-msg-id="([^"]+)"[^>]*>/g;let match;
    while((match=re.exec(source))){
      const tag=match[1],tokens=new RegExp(`<(/?)${tag}\\b[^>]*>`,'g');tokens.lastIndex=re.lastIndex;let depth=1,token;
      while(depth&&(token=tokens.exec(source)))depth+=token[1]?-1:1;
      const end=tokens.lastIndex,root=makeNode(tag);root.setAttribute('data-msg-id',match[2]);root.dataset.msgId=match[2];root.outerHTML=source.slice(match.index,end);roots.push(root);re.lastIndex=end;
    }
    return roots;
  }
  return {nodes,node,makeNode,parseRoots};
}
async function harness({coarse=false,ipad=false,turnControls=true,requestHandler=null,idbHandler=null,onEnhance=null,onRenderMarkdown=null}={}){
  const {nodes,node,makeNode,parseRoots}=nodeStore(),requests=[],sockets=[],toasts=[];
  node('lockOverlay').hidden=true;
  const log=node('branchLog');let logHtml='',logCards=[],inheritedEl=null,inheritedBody=null;
  function rebuildLogDom(html){
    logHtml=String(html||'');
    const detailsMatch=/<details\b([^>]*)class="branch-inherited"([^>]*)>([\s\S]*?)<\/details>/.exec(logHtml);
    if(detailsMatch){
      const attrs=`${detailsMatch[1]} ${detailsMatch[2]}`;
      const inner=detailsMatch[3];
      const bodyMatch=/<div\b[^>]*class="branch-inherited-body"([^>]*)>([\s\S]*?)<\/div>/.exec(inner);
      inheritedEl=makeNode('details');
      inheritedEl.className='branch-inherited';
      inheritedEl.open=/\sopen(?:\s|$|=)/.test(` ${attrs}`);
      const renderedAttr=/data-inherited-rendered="([^"]*)"/.exec(attrs);
      if(renderedAttr)inheritedEl.setAttribute('data-inherited-rendered',renderedAttr[1]);
      inheritedBody=makeNode('div');
      inheritedBody.className='branch-inherited-body';
      const bodyRenderedAttr=bodyMatch&&/data-inherited-rendered="([^"]*)"/.exec(bodyMatch[1]);
      if(bodyRenderedAttr)inheritedBody.setAttribute('data-inherited-rendered',bodyRenderedAttr[1]);
      let bodyHtml=bodyMatch?bodyMatch[2]:'',bodyCards=[];
      Object.defineProperty(inheritedBody,'innerHTML',{get(){return bodyHtml;},set(value){bodyHtml=String(value||'');bodyCards=parseRoots(bodyHtml);}});
      inheritedBody.querySelectorAll=selector=>String(selector).includes('[data-msg-id]')?bodyCards:[];
      inheritedEl.querySelector=selector=>String(selector).includes('branch-inherited-body')?inheritedBody:null;
      inheritedEl.querySelectorAll=selector=>String(selector).includes('[data-msg-id]')?bodyCards:[];
    }else{
      inheritedEl=null;inheritedBody=null;
    }
    logCards=parseRoots(logHtml);
  }
  Object.defineProperty(log,'innerHTML',{get(){return logHtml;},set(value){rebuildLogDom(value);}});
  log.querySelector=selector=>String(selector).includes('branch-inherited')?inheritedEl:null;
  log.querySelectorAll=selector=>String(selector).includes('[data-msg-id]')?logCards:[];
  const originalReplace=log.replaceChildren.bind(log);log.replaceChildren=(...children)=>{originalReplace(...children);rebuildLogDom('');};
  const matchMedia=query=>({matches:query.includes('pointer: coarse')?coarse:false,addEventListener(){},removeEventListener(){}});
  let rafId=0;const rafTimers=new Map();
  const winObj={matchMedia,visualViewport:{height:ipad?500:800},addEventListener(){},getSelection:()=>null};
  const ctx={navigator:{userAgent:ipad?'iPad':'Desktop',platform:ipad?'MacIntel':'Linux',maxTouchPoints:ipad?5:0},matchMedia,
    innerHeight:800,window:winObj,localStorage:{getItem:()=>null},
    performance:{now:()=>0},Node:{ELEMENT_NODE:1,TEXT_NODE:3},
    requestAnimationFrame:cb=>{const id=++rafId;rafTimers.set(id,setTimeout(()=>{rafTimers.delete(id);cb(Date.now());},16));return id;},
    cancelAnimationFrame:id=>{const timer=rafTimers.get(id);if(timer){clearTimeout(timer);rafTimers.delete(id);}},
    document:{getElementById:node,createElement(tag){
      const el=makeNode(tag);if(tag==='template'){let html='';Object.defineProperty(el,'innerHTML',{get(){return html;},set(value){html=String(value||'');const roots=parseRoots(html);el.content.childNodes=roots;el.content.firstElementChild=roots[0]||null;}});}return el;
    },documentElement:node('html'),head:node('head'),body:node('body'),hidden:false,
      addEventListener(){},querySelector(){return null;},querySelectorAll(){return [];}},
    CustomEvent:class{constructor(type,opts={}){this.type=type;this.detail=opts.detail;}},location:{protocol:'https:',host:'test'},setTimeout,clearTimeout,queueMicrotask,
    __morph(node,next){if(node&&next)node.outerHTML=next.outerHTML;},
    __enhance:node=>{onEnhance?.(node);},
    __idbGetDetail:idbHandler,
    __onRenderMarkdown:onRenderMarkdown,
    WebSocket:class{constructor(url){this.url=url;this.closed=false;this.closeCount=0;sockets.push(this);}close(){this.closed=true;this.closeCount++;}},async request(url,opt){
      requests.push([url,opt]);
      if(requestHandler)return requestHandler(url,opt);
      return {user_message:{id:5,role:'user',content:'追问'},assistant_message:{id:6,role:'assistant',status:'streaming'}};
    },pushToast:msg=>toasts.push(msg),toasts};
  vm.runInNewContext((await appSource()).replace('  init();',
    'renderThreads=()=>{};apiFetch=request;showToast=pushToast;morph=__morph;enhanceRichContent=__enhance;if(__idbGetDetail)idbGetDetail=__idbGetDetail;if(__onRenderMarkdown){const __origMd=renderMarkdown;renderMarkdown=(md,id)=>{__onRenderMarkdown(md,id);return __origMd(md,id);};}Object.assign(globalThis,{state,toasts,cards,detailCache,putMemDetail,cacheDetail,evictDetailCache,openBranch,closeBranch,bindBranch,renderCard,renderBranchHistory,loadBranchOlder,refreshBranchQuestionThread,appendBranchQuote,messageViewForNode,getSide:()=>side,getBranchView:()=>messageViewForNode($("branchLog"))});'),ctx);
  ctx.state.turnControls=turnControls;
  return {ctx,nodes,node,requests,sockets,toasts};
}
const parent={id:'main',parent_thread_id:null},child={id:'child',parent_thread_id:'main',title:'侧聊',preferred_engine:'codex',permission_mode:'plan'};
function prepare(h){
  Object.assign(h.ctx.state,{activeThreadId:'main',activeThread:parent,messages:[]});h.ctx.bindBranch();
}
function snapshot(h,socket=h.sockets.at(-1),thread=child){
  socket.onmessage({data:JSON.stringify({type:'snapshot',thread,messages:[{id:4,role:'user',inherited:1,content:'<继承>'}]})});
}
function snapshotMessages(h,messages,thread=child,socket=h.sockets.at(-1)){
  socket.onmessage({data:JSON.stringify({type:'snapshot',thread,messages})});
}
function openReady(h,thread=child){
  h.ctx.openBranch(thread);snapshot(h,undefined,thread);return h.sockets.at(-1);
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));
async function press(h,{key='Enter',code='Enter',...flags}={}){
  h.node('branchInput').value='分支追问';
  const before=h.requests.length;let prevented=0;
  h.node('branchInput').fire('keydown',{key,code,shiftKey:false,altKey:false,ctrlKey:false,metaKey:false,isComposing:false,keyCode:13,...flags,
    preventDefault(){prevented++;}});
  await flush();
  return {count:h.requests.length-before,prevented};
}
async function originalAssertions(){
  const h=await harness();prepare(h);
  assert.match(h.ctx.renderCard({role:'user',id:7,content:'原文'},0),/data-fork="7"/);
  assert.doesNotMatch(h.ctx.renderCard({role:'assistant',id:8,status:'streaming'},0),/data-fork=/);
  h.node('promptInput').value='主线草稿';h.ctx.openBranch(child);
  const old=h.sockets.at(-1);assert.match(old.url,/\/child\?page=1&slim=1$/);
  assert.ok(h.requests.some(([url])=>url==='/api/threads/child?page=1&slim=1'),'冷开侧聊应并行发起 slim=1 HTTP 请求');
  snapshot(h,old);
  assert.match(h.node('branchLog').innerHTML,/继承的上下文 · 本页 1 条/);
  assert.doesNotMatch(h.node('branchLog').innerHTML,/&lt;继承&gt;/,'折叠态继承历史不应提前渲染正文');
  const details=h.node('branchLog').querySelector(':scope > .branch-inherited');
  assert.ok(details,'应渲染外层继承折叠容器');
  details.open=true;details.fire('toggle');
  const inheritedBody=details.querySelector('.branch-inherited-body');
  assert.match(inheritedBody.innerHTML,/&lt;继承&gt;/,'展开继承折叠区后应惰性渲染并保持 XSS 转义');
  h.node('branchInput').value='追问';await h.node('branchForm').onsubmit({preventDefault(){}});
  const sendReq=h.requests.find(([url])=>url==='/api/threads/child/send');
  assert.ok(sendReq,'应发起分支发送请求');assert.equal(JSON.parse(sendReq[1].body).permission_mode,'plan');
  h.node('branchInput').value='分支草稿';h.ctx.closeBranch();assert.equal(h.node('branchPane').hidden,true);
  h.ctx.openBranch({...child,id:'other'});snapshot(h,old);assert.equal(h.node('branchSend').disabled,true);
  h.ctx.openBranch(child);assert.equal(h.node('branchInput').value,'分支草稿');assert.equal(h.node('promptInput').value,'主线草稿');
  assert.equal(h.ctx.state.activeThreadId,'main');assert.equal(h.ctx.state.messages.length,0);
}
async function enterAssertions(){
  for(const options of [{coarse:false},{coarse:true},{coarse:true,ipad:true}]){
    const h=await harness(options);prepare(h);openReady(h);
    for(const event of [{},{key:'Enter',code:'NumpadEnter'},{ctrlKey:true},{metaKey:true}]){
      const result=await press(h,event);
      assert.equal(result.count,1,`Enter 应发送：${JSON.stringify({options,event})}`);
      assert.equal(result.prevented,1);
      assert.equal(h.requests.at(-1)[0],'/api/threads/child/send');
      assert.equal(JSON.parse(h.requests.at(-1)[1].body).text,'分支追问');
    }
    for(const event of [{shiftKey:true},{altKey:true}]){
      const result=await press(h,event);
      assert.equal(result.count,0,'Shift/Alt+Enter 不应发送');assert.equal(result.prevented,0,'Shift/Alt+Enter 不应拦截默认行为');
    }
    const empty=await press(h);h.node('branchInput').value='   ';const before=h.requests.length;
    h.node('branchInput').fire('keydown',{key:'Enter',code:'Enter',preventDefault(){throw Error('空草稿不应拦截');}});await flush();
    assert.equal(h.requests.length,before,'空草稿不应发送');
    assert.equal(empty.count,1);
  }
}
async function imeAssertions(){
  const h=await harness();prepare(h);openReady(h);
  for(const event of [{},{isComposing:true},{keyCode:229},{key:'Process'}]){
    h.node('branchInput').value='组合输入';
    h.node('branchInput').fire('compositionstart');
    const before=h.requests.length;let prevented=0;
    h.node('branchInput').fire('keydown',{key:'Enter',code:'Enter',preventDefault(){prevented++;},...event});await flush();
    assert.equal(h.requests.length,before,`IME 组合态不应发送：${JSON.stringify(event)}`);assert.equal(prevented,0);
  }
  h.node('branchInput').fire('compositionend');assert.equal((await press(h)).count,1,'compositionend 后应恢复发送');
  for(const reset of ['blur','compositioncancel','closeBranch','openBranch']){
    h.node('branchInput').fire('compositionstart');
    if(reset==='blur'||reset==='compositioncancel')h.node('branchInput').fire(reset);
    else if(reset==='closeBranch'){h.ctx.closeBranch();openReady(h);}
    else h.ctx.openBranch(child);
    if(reset==='closeBranch'||reset==='openBranch')snapshot(h);
    const result=await press(h);
    assert.equal(result.count,1,`${reset} 后应恢复发送`);assert.equal(result.prevented,1);
  }
}
async function queueAndGuardAssertions(){
  const h=await harness({turnControls:true});prepare(h);openReady(h);
  h.sockets.at(-1).onmessage({data:JSON.stringify({type:'thread_state',thread:{...child,running:true}})});
  assert.equal((await press(h,{key:'Tab',code:'Tab'})).count,1);
  assert.equal(JSON.parse(h.requests.at(-1)[1].body).mode,'queue','运行中 Tab 应使用 queue 模式');
  const before=h.requests.length;
  const ignored=await press(h,{key:'Tab',code:'Tab',ctrlKey:true});assert.equal(ignored.count,0);assert.equal(ignored.prevented,0);assert.equal(h.requests.length,before);

  const connecting=await harness();prepare(connecting);connecting.ctx.openBranch(child);
  connecting.node('branchInput').value='连接中草稿';
  const connectingBefore=connecting.requests.length;let prevented=0;
  connecting.node('branchInput').fire('keydown',{key:'Enter',code:'Enter',preventDefault(){prevented++;}});await flush();
  assert.equal(connecting.requests.length,connectingBefore,'未就绪时不应发请求');assert.equal(prevented,1);
  assert.equal(connecting.node('branchInput').value,'连接中草稿','未就绪时应保留草稿');
  assert.ok(connecting.toasts.includes('侧边对话正在连接，请稍候'));

  const upgrading=await harness({turnControls:false});prepare(upgrading);openReady(upgrading);
  upgrading.sockets.at(-1).onmessage({data:JSON.stringify({type:'thread_state',thread:{...child,running:true}})});
  upgrading.node('branchInput').value='升级前草稿';const upgradeBefore=upgrading.requests.length;
  upgrading.node('branchInput').fire('keydown',{key:'Enter',code:'Enter',preventDefault(){}});await flush();
  assert.equal(upgrading.requests.length,upgradeBefore,'缺少运行控制时不应发请求');
  assert.equal(upgrading.node('branchInput').value,'升级前草稿','缺少运行控制时应保留草稿');
  assert.ok(upgrading.toasts.includes('运行中发送需要服务升级，草稿会保留'));
}
async function streamingRegressionAssertions(){
  const cases=[
    {name:'仅 thinking 无 content',event:{type:'turn_update',message_id:10,thinking:'只有思考的增量内容'},verify:html=>{assert.match(html,/只有思考的增量内容/);assert.match(html,/codex-worklog/);}},
    {name:'仅 trace_stream thinking',event:{type:'turn_update',message_id:10,telemetry:{stage_metrics:{trace_stream:[{kind:'thinking',text:'轨迹里的思考内容',ts_ms:1}]}}},verify:html=>{assert.match(html,/轨迹里的思考内容/);assert.match(html,/codex-worklog/);}},
    {name:'tool_events 增量',event:{type:'turn_update',message_id:10,tool_events:[{id:'tool-1',name:'shell',title:'Shell',detail:'pwd',output:'/workspace',status:'done'}]},verify:html=>{assert.match(html,/tool-step/);assert.match(html,/pwd/);}},
  ];
  for(const item of cases){
    const h=await harness();prepare(h);
    const mainMessages=[{id:99,role:'user',content:'主对话原文'}],mainThread={id:'main',parent_thread_id:null};
    Object.assign(h.ctx.state,{messages:mainMessages,activeThread:mainThread});
    const mainCard={node:{id:'main-card'}};h.ctx.cards.set(99,mainCard);
    h.ctx.openBranch(child);const socket=h.sockets.at(-1);
    snapshotMessages(h,[{id:10,role:'assistant',engine:'codex',status:'streaming',content:'',thinking:'',tool_events:[],stage_metrics:{}}],{...child,running:true});
    const view=h.ctx.getBranchView(),card=view.cards.get(10);assert.ok(card,item.name+' 应登记侧聊卡片');
    if(item.name==='tool_events 增量')view.traceOpenOverrides.set(`${view.traceScope}_10:tools`,true);
    socket.onmessage({data:JSON.stringify(item.event)});
    await new Promise(resolve=>setTimeout(resolve,70));
    item.verify(card.node.outerHTML);
    assert.equal(h.ctx.state.messages,mainMessages,item.name+' 不得替换主消息数组');
    assert.deepEqual(h.ctx.state.messages,[{id:99,role:'user',content:'主对话原文'}],item.name+' 不得改写主消息');
    assert.equal(h.ctx.state.activeThreadId,'main',item.name+' 不得切换主线程');
    assert.equal(h.ctx.state.activeThread,mainThread,item.name+' 不得替换主线程对象');
    assert.equal(h.ctx.cards.size,1);assert.equal(h.ctx.cards.get(99),mainCard,item.name+' 不得改写主 cards');
    assert.equal(h.requests.some(([url])=>String(url).includes('/trace')),false,item.name+' 不得请求 /trace');
  }
}
async function quoteAndCapabilityAssertions(){
  const h=await harness();prepare(h);openReady(h);
  h.node('promptInput').value='主线草稿';h.node('branchInput').value='分支草稿';
  const view=h.ctx.getBranchView();
  assert.equal(view.capabilities.quote,true);
  for(const key of ['fork','regen','edit','approve','resume','recover','learn','stop','switchAccount','auth','usage','model'])assert.equal(view.capabilities[key],false,key+' 不应作用于侧聊线程');
  assert.equal(h.ctx.appendBranchQuote('侧聊引用片段'),true);
  assert.match(h.node('branchInput').value,/^分支草稿\n> 侧聊引用片段$/);
  assert.equal(h.node('promptInput').value,'主线草稿');
  const html=h.ctx.renderCard({id:11,role:'assistant',engine:'codex',status:'done',content:'侧聊回复',thinking:'',tool_events:[]},0,undefined,view);
  assert.match(html,/data-quote-msg="0"/);
  assert.doesNotMatch(html,/data-(?:fork|regen|edit|approve-plan|resume-interrupted|recover-input|learn)=/);
}
async function performanceAssertions(){
  const verA='a'.repeat(64), verB='b'.repeat(64), stampA='c'.repeat(64);
  // 1. 内存 detailCache 命中 0ms 瞬开 + known_version 游标校验跳过重绘。
  {
    const h=await harness({requestHandler:async url=>{
      if(String(url).includes('/api/threads/child?'))return {unchanged:true,version:verA};
      return {ok:true};
    }});prepare(h);
    h.ctx.putMemDetail('/api/threads/child',{version:verA,thread:child,before:null,messages:[{id:20,role:'assistant',status:'done',content:'缓存首屏'}]});
    h.ctx.openBranch(child);
    assert.match(h.node('branchLog').innerHTML,/缓存首屏/,'命中内存 detailCache 应 0ms 立即渲染首屏');
    const ws=h.sockets.at(-1);
    assert.match(ws.url,new RegExp(`/child\\?page=1&slim=1&known_version=${verA}$`));
    assert.ok(h.requests.some(([url])=>url===`/api/threads/child?page=1&slim=1&known_version=${verA}`),'HTTP 校验应携带 slim=1 与 known_version');
    const renderedBefore=h.node('branchLog').innerHTML;
    ws.onmessage({data:JSON.stringify({type:'snapshot',unchanged:true,version:verA})});
    await flush();
    assert.equal(h.node('branchLog').innerHTML,renderedBefore,'unchanged 快照不应重复重建 DOM');
    assert.equal(Boolean(h.node('branchSend').disabled),false,'unchanged 确认后应置就绪');
    assert.equal(h.ctx.getSide().ready,true,'unchanged 确认后 side.ready 应为 true');
    assert.equal(typeof h.ctx.window.TailAIBranchView.hydrateFromCache,'function');
    assert.equal(typeof h.ctx.window.TailAIBranchView.prefetch,'function');
    assert.equal(typeof h.ctx.window.TailAIBranchView.sync,'function');
  }
  // 2. 冷开并行 HTTP slim=1 先于 WS 返回首显、回写缓存，且运行中 live_stamp 游标复用。
  {
    const h=await harness({requestHandler:async url=>{
      if(String(url).includes('/api/threads/child?')){
        const resp={thread:{...child,running:true},before:null,messages:[{id:21,role:'assistant',status:'streaming',content:'HTTP 抢先首显'}]};
        Object.defineProperty(resp,'_liveStamp',{value:stampA,enumerable:false,configurable:true});
        return resp;
      }
      return {ok:true};
    }});prepare(h);
    h.ctx.openBranch(child);
    await flush();
    assert.match(h.node('branchLog').innerHTML,/HTTP 抢先首显/,'HTTP slim=1 先返回时应抢先首显');
    assert.equal(h.ctx.getSide().ready,true,'HTTP slim=1 返回后应置就绪');
    h.ctx.closeBranch();
    h.ctx.openBranch({...child,running:true});
    assert.match(h.node('branchLog').innerHTML,/HTTP 抢先首显/,'运行中分支重开应命中 branchLiveCache 秒开');
    const ws2=h.sockets.at(-1);
    assert.match(ws2.url,new RegExp(`/child\\?page=1&slim=1&live_stamp=${stampA}$`));
    ws2.onmessage({data:JSON.stringify({type:'snapshot',unchanged:true,live_stamp:stampA})});
    assert.equal(ws2.closed,false,'live_stamp 未变时应跳过全量快照并保持连接');
    assert.equal(h.ctx.getSide().ready,true);
  }
  // 3. 内存未命中时异步 idbGetDetail 回填首屏。
  {
    let resolveHttp;
    const h=await harness({
      idbHandler:async path=>path==='/api/threads/child'?{version:verB,data:{version:verB,thread:child,before:null,messages:[{id:22,role:'assistant',status:'done',content:'IDB 秒开内容'}]}}:null,
      requestHandler:()=>new Promise(resolve=>{resolveHttp=resolve;}),
    });prepare(h);
    h.ctx.openBranch(child);
    await flush();await flush();
    assert.match(h.node('branchLog').innerHTML,/IDB 秒开内容/,'IDB 命中应在 HTTP/WS 未返回前先首显');
    assert.ok(h.ctx.detailCache.has('/api/threads/child'),'IDB 回填应同步写入内存 detailCache');
    resolveHttp({unchanged:true,version:verB});
    await flush();
  }
  // 4. loadBranchOlder、refreshBranchQuestionThread 携带 slim=1，turn_done 不销毁 WS。
  {
    const enhanced=[];
    const mdCalls=[];
    const h=await harness({
      onEnhance:node=>enhanced.push(node.getAttribute('data-msg-id')),
      onRenderMarkdown:md=>mdCalls.push(String(md||'')),
      requestHandler:async url=>{
        if(String(url).includes('before='))return {before:null,messages:[{id:1,role:'user',inherited:1,content:'更早继承'}]};
        return {version:verA,thread:{...child,running:false},before:10,messages:[{id:30,role:'assistant',status:'done',content:'最终内容'}]};
      },
    });prepare(h);
    h.ctx.openBranch(child);
    const ws=h.sockets.at(-1);
    snapshotMessages(h,[
      {id:10,role:'user',inherited:1,content:'继承一'},
      {id:11,role:'assistant',inherited:1,status:'done',content:'**继承二**'},
      {id:12,role:'user',inherited:1,content:'继承三'},
      {id:30,role:'assistant',status:'streaming',content:'生成中'},
    ],{...child,running:true,active_turn_id:30},ws);
    await flush();
    assert.equal(enhanced.includes('11'),false,'折叠态继承消息不应执行 enhanceRichContent');
    assert.equal(mdCalls.some(text=>text.includes('继承二')),false,'折叠态继承消息不应解析 Markdown');
    assert.equal(enhanced.includes('30'),false,'流式自有消息不应提前执行 enhanceRichContent');
    const details=h.node('branchLog').querySelector(':scope > .branch-inherited');
    details.open=true;details.fire('toggle');
    assert.equal(enhanced.includes('11'),true,'展开继承区后才应执行 enhanceRichContent');
    assert.equal(mdCalls.some(text=>text.includes('继承二')),true,'展开继承区后才应解析 Markdown');

    const reqBefore=h.requests.length;
    ws.onmessage({data:JSON.stringify({type:'turn_done',message_id:30,status:'done',content:'完成内容',thread:{...child,running:false}})});
    await flush();
    assert.equal(ws.closed,false,'turn_done 不应无条件销毁既有 WS 连接');
    assert.equal(ws.closeCount,0);
    const syncReq=h.requests.slice(reqBefore).find(([url])=>String(url).includes('/api/threads/child?'));
    assert.ok(syncReq && syncReq[0]==='/api/threads/child?page=1&slim=1','turn_done 应走 slim=1 轻量同步');

    const beforeOlder=h.requests.length;
    h.ctx.getSide().before=10;
    await h.ctx.loadBranchOlder(h.ctx.getSide());
    assert.equal(h.requests[beforeOlder][0],'/api/threads/child?page=1&slim=1&peek=1&before=10');

    const beforeRefresh=h.requests.length;
    await h.ctx.refreshBranchQuestionThread('child');
    assert.equal(h.requests[beforeRefresh][0],'/api/threads/child?page=1&slim=1');
  }
  // 5. 展开态与显式展开覆盖触发按需 readTrace，折叠态继承消息不提前请求 /trace。
  {
    const traceUrls=[];
    const h=await harness({
      requestHandler:async url=>{
        const target=String(url);
        if(target.endsWith('/trace')){
          traceUrls.push(target);
          return {thinking:'按需拉回的思考',tool_events:[],stage_metrics:{}};
        }
        return {ok:true};
      },
    });prepare(h);
    h.ctx.state.uiPrefs.thinking_display='expanded';
    h.ctx.openBranch(child);
    const ws=h.sockets.at(-1);
    const view=h.ctx.getBranchView();
    // 显式展开覆盖一条超出末尾 3 条限制的继承消息，确认展开继承区时也会触发读取。
    view.traceOpenOverrides.set('branch:child_40:think',true);
    snapshotMessages(h,[
      {id:40,role:'assistant',inherited:1,status:'done',content:'旧继承',trace_deferred:true,has_thinking:true,thinking_chars:12},
      {id:41,role:'user',status:'done',content:'问题一'},
      {id:42,role:'assistant',status:'done',content:'回复一'},
      {id:43,role:'assistant',status:'done',content:'末尾回复',trace_deferred:true,has_thinking:true,thinking_chars:18},
    ],child,ws);
    await flush();
    assert.deepEqual(traceUrls,['/api/threads/child/messages/43/trace'],'展开态首显仅应预取末尾三条内的延迟轨迹，且不得预取折叠继承消息');
    assert.equal(h.ctx.getSide().messages.find(m=>m.id===43).trace_deferred,false);
    // 重复重建不得重复请求已读取的轨迹。
    h.ctx.renderBranchHistory(h.ctx.getSide());
    await flush();
    assert.deepEqual(traceUrls,['/api/threads/child/messages/43/trace'],'已发起过的轨迹不应重复请求');
    const details=h.node('branchLog').querySelector(':scope > .branch-inherited');
    details.open=true;details.fire('toggle');
    await flush();
    assert.deepEqual(traceUrls,['/api/threads/child/messages/43/trace','/api/threads/child/messages/40/trace'],'展开继承区后应触发显式展开消息的按需轨迹读取');
    assert.equal(h.ctx.getSide().messages.find(m=>m.id===40).trace_deferred,false);
  }
}
(async()=>{
  await originalAssertions();
  await enterAssertions();
  await imeAssertions();
  await queueAndGuardAssertions();
  await streamingRegressionAssertions();
  await quoteAndCapabilityAssertions();
  await performanceAssertions();
  console.log(useSrc?'侧边对话源码单测通过（Enter、IME、Tab、slim=1、SWR 缓存、惰性继承与视图隔离）':'侧边对话静态产物单测通过（Enter、IME、Tab、slim=1、SWR 缓存、惰性继承与视图隔离）');
})().catch(e=>{console.error(e);process.exitCode=1;});
