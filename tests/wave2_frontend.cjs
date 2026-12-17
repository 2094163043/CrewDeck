'use strict';
class EventStub {
  constructor(type, options = {}) {
    this.type = type;
    this.bubbles = Boolean(options.bubbles);
    this.cancelable = Boolean(options.cancelable);
    this.defaultPrevented = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() {}
}
class CustomEventStub extends EventStub {
  constructor(type, options = {}) {
    super(type, options);
    this.detail = options.detail;
  }
}
const domGlobals = { Event: EventStub, CustomEvent: CustomEventStub };
function createElementStub() {
  const classes = new Set();
  return {
    classList: {
      add(...names) { names.forEach(name => classes.add(name)); },
      remove(...names) { names.forEach(name => classes.delete(name)); },
      toggle(name, force) {
        const enabled = force === undefined ? !classes.has(name) : Boolean(force);
        if (enabled) classes.add(name); else classes.delete(name);
        return enabled;
      },
      contains(name) { return classes.has(name); }
    },
    dataset: {}, style: {}, children: [], childNodes: [],
    setAttribute() {}, getAttribute() { return null; }, removeAttribute() {}, hasAttribute() { return false; },
    appendChild(node) { return node; }, insertBefore(node) { return node; }, removeChild(node) { return node; },
    replaceChildren() {}, remove() {},
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    focus() {}, blur() {}, click() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    closest() { return null; }, matches() { return false; }, contains() { return false; },
    getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0, right: 0, bottom: 0 }; }
  };
}
function createDocumentStub(getElementById = () => null) {
  return {
    readyState: 'loading',
    body: createElementStub(),
    createElement: createElementStub,
    head: createElementStub(),
    addEventListener() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
    getElementById
  };
}
async function testWorkbench(){
  const input={value:'',setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;}},menu={},popup={};
  const timers=new Map(),requests=[],pending=[];let timerId=0;
  const sandbox={...domGlobals,navigator:{},window:{addEventListener(){}},localStorage:{getItem:()=>null},queueMicrotask,document:createDocumentStub(id=>({promptInput:input,slashMenu:menu,composerSuggest:popup})[id]||null),
    setTimeout(fn,delay){assert.ok([0,120,250].includes(delay),`未预期的延时 ${delay}ms`);timers.set(++timerId,fn);return timerId;},clearTimeout(id){timers.delete(id);},
    fetchStub(url){requests.push(url);return url.includes('/harnesses')?Promise.resolve({harnesses:[{id:'codex',name:'Codex',installed:true,logged_in:true}]}):new Promise(resolve=>pending.push(resolve));}};
  vm.runInNewContext(source.replace('  init();',`apiFetch=fetchStub;storeDraft=syncComposerActions=()=>{};Object.assign(globalThis,{state,effortsForSelection,normalizeEffort,renderCard,renderUnifiedDiff,showSlashMenu,slashKeys,mentionAt});`),sandbox);
  const {state:workspace,showSlashMenu,slashKeys}=sandbox;
  workspace.engines=[{id:'codex',efforts:['','high'],preset_models:[{id:'mini',efforts:['','low']}]}];Object.assign(workspace,{selectedEngine:'codex',selectedModel:'mini',selectedEffort:'high',workspaceDir:'/workspace',activeThreadId:'cloud',permissionMode:'plan'});
  assert.deepEqual([...sandbox.effortsForSelection('codex','mini')],['','low']);sandbox.normalizeEffort();assert.equal(workspace.selectedEffort,'');
  const reply={id:8,status:'done',role:'assistant',content:'方案',engine:'codex'};workspace.messages=[reply];assert.match(sandbox.renderCard(reply,0),/data-approve-plan="0"/);workspace.permissionMode='auto';assert.doesNotMatch(sandbox.renderCard(reply,0),/data-approve-plan=/);
  const diff=sandbox.renderUnifiedDiff('@@ 块头\n+<img>\n-<script>');assert.match(diff,/wb-hunk/);assert.match(diff,/wb-add">\+&lt;img&gt;/);assert.match(diff,/wb-del">-&lt;script&gt;/);assert.doesNotMatch(diff,/<img>|<script>/);
  const type=(text,end=text.length)=>{input.value=text;input.setSelectionRange(end,end);showSlashMenu();};
  const key=name=>slashKeys({key:name,preventDefault(){}});const tick=()=>new Promise(resolve=>setImmediate(resolve));
  type('/rev');assert.match(menu.innerHTML,/data-slash="\/review"/);key('Escape');assert.equal(popup.hidden,true);
  type('a@host');assert.equal(sandbox.mentionAt(input),null);
  type('查 @old 后文',6);const old=timers.get(timerId)();type('查 @app 后文',6);const next=timers.get(timerId)();pending[1]({files:[{path:'app.js'},{path:'static/app.css'}]});await next;
  pending[0]({files:[{path:'obsolete'}]});await old;assert.doesNotMatch(menu.innerHTML,/obsolete/);key('ArrowDown');key('Enter');assert.equal(input.value,'查 `static/app.css` 后文');assert.equal(popup.hidden,true);
  type('@sub');await tick();assert.match(menu.innerHTML,/@sub:codex/);key('Tab');assert.equal(input.value,'@sub:codex ');assert.equal(requests.filter(url=>url.includes('harnesses')).length,1);
  console.log('工作台档位、批准按钮、差异转义及光标补全测试通过');
}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname,'../static/app.js'),'utf8');
testWorkbench().catch(error=>{console.error(error);process.exitCode=1;});
const context = {...domGlobals,navigator:{},window:{addEventListener(){}},localStorage:{getItem:()=>null},queueMicrotask};

