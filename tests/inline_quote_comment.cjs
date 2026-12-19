'use strict';
const assert=require('node:assert/strict'), test=require('node:test'), vm=require('node:vm');
const read=name=>require('node:fs').readFileSync(require('node:path').join(__dirname,'../static',name),'utf8');
const script=read('app.js'), plain=value=>JSON.parse(JSON.stringify(value));
const reference=()=>({threadId:'history',title:'旧会话',items:[{id:7,version:2}]});
function fixture(storage=new Map()) {
  function node(){return {style:{},hidden:true,value:'',events:{},scrollHeight:60,offsetWidth:430,offsetHeight:210,
    addEventListener(name,fn){this.events[name]=fn;},focus(){this.focused=true;},contains(target){return target===this;},
    fire(name,props={}){const event={target:this,preventDefault(){this.prevented=true;},stopPropagation(){},stopImmediatePropagation(){this.stopped=true;},...props};this.events[name](event);return event;}};}
  const nodes=new Map(), el=id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id);};
  const document=Object.assign(node(),{getElementById:el}), view=Object.assign(node(),{width:1000,height:700,offsetLeft:0,offsetTop:0});
  const window=Object.assign(node(),{innerWidth:1000,innerHeight:700,visualViewport:view});
  const notices=[],calls=[],clipboard=[];
  const box={document,window,navigator:{},localStorage:{getItem:()=>null},sessionStorage:{getItem:key=>storage.get(key),setItem:(key,val)=>storage.set(key,val)},
    performance:{now:()=>1},crypto:require('node:crypto'),setTimeout:fn=>{fn();return 1;},clearTimeout(){},notices,clipboard,
    request:(path,opts)=>new Promise((resolve,reject)=>calls.push({path,body:JSON.parse(opts.body),resolve,reject}))};
  vm.runInNewContext(script.replace('  init();',`rememberModelChoice=renderFiles=syncComposerActions=renderStream=renderThreads=scrollBottom=connectThreadWs=connectPcSessionWs=()=>{};
    apiFetch=request;showToast=text=>notices.push(text);copyTextSafe=async text=>{clipboard.push(text);return true;};
    bindQuoteSelection();Object.assign(globalThis,{state,openQuoteEditor,finishQuoteEditor,formatQuotePayload,renderUserMessageHtml,storeDraft,restoreDraft,sendOrStop});`),box);
  const input=el('inlineQuoteInput'),panel=el('inlineQuotePopover');
  const key=(key,extra)=>panel.fire('keydown',{target:input,key,...extra});
  const action=name=>panel.fire('click',{target:{closest:()=>({dataset:{quoteAction:name}})}});
  return {...box,el,input,panel,key,action,view,notices,calls};
}

test('页面入口与缓存版本',()=>{
  const html=read('index.html');
  for(const ext of ['css','js']){const url=html.match(new RegExp(`/static/app\\.${ext}\\?[^" ]+`))[0];assert.match(url,/&amp;quote=inline1(?:&amp;|$)/);assert.equal(url.split('quote=').length,2);}
  assert.match(html,/id="inlineQuotePopover"[^>]*role="dialog"[^>]*aria-label="引用并添加批注"/);
  for(const label of ['❝ 批注引用','复制选中','添加批注','直接发送','仅引用','取消'])assert.ok(html.includes('>'+label+'</button>'));
});

test('单字划选、复制、原地打开、视口夹紧与键盘缩放',async()=>{
  const h=fixture(),rect={left:999,top:660,bottom:680,width:12,height:20};
  const ancestor={nodeType:1,closest:selector=>selector==='#chatStream'?ancestor:null};
  const selection={rangeCount:1,toString:()=>'字',getRangeAt:()=>({commonAncestorContainer:ancestor,getBoundingClientRect:()=>rect}),removeAllRanges(){this.isCollapsed=true;}};
  h.window.getSelection=()=>selection;h.document.fire('selectionchange');assert.equal(h.el('selectionPopover').hidden,false);
  h.el('selCopyBtn').fire('click');await Promise.resolve();assert.deepEqual(h.clipboard,['字']);
  selection.isCollapsed=false;h.document.fire('selectionchange');h.el('selQuoteBtn').fire('click');
  assert.equal(h.el('selectionPopover').hidden,true);assert.equal(h.panel.hidden,false);assert.equal(h.input.focused,true);
  assert.equal(h.el('inlineQuoteSource').textContent,'❝ 助手回复');assert.equal(h.el('inlineQuotePreview').textContent,'字');
  assert.equal(h.panel.style.left,'562px');assert.equal(h.panel.style.top,'442px');
  rect.top=10;rect.bottom=30;h.window.fire('resize');assert.equal(h.panel.style.top,'38px');
  h.window.innerWidth=640;Object.assign(h.view,{width:640,height:330,offsetTop:42});h.view.fire('resize');
  assert.equal(h.panel.style.width,'640px');assert.equal(h.panel.style.top,'162px');h.view.offsetTop=50;h.view.fire('scroll');assert.equal(h.panel.style.top,'170px');
  h.input.scrollHeight=400;h.input.fire('input');assert.equal(parseFloat(h.input.style.height),330*.35);
});