async function testModePopover(gatewayAtStartup=false){
  const handlers={},label={},chip={classList:{toggle(){}},addEventListener(_,fn){this.click=fn;},focus(){},setAttribute(k,v){this[k]=v;},getBoundingClientRect:()=>({top:600,bottom:632,left:12})};
  const pop={style:{},dataset:{},hidden:true,setAttribute(k,v){this[k]=v;},querySelector:()=>null,addEventListener(k,fn){handlers[k]=fn;}};
  const env={...context,closed:0,testPop:pop,testChip:chip,window:{addEventListener(){}},innerWidth:400,innerHeight:800,document:createDocumentStub(id=>({modeChipBtn:chip,modeChipText:label,modelPopover:pop})[id])};
  vm.runInNewContext(source.replace('  init();',`closeModelMenu=()=>{closed++;testPop.hidden=true;testChip.setAttribute('aria-expanded','false');};closeSheet=()=>{};openModelSheet=()=>{};rememberModelChoice=renderStream=()=>{};
    toggleModePopover=()=>{if(testPop.hidden){closed++;state.permissionMode='delegate';modeMenu={scope:'global'};renderModePopover();testPop.hidden=false;testChip.setAttribute('aria-expanded','true');}else closeModelMenu(true);};
    positionModelMenu=()=>{testPop.style.maxHeight='624px';};syncModelPopoverScroll=()=>{};
    syncControlsUI=syncModeChip;saveUiPrefs=patch=>Object.assign(state.uiPrefs,patch);
    apiFetch=async()=>({harnesses:[{id:'codex',installed:true,logged_in:true}]});bindModePopover();Object.assign(globalThis,{state,subagentOptions,replaceEngines,nativeAccountCatalogs,nativeCliEngines,renderModePopover});`),env);
  const engine=(id,models)=>({id,name:id,default_model:models[0],preset_models:models.map(id=>({id})),efforts:['','xhigh'],default_exit:'direct',installed:true,logged_in:true});
  env.state.engines=[{...engine('codex',['gpt-6.2-astra','other']),logged_in:false},engine('agy',['gemini-4-neon-low','gemini-4-neon-high']),{...engine('custom_example',['remote']),is_custom:true},{...engine('glm',['glm']),logged_in:false}];
  env.state.exits=[{id:'direct',name:'甲骨文新加坡直出',label:'错误字段'}];env.state.uiPrefs.show_unauth_engines=false;
  Object.assign(env.state.uiPrefs,{default_subagent:'codex',default_subagent_model:'gpt-6.2-astra',default_subagent_effort:'high'});
  env.state.defaultSubagent='agy';assert.equal(env.subagentOptions().default_subagent_model,'gemini-4-neon-low');assert.equal(env.subagentOptions().default_subagent_effort,'');env.state.defaultSubagent='codex';
  const choose=(key,val)=>{
    assert.ok(pop.innerHTML.includes(val===''?`data-${key}`:`data-${key}="${val}"`),`缺少 ${key}=${val} 选项；当前=${(pop.innerHTML.match(/data-harness="[^"]+"/g)||[]).join(',')}；引擎=${JSON.stringify(env.nativeCliEngines().map(row=>({id:row.id,installed:row.installed,logged_in:row.logged_in})))}`);
    const field=key.replace(/-([a-z])/g,(_,letter)=>letter.toUpperCase());
    handlers.click({target:{closest:()=>({dataset:{[field]:val}})}});
  };
  if(gatewayAtStartup){
    const binding={provider_id:'custom_example',model:'remote',models:['remote','remote-two']};
    const native=['','gpt-6.2-astra','gpt-5.4','gpt-5.3-codex','gpt-5.4-mini','o3','o4-mini']
      .map(id=>({id,label:id||'Codex 默认模型'}));
    native[5].efforts=['','low','high'];
    env.state.engineAccounts={codex:{active:'key',items:[{id:'default',name:'默认账号'},{id:'key',name:'示例账号'}]}};
    env.state.gatewayBindings={codex:{key:binding}};
    env.state.selectedEngine='codex';env.state.selectedModel='remote';
    Object.assign(env.state.uiPrefs,{default_subagent_account:'default',subagent_account_locks:{codex:'default'},default_subagent_model:'',default_subagent_effort:''});
    env.replaceEngines([{...engine('codex',binding.models),gateway_binding:binding,native_preset_models:native}]);
    chip.click();await new Promise(resolve=>setImmediate(resolve));choose('mode','delegate');
    const models=()=>Array.from(pop.innerHTML.matchAll(/data-model="\d+"[^>]*><span>([^<]*)/g),match=>match[1].trim());
    const nativeLabels=native.map(row=>row.label);
    assert.deepEqual(models(),nativeLabels);
    choose('model','5');choose('level','2');
    assert.equal(env.subagentOptions().default_subagent_model,'o3');
    assert.equal(env.subagentOptions().default_subagent_effort,'high');
    assert.doesNotMatch(pop.innerHTML,/data-level="3"/);
    // 新契约：账号按钮排默认收起，先点状态条展开；选中账号后按钮排再次收起，故每次选号前重新展开。
    const openAccounts=()=>{if(!pop.innerHTML.includes('data-subagent-account="'))handlers.click({target:{closest:()=>({dataset:{accountPickerToggle:'subagent-account'}})}});};
    openAccounts();choose('subagent-account','key');assert.deepEqual(models(),binding.models);
    openAccounts();choose('subagent-account','default');assert.deepEqual(models(),nativeLabels);
    assert.equal(env.subagentOptions().default_subagent_model,'');
    assert.equal(env.nativeAccountCatalogs.has('codex'),false);
    assert.equal(env.state.engineAccounts.codex.active,'key');assert.equal(env.state.selectedModel,'remote');
    return;
  }
  chip.click();await new Promise(resolve=>setImmediate(resolve));assert.equal(env.closed,1);assert.equal(pop.hidden,false);assert.equal(chip['aria-expanded'],'true');assert.equal(pop.style.maxHeight,'624px');
  assert.match(pop.innerHTML,/甲骨文新加坡直出/);assert.doesNotMatch(pop.innerHTML,/错误字段|data-harness="glm"|<select\b|<header>子代理出口|<header>安全边界/);
  assert.doesNotMatch(pop.innerHTML,/<button(?![^>]*\btype="(?:button|submit)")/);assert.match(pop.innerHTML,/mode-meta-row/);
  choose('mode','plan');assert.equal(label.textContent,'只读规划');choose('mode','auto');assert.equal(label.textContent,'读写执行');choose('mode','delegate');
  // 新契约：未锁定账号时自动跟随引擎当前账号，胶囊不再展示「默认账号」，但仍须展示引擎与子模型。
  assert.match(label.textContent,/Codex · gpt-6\.2-astra/);assert.doesNotMatch(label.textContent,/默认账号/);
  choose('model','1');assert.match(label.textContent,/Codex/);choose('level','1');assert.equal(env.state.uiPrefs.default_subagent_effort,'xhigh');choose('model','0');assert.match(label.textContent,/Codex · gpt-6\.2-astra/);
  choose('harness','agy');choose('level','1');assert.equal(env.state.uiPrefs.default_subagent_model,'gemini-4-neon-high');assert.equal(env.state.uiPrefs.default_subagent_effort,'');choose('level','0');assert.equal(env.state.uiPrefs.default_subagent_model,'gemini-4-neon-low');
  env.state.engineAccounts={codex:{active:'default',items:[{id:'default',name:'默认账号'},{id:'key',name:'兼容渠道'}]}};
  env.state.gatewayBindings={codex:{key:{provider_id:'custom_example',models:['remote','remote-two'],model:'remote'}}};
  env.state.engines[0].logged_in=true;
  env.renderModePopover();
  choose('harness','codex');
  handlers.click({target:{closest:()=>({dataset:{subagentAccount:'key'}})}});
  assert.doesNotMatch(pop.innerHTML,/data-harness="custom_/);
  assert.equal(env.state.uiPrefs.default_subagent,'codex');
  assert.equal(env.state.uiPrefs.default_subagent_model,'remote');
  assert.equal(env.subagentOptions().default_subagent_account,'key');
  assert.equal(env.state.uiPrefs.subagent_models.codex.account,'key');
  choose('timeout','600');assert.equal(env.state.uiPrefs.default_subagent_timeout,600);
  assert.match(pop.innerHTML,/强制客观审查/);assert.match(pop.innerHTML,/data-review-rounds="3" aria-pressed="false"/);
  handlers.click({target:{closest:()=>({dataset:{reviewRounds:'3'}})}});assert.equal(env.state.uiPrefs.delegate_review_rounds,3);
  assert.equal(env.subagentOptions().delegate_review_rounds,3);assert.match(chip.title,/打回上限 3 轮/);assert.match(pop.innerHTML,/data-review-rounds="3" aria-pressed="true"/);
  function checkRuntime(lockWait,parallel){
    for(const prefs of [env.state.uiPrefs,env.subagentOptions()]){
      assert.equal(prefs.subagent_lock_wait_sec,lockWait);
      assert.equal(prefs.delegate_max_parallel,parallel);
    }
    assert.ok(chip.title.includes(`打回上限 3 轮 · 等锁 ${lockWait} 秒 · ${parallel===1?'串行':'并行 '+parallel+' 路'}`));
    for(const [key,value,options] of [['lock-wait',lockWait,[60,120,180,300]],['delegate-parallel',parallel,[1,2,4]]]){
      for(const option of options)assert.ok(pop.innerHTML.includes(`type="button" data-${key}="${option}" aria-pressed="${option===value}"`));
    }
  }
  checkRuntime(180,4);
  for(const wait of [60,120,180,300]){choose('lock-wait',String(wait));checkRuntime(wait,4);}
  for(const n of [1,2,4]){choose('delegate-parallel',String(n));checkRuntime(300,n);}
  console.log('等锁与并行默认值、各档切换、消息选项、摘要及按钮选中状态通过');
  choose('all','');assert.match(pop.innerHTML,/data-harness="glm"/);chip.click();assert.equal(pop.hidden,true);assert.equal(chip['aria-expanded'],'false');
  const css=fs.readFileSync(path.join(__dirname,'../static/app.css'),'utf8');assert.doesNotMatch(css,/\.mode-sheet[^{}]*::before/);assert.match(css,/\.mode-efforts\s*\{[^}]*flex-wrap:wrap/);
}
testModePopover().catch(error=>{console.error(error);process.exitCode=1;});
testModePopover(true).catch(error=>{console.error(error);process.exitCode=1;});

async function testDelegatePrefsRestore(){
  const key='tailai_ui_prefs_v1',storage=new Map([[key,JSON.stringify({delegate_max_parallel:'2',subagent_lock_wait_sec:9})]]);
  const env={...context,window:{requestIdleCallback(){}},localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}};
  vm.runInNewContext(source.replace('  init();',`
    connectEventsWs=syncControlsUI=renderThreads=renderStream=scheduleIdleDetail=refreshInbox=refreshOverview=loadDrawerUsage=()=>{};
    state.activeThreadId='thread';apiFetch=async path=>{if(path!=='/api/bootstrap')throw Error(path);return {ui_prefs:remote};};
    Object.assign(globalThis,{state,loadBootstrap});`),env);
  const values=prefs=>[prefs.delegate_max_parallel,prefs.subagent_lock_wait_sec];
  assert.deepEqual(values(env.state.uiPrefs),[2,30]);
  for(const [remote,expected] of [
    [{},[2,30]], [{delegate_max_parallel:0,subagent_lock_wait_sec:'350'},[1,300]],
    [{delegate_max_parallel:'3',subagent_lock_wait_sec:95},[4,95]],
    [{delegate_max_parallel:'2',subagent_lock_wait_sec:'60'},[2,60]],
    ...[null,'',false,[1],'1s',1.5].map(value=>[{delegate_max_parallel:value,subagent_lock_wait_sec:value},[4,180]])
  ]){
    env.remote=remote;await env.loadBootstrap();
    assert.deepEqual(values(env.state.uiPrefs),expected);
    assert.deepEqual(values(JSON.parse(storage.get(key))),expected);
  }
  console.log('本地与 bootstrap 偏好恢复、越界及非法值归一化通过');
}
testDelegatePrefsRestore().catch(error=>{console.error(error);process.exitCode=1;});
vm.runInNewContext(source.replace('  init();','  Object.assign(globalThis,{renderMarkdown,renderCard,state,reconnectOnClose});'),context);
const {renderMarkdown:md,renderCard,state}=context;
const table=md('| A | B | C |\n| :--- | :---: | ---: |\n| 1 | 2 | 3 |');
assert.match(table,/<div class="md-table-wrap"><table>/);
for(const align of ['left','center','right'])assert.ok(table.includes(`text-align:${align}`));
assert.match(md('4. a\n  - b\n    1. c\n5. d'),/<ol start="4"><li>a<ul><li>b<ol start="1"><li>c<\/li><\/ol><\/li><\/ul><\/li><li>d/);
assert.match(md('> q1\n> q2'),/<blockquote>q1<br>q2<\/blockquote>/);
for(let level=1;level<=6;level++)assert.match(md('#'.repeat(level)+' hello'),new RegExp(`<h${level}>hello`));
const code=md('```js\n<script>\n```\n```py\nprint(2)',123);
assert.ok(code.includes('id="cb_123_0"') && code.includes('data-copy-code="cb_123_1"') && code.includes('print(2)</code>'));
assert.ok(md('```js\nx','another').includes('cb_another_0'));
assert.ok(!code.includes('<script>') && code.includes('&lt;script&gt;'));
assert.ok(!md('[bad](javascript:alert(1))').includes('<a '));
assert.match(md('<script>x</script>\n`**safe**`\n---'),/&lt;script&gt;x&lt;\/script&gt;.*<code class="inline-code">\*\*safe\*\*<\/code>.*<hr>/);
assert.match(md('**Bold** *italic* [link](https://example.com)'),/<strong>Bold<\/strong> <em>italic<\/em> <a href="https:\/\/example.com"/);
state.activeThreadId='thread';
const sample={id:91,role:'assistant',engine:'codex',status:'streaming',content:''};
const trace=events=>renderCard({...sample,tool_events:events},0);
const plan=trace([{title:'Tool: TodoWrite',detail:'{"todos":[{"content":"旧步骤"}]}'},{title:'Tool: update_steps',detail:'{"steps":[{"step":"检查","status":"done"},{"step":"修复","status":"in_progress"}]}'},{title:'Tool: update_focus',output:''}]);
assert.match(plan,/(?:steps-card|is-steps-worklog)[^>]* open/);assert.match(plan,/worklog-plan-pill">⊙ 1\/2 步<\/span>/);assert.match(plan,/plan-in_progress/);assert.doesNotMatch(plan,/已调用|旧步骤|update_focus/);
const shell={title:'Tool: Bash',detail:JSON.stringify({description:'查看状态',command:'echo ok'}),output:JSON.stringify([{type:'text',text:'Created At: a\nCompleted At: b\nCommand exited with code 3.\n\nCommand output:\n\x1b[31mfirst\x1b[0m'},{type:'text',text:'second'}])};
const shellCollapsed=trace([shell]);
const toolDetails=shellCollapsed.match(/<details\b[^>]*data-trace-key="thread_91:tools"[^>]*>[\s\S]*?<\/details>/)?.[0]||'';
assert.ok(toolDetails,'折叠工具明细节点必须存在');
assert.doesNotMatch(toolDetails,/查看状态|first/);
state.traceOpenOverrides.set('thread_91:tools',true);
assert.match(trace([shell]),/查看状态.*exit 3/);assert.doesNotMatch(trace([shell]),/first/);
state.traceOpenOverrides.set('thread_91:step0',true);
assert.match(trace([shell]),/first\nsecond/);assert.doesNotMatch(trace([shell]),/Created At:|\x1b/);
assert.doesNotMatch(trace([{...shell,output:'[exit=0]\nok'}]),/exit 0/);
const edit=trace([{title:'Tool: edit_file',detail:JSON.stringify({file_path:'C:\\repo\\demo.js',Target:'a\nold\nc',Replacement:'a\n<new>\nc'})}]);
for(const part of ['已编辑 demo.js','tool-diff','diff-context"> a','diff-del">-old','diff-add">+&lt;new&gt;','diff-context"> c'])assert.ok(edit.includes(part));
const xml='<USER_REQUEST><command-name>/model</command-name><command-message>model</command-message><command-args>&</command-args></USER_REQUEST><ADDITIONAL_METADATA>隐藏</ADDITIONAL_METADATA><SYSTEM_MESSAGE>隐藏</SYSTEM_MESSAGE>';
const synced=Object.freeze({id:90,role:'user',content:xml});
assert.match(renderCard(synced,0),/command-chip">\/model &amp;<\/span>/);assert.doesNotMatch(renderCard(synced,0),/隐藏|command-name|USER_REQUEST/);assert.equal(synced.content,xml);
assert.doesNotMatch(renderCard({...synced,content:'提问<system-reminder>隐藏</system-reminder><environment_context>隐藏</environment_context>'},0),/隐藏|environment_context/);
assert.match(code,/data-wrap-code="cb_123_0"/);
const message={id:20,role:'assistant',engine:'droid',status:'streaming',thinking:'analysis',content:''};
assert.match(renderCard(message,1),/data-trace-key="thread_20:think" open/);
const dualMessage={...message,thinking:'**重点**\n- 列表\n```js\n<script>\n```',content:'```js\nbody\n```'};
const streamingDual=renderCard(dualMessage,1);
assert.match(streamingDual,/data-trace-key="thread_20:think" open/);
for(const fragment of ['<strong>重点</strong>','<ul><li>列表','&lt;script&gt;', 'id="cb_think_20_0"','id="cb_comm_20_0_0_0"'])assert.ok(streamingDual.includes(fragment));
assert.ok(!streamingDual.includes('<script>'));
state.traceOpenOverrides.set('thread_20:think',true);
const dual=renderCard(dualMessage,1);
state.traceOpenOverrides.delete('thread_20:think');
for(const fragment of ['<strong>重点</strong>','<ul><li>列表','&lt;script&gt;', 'id="cb_think_20_0"','id="cb_comm_20_0_0_0"'])assert.ok(dual.includes(fragment));
assert.ok(!dual.includes('<script>'));
message.content='partial';message.status='error';message.error_text='network error';
const error=renderCard(message,1);
for(const text of ['partial','network error','↻ 重试','↻ 重新生成'])assert.ok(error.includes(text));
assert.ok(!error.includes('thread_20:think" open'));
state.traceOpenOverrides.set('thread_20:think',true);
assert.match(renderCard(message,1),/thread_20:think" open/);
const user=renderCard({id:10,role:'user',content:'> quote\n\n问',attachments:[{name:'图',is_image:true,rel_path:'group/a b.png'}]},0);
assert.match(user,/user-quote-box/);assert.match(user,/\/api\/threads\/thread\/uploads\/group\/a%20b.png/);
const timers=[];context.setTimeout=(fn,delay)=>{const timer={fn,delay};timers.push(timer);return timer;};
context.clearTimeout=timer=>{const index=timers.indexOf(timer);if(index>=0)timers.splice(index,1);};
let tries=0;
for(const delay of [1000,2000,4000,8000,10000,10000]){
  const socket=state.threadWs={}; context.reconnectOnClose(socket,'threadWs','thread','activeThreadId',()=>tries++);
  socket.onclose();const timer=timers.pop();assert.equal(timer.delay,delay);timer.fn();
}
assert.equal(tries,6);state.threadWs=null;state.activeThreadId=null;
console.log('Wave 2 Markdown, message, attachment and reconnect contracts passed');

async function testOptimisticSend(fail) {
  const promptInput={value:'原始草稿',style:{},classList:{add(){},remove(){},toggle(){},contains(){return false;}},appendChild(){},insertBefore(){},removeChild(){}}, calls=[], cardsSeen=[], sockets=[];
  let resolveSend, rejectSend;
  const response=new Promise((resolve,reject)=>{resolveSend=resolve;rejectSend=reject;});
  const harness={...context,crypto:require('node:crypto'),navigator:{},performance:{now:()=>52},promptInput,calls,cardsSeen,sockets,response,
    document:createDocumentStub(id=>id==='promptInput'?promptInput:null),sessionStorage:{setItem(){}},renderFiles:null};
  const setup=`
    rememberModelChoice=()=>{}; renderFiles=renderThreads=renderQuoteTray=syncControlsUI=scrollBottom=showToast=()=>{};
    renderStream=()=>cardsSeen.push(state.messages.map(message=>({...message})));
    connectThreadWs=id=>sockets.push(id);
    apiFetch=(path,options)=>{calls.push([path,JSON.parse(options.body)]);return response;};
    Object.assign(globalThis,{sendOrStop,state});`;
  vm.runInNewContext(source.replace('  init();',setup),harness);
  harness.state.engineAccounts={codex:{active:'default',items:[{id:'default',name:'默认账号'},{id:'work-key',name:'执行账号'}]}};
  // 新契约：只有显式锁定才写入有效子代理账号，未锁定时自动跟随引擎当前账号。
  harness.state.uiPrefs.subagent_account_locks={codex:'work-key'};
  harness.state.uiPrefs.default_subagent_account='work-key';
  Object.assign(harness.state.uiPrefs,{delegate_max_parallel:2,subagent_lock_wait_sec:60});
  const sending=harness.sendOrStop();
  assert.equal(promptInput.value,'');assert.equal(cardsSeen[0][0].content,'原始草稿');
  assert.equal(cardsSeen[0][1].status,'streaming');
  assert.equal(calls.length,1);assert.equal(calls[0][0],'/api/threads/new/send');
  assert.ok(!('mode' in calls[0][1]));
  assert.equal(calls[0][1].default_subagent_account,'work-key');
  assert.equal(calls[0][1].delegate_max_parallel,2);
  assert.equal(calls[0][1].subagent_lock_wait_sec,60);
  if(fail)rejectSend(new Error('offline'));
  else resolveSend({thread:{id:'created'},user_message:{id:1},assistant_message:{id:2}});
  await sending;
  if(fail){assert.equal(promptInput.value,'原始草稿');assert.equal(harness.state.messages.length,0);}
  else{assert.equal(harness.state.messages[0].id,1);assert.equal(harness.state.messages[1].id,2);assert.equal(sockets.at(-1),'created');}
}
async function testRunningComposer(mode,outcome){
  const nodes=new Map(), calls=[], notices=[], sockets=[], released=[];
  const attachment={name:'续聊.png',type:'image/png',size:1};
  const element=id=>{
    if(!nodes.has(id)) nodes.set(id,{...createElementStub(),value:''});
    return nodes.get(id);
  };
  let resolve,reject;
  const response=new Promise((yes,no)=>{resolve=yes;reject=no;});
  const harness={...context,crypto:require('node:crypto'),document:createDocumentStub(element),matchMedia:()=>({matches:false}),calls,sockets,notices,response,released};
  vm.runInNewContext(source.replace('  init();',`
    rememberModelChoice=renderThreads=renderStream=renderFiles=scrollBottom=()=>{};
    showToast=text=>notices.push(text);connectThreadWs=id=>sockets.push(id);
    releasePreview=file=>released.push(file);encodeFile=async file=>({name:file.name,data:'YQ=='});
    apiFetch=(path,options)=>{calls.push([path,JSON.parse(options.body)]);return response;};
    Object.assign(globalThis,{state,composerKeydown,syncComposerActions,runningAction,queueFiles,currentFiles:()=>files});`),harness);
  const state=harness.state, input=element('promptInput');
  state.engineAccounts={codex:{active:'default',items:[{id:'default',name:'默认账号'},{id:'work-key',name:'执行账号'}]}};
  state.uiPrefs.subagent_models={codex:{account:'work-key'}};
  // 新契约：账号必须显式锁定才随发送载荷下发，仅存子代理模型条目不算锁定。
  state.uiPrefs.subagent_account_locks={codex:'work-key'};
  state.activeThreadId='t';
  assert.equal(harness.runningAction({active_turn_id:1,supports_interrupt:true}),'queue');
  state.turnControls=true;
  for(const [thread,expected] of [
    [{supports_steer:true},'queue'],
    [{active_turn_id:1,running_input_mode:'steer'},'steer'],
    [{active_turn_id:1,supports_steer:true,running_input_mode:'interrupt'},'steer'],
    [{active_turn_id:1,running_input_mode:'interrupt'},'interrupt'],
    [{active_turn_id:1,supports_interrupt:true},'interrupt'],
    [{active_turn_id:1},'queue']
  ]) assert.equal(harness.runningAction(thread),expected);
  state.activeThread={id:'t',running:true,active_turn_id:1,supports_steer:mode==='steer'||mode==='queue'&&outcome==='started',supports_interrupt:mode==='interrupt'};
  state.messages=[{id:1,status:'streaming'}];
  const enter=()=>harness.composerKeydown({key:mode==='queue'&&outcome==='started'?'Tab':'Enter',preventDefault(){}});
  harness.syncComposerActions();assert.equal(element('stopBtn').hidden,false);assert.equal(element('sendBtn').hidden,true);
  await enter();assert.equal(calls.length,0);
  const draft=mode==='interrupt'?'  追加任务  ':'追加任务';
  input.value=draft;
  if(mode==='interrupt')harness.queueFiles([attachment]);
  harness.syncComposerActions();assert.equal(element('queueBtn').hidden,false);
  for(const event of [{key:'Enter',isComposing:true},{key:'Enter',keyCode:229},{key:'Tab',isComposing:true},{key:'Enter',shiftKey:true}]){
    harness.composerKeydown({...event,preventDefault(){throw Error('不应拦截选词或换行');}});
    assert.equal(calls.length,0);
  }
  assert.match(element('turnHint').textContent,state.activeThread.supports_steer?/Enter 追加/:mode==='interrupt'?/Enter 打断当前轮并续聊/:/当前对话暂不支持同轮追加，将排队发送/);
  const pending=enter();assert.equal(input.value,'');assert.equal(state.messages.length,1);
  if(mode==='interrupt')await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,1);assert.equal(calls[0][0],mode==='interrupt'?'/api/threads/t/send-with-files':'/api/threads/t/send');assert.equal(calls[0][1].mode,mode);
  if(mode==='interrupt'){
    assert.equal(calls[0][1].turn_id,1);assert.equal(calls[0][1].request_id,undefined);
    assert.equal(calls[0][1].attachments[0].name,attachment.name);
    assert.ok(notices.includes('正在打断当前轮并续聊…'));
  }
  assert.equal(calls[0][1].default_subagent_account,'work-key');
  await enter();assert.equal(calls.length,1);
  const queued=outcome==='queued', thread={id:'t',running:true,queued_count:+queued,queued_turns:queued?[{id:'q',text:'追加任务'}]:[]};
  if(outcome==='failure'){input.value='后来输入';reject(new Error('离线'));}
  else if(mode==='steer')resolve({turn_id:1,instruction:{id:calls[0][1].request_id,text:'追加任务',status:'waiting'}});
  else resolve({queued,thread,...(queued?{}:{user_message:{id:2},assistant_message:{id:3,status:'streaming'}}),
    ...(mode==='interrupt'?{interrupted:true,interrupted_turn_id:1}:{})});
  await pending;
  assert.equal(calls.length,1);
  if(outcome==='failure'){
    assert.equal(input.value,draft+'\n后来输入');assert.equal(state.messages.length,1);
    if(mode==='interrupt'){assert.equal(harness.currentFiles()[0],attachment);assert.deepEqual(released,[]);}
    return;
  }
  if(mode==='steer'){assert.equal(calls[0][1].turn_id,1);assert.equal(state.messages.length,1);assert.equal(state.messages[0].status,'streaming');assert.equal(state.messages[0].instructions[0].status,'waiting');return;}
  assert.equal(state.activeThread.id,'t');assert.equal(state.activeThread.running,true);assert.equal(state.activeThread.queued_count,+queued);assert.deepEqual(state.activeThread.queued_turns,thread.queued_turns);assert.equal(state.threads[0].id,'t');assert.equal(state.threads[0].running,true);assert.equal(state.threads[0].queued_count,+queued);assert.deepEqual(state.threads[0].queued_turns,thread.queued_turns);
  if(queued){assert.doesNotMatch(element('queueTray').innerHTML,/data-promote-queue=/);assert.equal(state.messages.length,1);assert.ok(notices.includes('已排队'));}
  else {
    assert.equal(state.messages.length,3);assert.equal(sockets.at(-1),'t');
    assert.equal(state.messages[0].status,mode==='interrupt'?'cancelled':'done');
    if(mode==='interrupt'){
      assert.equal(state.messages[2].status,'streaming');assert.deepEqual(released,[attachment]);
      assert.ok(notices.includes('已打断当前轮，正在续聊'));
    }
  }
}
async function testQueueEvents(){
  const tray={classList:{}}, harness={...context,WebSocket:class {},location:{protocol:'https:',host:'localhost'},
    document:createDocumentStub(id=>id==='queueTray'?tray:null)};
  vm.runInNewContext(source.replace('  init();',`
    renderStream=renderThreads=scrollBottom=()=>{};
    Object.assign(globalThis,{connectThreadWs,state});`),harness);
  const state=harness.state;
  state.activeThreadId='active';state.activeThread={id:'active',running:true};
  harness.connectThreadWs('active');
  const deliver=event=>state.threadWs.onmessage({data:JSON.stringify(event)});
  await deliver({type:'queue_updated',queued_turns:[{id:'one',text:'待发'},{id:'two',text:'<草稿>'}],queue_paused:true});
  assert.equal(state.threads[0].queued_count,2);assert.equal(tray.hidden,false);
  assert.match(tray.innerHTML,/已暂停自动续发/);assert.match(tray.innerHTML,/data-clear-queue="1"/);assert.match(tray.innerHTML,/&lt;草稿&gt;/);
  const started={type:'queued_turn_started',thread:{id:'active',running:true,queued_count:0,queued_turns:[]},user_message:{id:5},assistant_message:{id:6,status:'streaming'}};
  await deliver(started);await deliver(started);
  assert.equal(state.messages.length,2);assert.equal(state.threads[0].queued_count,0);assert.equal(tray.hidden,true);
}
async function testLiveModelChoice(){
  const calls=[], replies=[];
  const h={...context,calls,replies,clearTimeout,document:{...createDocumentStub(),hidden:true,visibilityState:"hidden"}};
  vm.runInNewContext(source.replace('  init();',`
    saveUiPrefs=syncControlsUI=renderThreads=renderStream=scrollBottom=()=>{};
    conversationData=async()=>({thread:{id:'t',preferred_engine:'old',preferred_model:'stale'}});
    apiFetch=(path,opts)=>{calls.push(JSON.parse(opts.body));return new Promise(r=>replies.push(r));};
    Object.assign(globalThis,{state,chooseEngine,loadThread,pendingChoices});`),h);
  const s=h.state;s.activeThreadId='t';s.activeThread={id:'t'};
  s.engines=[{id:'one'},{id:'two'}];s.uiPrefs.engine_models={one:{model:'first'},two:{model:'latest'}};
  h.chooseEngine('one');h.chooseEngine('two');
  assert.equal(s.activeThread.preferred_model,'latest');assert.equal(calls.length,1);
  await h.loadThread('t',false);assert.equal(s.selectedModel,'latest');assert.equal(s.selectedEngine,'two');
  replies.shift()();await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls.map(c=>c.preferred_model),['first','latest']);
  replies.shift()();await h.pendingChoices.get('t').done;
}
Promise.all([testLiveModelChoice(),testQueueEvents(),testOptimisticSend(false),testOptimisticSend(true),testRunningComposer('queue','queued'),testRunningComposer('queue','failure'),testRunningComposer('queue','started'),testRunningComposer('steer','started'),testRunningComposer('interrupt','started'),testRunningComposer('interrupt','failure')])
  .then(()=>console.log('空闲直发、三档运行态、附件及草稿恢复契约通过'))
  .catch(error=>{console.error(error);process.exitCode=1;});

const chip=md('[x](file:///C:/my%20dir/http_routes.py#L10-L20)');
const highlighted=md('```js\nconst n = 42; // 说明\n"<x>"\n```');
for(const kind of ['kw','num','com','str'])assert.ok(highlighted.includes(`class="tok-${kind}"`));
assert.equal(highlighted.match(/<code [^>]*>(.*?)<\/code>/s)[1].replace(/<[^>]+>/g,''),'const n = 42; // 说明\n&quot;&lt;x&gt;&quot;');
for(const [prefix,kind] of [['+','diff-add'],['-','diff-del'],['@@','tok-meta']])assert.ok(md('```patch\n'+prefix+'test\n```').includes(`class="${kind}">${prefix}test`));
assert.match(md('> [!tip] 同行\n> 第二行'),/md-alert is-tip.*技巧.*同行<br>第二行/);
assert.match(md('- [x] 完成\n- [ ] 待办'),/disabled checked><span>完成.*disabled><span>待办/);
assert.match(md('| A |\n| --- |\n| x<br />y |'),/x<br>y/);
assert.match(md('~~删~~ <kbd>Esc</kbd> \\$5 \\*'),/<del>删<\/del> <kbd class="nc-kbd mono">Esc<\/kbd> \$5 \*/);
assert.match(md('https://example.com/docs），继续'),/docs<\/a>），继续/);
assert.match(md('[**文档**](https://example.com)'),/<strong>文档<\/strong><\/a>/);
assert.match(md('[`app.js`](file:///tmp/x.js#L10)'),/data-copy-path="\/tmp\/x.js:10".*inline-code">app.js/);
assert.match(md('[记录](conversation://uuid)'),/class="md-file-chip" href="conversation:\/\/uuid"/);
assert.match(md('![图](/static/icon.svg)'),/data-preview><img src="\/static\/icon.svg" alt="图" loading="lazy"/);
assert.doesNotMatch(md('![图](javascript:bad) <img src=x> <iframe>'),/<img|<iframe/);
for(const input of ['$$x\n+y$$','\\[x\n+y\\]'])assert.match(md(input),/class="math-tex is-block" data-display="1" data-tex="x\n\+y"/);
for(const input of ['$x+1$','\\(x+1\\)'])assert.match(md(input),/data-display="0" data-tex="x\+1"/);
for(const input of ['$5 到 $10','$123$','`$$x$$`','```js\n$$x$$\n```'])assert.doesNotMatch(md(input),/class="math-tex/);
const diagram=md('```mermaid\ngraph TD\nA-->B\n```',22);
for(const part of ['code-card mermaid-card','data-toggle-mermaid="cb_22_0"','data-copy-code="cb_22_0"','data-mermaid-src="graph TD\nA--&gt;B"','id="cb_22_0"'])assert.ok(diagram.includes(part));
assert.match(md('```xml\n<svg></svg>\n```'),/data-preview-svg=/);
assert.match(renderCard({role:'user',id:928,content:'> 引用\n\n`code` https://example.com\n```js\nconst x=1\n```'},0),/user-quote-box.*inline-code.*<a href=.*<pre><code>.*tok-kw/s);
assert.match(chip,/data-copy-path="C:\/my dir\/http_routes.py:10-20"/);assert.match(chip,/L10–20/);assert.match(chip,/http_routes.py/);assert.ok(!chip.includes('href='));
assert.ok(!md('`[a](file:///tmp/a)`').includes('md-file-chip'));assert.ok(!md('[a](file:///tmp/%00bad)').includes('md-file-chip'));