test('输入法、取消、防丢、重复回填、卡片编辑删除与八条上限',()=>{
  const h=fixture(),{state,input,panel}=h;state.quotes=[reference()];
  h.openQuoteEditor('原文','来源');h.document.fire('click');assert.ok(panel.hidden);
  h.openQuoteEditor('<原文>','<来源>');h.action('add');assert.equal(panel.hidden,false);input.value='<批注>';
  for(const flags of [{isComposing:true},{isComposing:true,ctrlKey:true},{keyCode:229},{shiftKey:true}])assert.ok(!h.key('Enter',flags).prevented);
  assert.equal(state.quotes.length,1);assert.equal(h.calls.length,0);assert.ok(h.document.fire('click').stopped);assert.equal(input.value,'<批注>');
  assert.ok(h.key('Enter').prevented);assert.ok(panel.hidden);const tray=h.el('quoteTray');
  assert.match(tray.innerHTML,/quote-card-txt">&lt;原文&gt;[\s\S]*quote-card-comment">批注：&lt;批注&gt;/);assert.match(tray.innerHTML,/data-edit-reference="0"/);
  h.openQuoteEditor('<原文>');assert.equal(input.value,'<批注>');input.value='不保留';h.key('Escape');assert.equal(state.quotes[1].comment,'<批注>');
  const button={dataset:{editQuote:'1'},getBoundingClientRect:()=>({left:25,top:10,bottom:40}),getAttribute:()=>1};
  tray.fire('click',{target:{closest:sel=>sel==='[data-edit-quote]'?button:null}});assert.equal(panel.style.left,'25px');assert.equal(input.value,'<批注>');h.action('quote');assert.equal(state.quotes[1].comment,'');
  for(let index=0;index<7;index++){h.openQuoteEditor('节选'+index);h.action('quote');}
  h.openQuoteEditor('第九条');h.action('quote');assert.equal(state.quotes.length,9);assert.equal(panel.hidden,false);assert.match(h.notices.at(-1),/8 条/);h.action('cancel');
  tray.fire('click',{target:{closest:sel=>sel==='[data-del-quote]'?button:null}});assert.equal(state.quotes.length,8);assert.equal(state.quotes[0].threadId,'history');
});

test('拼接顺序、历史引用、代码高亮、裸链与转义',()=>{
  const h=fixture(),format=h.formatQuotePayload,render=h.renderUserMessageHtml;
  const one={text:'甲\r\n乙',comment:'一'},two={text:'丙',comment:'二'},old={text:'旧'},groups='> 甲\n> 乙\n\n一\n\n> 丙\n\n二';
  assert.equal(format([one,two],'  '),groups);assert.equal(format([one,old,two],'问'),groups+'\n\n---\n\n> 旧\n\n问');
  assert.equal(format([one,old],''),'> 甲\n> 乙\n\n一\n\n---\n\n> 旧');assert.equal(format([old,{text:'另'}],''),'> 旧\n>\n> 另\n\n请结合上述引用内容继续分析回答。');assert.equal(format([],'问'),'问');
  const html=render(format([{text:'<img>',comment:'  `<svg>` https://example.com/?x=1&y=2'},two,old],'```js\nconst n=2;\n> <script>\n---\n```\n<img>'));
  for(const cls of ['user-quote-group','user-quote-box','user-quote-reply'])assert.equal(html.split(`class="${cls}"`).length-1,3);
  assert.equal(html.split('user-msg-sep').length,2);assert.match(html,/&lt;img&gt;[\s\S]*inline-code">&lt;svg&gt;[\s\S]*href="https:\/\/example.com\/\?x=1&amp;y=2"[\s\S]*丙[\s\S]*二[\s\S]*user-msg-sep[\s\S]*旧/);
  assert.match(html,/tok-kw/);assert.doesNotMatch(html,/<(?:img|script|svg)\b/);assert.match(render('> 历史\n\n  缩进'),/user-quote-reply">  缩进/);
});

test('内存草稿及刷新恢复均与引用对象独立',()=>{
  const storage=new Map(),h=fixture(storage),expected=[reference(),{text:'原文',source:'来源',comment:'批注'}];
  h.state.quotes=plain(expected);h.el('promptInput').value='正文';h.storeDraft();h.state.quotes[0].items[0].id=13;h.state.quotes[1].comment='改';
  h.restoreDraft('new');assert.deepEqual(plain(h.state.quotes),expected);h.state.quotes[1].comment='再改';h.restoreDraft('new');assert.deepEqual(plain(h.state.quotes),expected);
  const fresh=fixture(storage);fresh.restoreDraft('new');assert.equal(fresh.el('promptInput').value,'正文');assert.deepEqual(plain(fresh.state.quotes),expected);
});

for(const mode of ['空闲','steer','queue','本机B','本机B队列'])test('直接发送请求和失败回滚：'+mode,async()=>{
  const h=fixture(),pc=mode.startsWith('本机'),running=['steer','queue','本机B队列'].includes(mode),{state}=h;
  state.turnControls=true;state.threadHistoryEnabled=true;
  if(pc){state.activePcSessionId='pc';state.activePcSession={running};state.pcTargetMode='B';state.pcHosts=[{mode:'B',ws_connected:true}];}
  else{state.activeThreadId='cloud';state.activeThread={running,active_turn_id:8,supports_steer:mode==='steer'};state.quotes.push(reference());}
  const original=state.quotes[0];h.openQuoteEditor('原文','来源');h.input.value='批注';
  if(mode==='空闲')h.action('send');else h.key('Enter',mode==='steer'?{metaKey:true}:{ctrlKey:true});
  assert.equal(h.calls.length,1);const {path,body,reject}=h.calls[0];assert.equal(path,pc?'/api/pc/sessions/pc/exec':'/api/threads/cloud/send');assert.equal(body.text,'> 原文\n\n批注');
  assert.equal(body.mode,running?(mode==='steer'?'steer':'queue'):undefined);assert.equal(state.quotes.length,0);
  if(!pc){assert.deepEqual(body.thread_reference,{thread_id:'history',messages:[{id:7,version:2}]});original.items[0].id=99;}
  h.el('promptInput').value='新输入';reject(new Error('模拟离线'));await new Promise(resolve=>setImmediate(resolve));
  assert.equal(state.quotes.at(-1).comment,'批注');assert.equal(h.el('promptInput').value,'新输入');if(!pc)assert.deepEqual(plain(state.quotes[0]),reference());
});

test('失败回滚预留名额，切换会话后仅恢复原草稿',async()=>{
  const fixtureState=fixture(),{state}=fixtureState;state.activeThreadId='旧';
  state.quotes=Array.from({length:7},(_,index)=>({text:'原文'+index,comment:'批注'+index}));
  const sending=fixtureState.sendOrStop();fixtureState.openQuoteEditor('原文0');fixtureState.action('quote');assert.equal(state.quotes.length,0);
  fixtureState.openQuoteEditor('新引用');fixtureState.action('quote');fixtureState.openQuoteEditor('超额');fixtureState.action('quote');assert.equal(state.quotes.length,1);
  state.activeThreadId='新';fixtureState.restoreDraft('新');fixtureState.openQuoteEditor('新会话引用');fixtureState.action('quote');
  fixtureState.calls[0].reject(new Error('模拟离线'));await sending;assert.equal(state.quotes[0].text,'新会话引用');
  state.activeThreadId='旧';fixtureState.restoreDraft('旧');assert.equal(state.quotes.length,8);assert.equal(state.quotes[0].comment,'批注0');assert.equal(state.quotes[7].text,'新引用');
});
