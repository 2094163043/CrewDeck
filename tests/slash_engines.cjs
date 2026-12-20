'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../static/app.js'),'utf8');
const input={value:'',selectionStart:0,selectionEnd:0,style:{},attrs:{},focus(){},setAttribute(name,value){this.attrs[name]=String(value);},removeAttribute(name){delete this.attrs[name];},setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;}};
const menu={hidden:true,scrollTop:0,rebuilds:0,scrollIntoViewCalls:[],options:new Map(),html:''};
Object.defineProperty(menu,'innerHTML',{get(){return menu.html;},set(value){
  menu.html=String(value);menu.rebuilds++;menu.options.clear();
  for(const match of menu.html.matchAll(/<button\b[^>]*\bid="([^"]+)"[^>]*\bdata-slash="([^"]*)"[^>]*\baria-selected="([^"]*)"/g)){
    const attrs={id:match[1],'data-slash':match[2],'aria-selected':match[3]};
    const el={id:match[1],dataset:{slash:match[2]},attrs,setAttribute(name,value){attrs[name]=String(value);},getAttribute(name){return attrs[name];},scrollIntoView(opts){menu.scrollIntoViewCalls.push({id:el.id,opts});}};
    menu.options.set(el.id,el);
  }
}});
menu.querySelectorAll=selector=>selector==='[data-slash]'?[...menu.options.values()]:[];
const popup={hidden:true};
const calls=[],toasts=[],sheets=[];
let offline=false,compactResult={mode:'native',engine:'agy',summary:'保留结论'};
const officialAgy=[
  ['goal','持续执行，直到指定目标完全达成。'],
  ['compact','立即压缩当前会话（总结历史内容以释放上下文窗口）。','native_compact','native'],
  ['schedule','按周期计划或一次性定时执行指令。'],
  ['browser','调用浏览器智能体处理网页任务。'],
  ['plan','执行任务前先制定详细计划。'],
  ['grill-me','通过交互式问答对齐方案细节。'],
  ['teamwork','调用多智能体协作团队自主完成大型项目。'],
  ['learn','总结近期经验或修正项，沉淀为可复用的技能或规则。'],
  ['boost','调用 Boost 多智能体编排器深度处理复杂任务。'],
  ['agy-customizations','加载 Antigravity 定制系统参考指南（规则、技能、插件、Hooks 与 MCP）。','native_passthrough','skill'],
  ['antigravity-guide','查询 Google Antigravity（CLI、桌面端、IDE 与 SDK）官方使用与配置指南。','native_passthrough','skill'],
  ['run-workflow','编写并运行编排多智能体并行与流水线任务的 Python 工作流脚本。','native_passthrough','skill'],
  ['swarm','启动多智能体集群在共享消息板上并行协作与交叉核验。']
];
const expectedWebNames=['/relay','/remind'];
const liveCommands=[
  ...officialAgy.map(([name,description,execution='native_passthrough',source='native'])=>({name:'/'+name,description,execution,source,aliases:[]})),
  {name:'/kdocs',aliases:['/docs'],source:'skill',execution:'native_passthrough',description:'查询官方文档'},
  {name:'/diff',source:'web',execution:'web_action',description:'网页差异'},
  {name:'/fork',source:'terminal',execution:'terminal_only',description:'终端占位'}
];
const ctx={performance,setInterval,clearInterval,setTimeout:fn=>fn(),Blob,URL,navigator:{},window:{addEventListener(){}},localStorage:{getItem:()=>null},document:{addEventListener(){},head:{append(){},appendChild(){}},querySelector:()=>null,querySelectorAll:()=>[],body:{classList:{toggle(){},add(){},remove(){}},dataset:{},appendChild(){}},createElement:()=>({dataset:{},style:{},classList:{add(){},remove(){},toggle(){}},setAttribute(){},removeAttribute(){},addEventListener(){},appendChild(){},querySelector:()=>null,querySelectorAll:()=>[],click(){},remove(){}}),getElementById:id=>({promptInput:input,slashMenu:menu,composerSuggest:popup})[id]||menu.options.get(id)||null},toasts,sheets,
  async request(path,opts={}){
    calls.push({path,method:opts.method,body:opts.body && JSON.parse(opts.body),silent:opts.silent});
    if(path.startsWith('/api/slash-commands')){
      if(offline)throw Error('HTTP 404');
      const engine=new URL(path,'http://localhost').searchParams.get('engine');
      return {cli_label:'测试 CLI',discovery:{runtime:true,skills_count:4},commands:engine?.startsWith('custom_')?[]:liveCommands};
    }
    if(path.endsWith('/compact'))return compactResult;
    throw Error('模拟网络中断');
  }};
vm.runInNewContext(source.replace('  init();',`showToast=text=>toasts.push(text);openSheet=(title,html)=>sheets.push(html);apiFetch=request;
storeDraft=syncComposerActions=rememberModelChoice=renderThreads=renderFiles=renderStream=scrollBottom=connectThreadWs=renderQuoteTray=()=>{};
Object.assign(globalThis,{state,cards,detailCache,layoutCompactCards,drawMeter,compactFromComposer,setComposerFiles(next){files=Array.isArray(next)?next:[];},switchThread(id){navigation++;state.activeThreadId=id;state.activeThread={id};state.compactEvents=[];state.compactionStatus=null;},showSlashHelp,showSlashMenu,acceptSlash,composerKeydown,submitComposer,refreshSlashDirectory});`),ctx);
const {state}=ctx;
function type(value,caret=value.length){input.value=value;input.selectionStart=caret;input.selectionEnd=caret;ctx.showSlashMenu();return menu.innerHTML;}
function key(name){ctx.composerKeydown({key:name,preventDefault(){}});}
async function submit(value){type(value);await ctx.submitComposer();}
async function sent(value,canonical=value){await submit(value);const call=calls.at(-1);assert.equal(call.path,'/api/threads/t/send');assert.equal(call.method,'POST');assert.equal(call.body.text,canonical);assert.equal(call.body.native_slash,true);}
(async()=>{
  Object.assign(state,{selectedEngine:'agy',workspaceDir:'/工作区',activeThreadId:null,activeThread:null,messages:[],slashCaps:{compact:true,diff:true}});
  await ctx.refreshSlashDirectory();assert.equal(calls.length,0);
  // 离线回退严格保持官方图 2 的 AGY 顺序、中文释义与干净名称。
  const fallbackHtml=type('/');
  assert.deepEqual([...fallbackHtml.matchAll(/data-slash="([^"]+)"/g)].map(match=>match[1]),[...officialAgy.map(row=>'/'+row[0]),...expectedWebNames]);
  for(const [name,description] of officialAgy){
    assert.match(fallbackHtml,new RegExp(`data-slash="/${name}"[^>]*>.*?<strong>${name}</strong><span title="${description.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}">${description}</span>`));
  }
  assert.doesNotMatch(fallbackHtml,/slash-badge|<small|工具原生|仅终端|网页工作台|aria-disabled/);
  assert.equal((fallbackHtml.match(/class="slash-ico"/g)||[]).length,officialAgy.length+expectedWebNames.length);
  assert.match(fallbackHtml,/<svg[^>]*stroke="currentColor"[^>]*fill="none"[^>]*stroke-width="1\.65"/);
  assert.doesNotMatch(fallbackHtml,/<strong>\/goal<\/strong>/);
  assert.match(type('/compac'),/data-slash="\/compact"/);assert.doesNotMatch(menu.innerHTML,/请先发送消息|aria-disabled/);
  key('Enter');assert.equal(input.value,'/compact ');assert.equal(popup.hidden,true);
  type('/compact');await submit('/compact');assert.equal(input.value,'/compact');assert.equal(toasts.pop(),'请先发送消息');
  type('/compac');ctx.acceptSlash('/compact',true);assert.equal(input.value,'/compact ');assert.equal(toasts.length,0);

  state.activeThreadId='t';state.activeThread={running:false};
  // 以下上下文压缩卡片、仪表盘、并发压缩与跨会话测试保持原有覆盖。
  state.activeThread.running=false;await submit('/compact 保留结论');assert.equal(menu.hidden,true);
  assert.deepEqual(calls.pop(),{path:'/api/threads/t/compact',method:'POST',silent:undefined,body:{engine:'agy',instructions:'保留结论',fallback_web:true}});assert.match(toasts.pop(),/工具原生压缩已完成/);
  const event=state.compactEvents.at(-1);assert.match(event.id,/^local-/);assert.equal(event.summary,'保留结论');assert(event.duration_ms>=0);
  const nodes=[],stream={append:node=>nodes.push(node),prepend:node=>nodes.unshift(node)};
  ctx.cards.set(5,{node:{}});ctx.layoutCompactCards(stream,[{...event,after_msg_id:4},{...event,after_msg_id:8}],null,new Set());
  assert.equal(nodes.length,1);assert.equal(nodes[0].className,'compact-divider');assert.match(nodes[0].innerHTML,/<details><summary>查看压缩说明[\s\S]*保留结论/);
  const pop={};ctx.drawMeter({pop,kind:'context',messages:[]});assert.match(pop.innerHTML,/最近压缩：/);
  const status={source:'native_transcript',mode:'native',compact_count:3,compacted_turns:8,
    pre_tokens:378791,post_tokens:5283,refreshed_after_compact:false};
  compactResult={mode:'native',engine:'agy',compaction_status:status};
  await ctx.compactFromComposer();
  assert.equal(state.compactionStatus,status);assert.equal(state.compactEvents.length,1);assert.equal(state.compactEvents[0],event);
  ctx.drawMeter({pop,kind:'context',messages:[]});assert.match(pop.innerHTML,/共 3 次 · 已压缩前 8 轮（378\.8k → 5\.3k）/);
  const savedEvent={id:7,after_msg_id:5,mode:'native',summary:'保留结论',duration_ms:40,created_at:1796323435};
  compactResult={mode:'native',event:savedEvent,compact_events:[savedEvent],compaction_status:status};
  await ctx.compactFromComposer();assert.equal(state.compactEvents.length,1);assert.equal(state.compactEvents[0],savedEvent);
  let finish;compactResult=new Promise(resolve=>{finish=resolve;});state.activeThread.title='原会话';
  const pending=ctx.compactFromComposer();assert(state.compactingThreads.has('t'));assert.match(toasts.pop(),/正在压缩上下文/);
  ctx.layoutCompactCards(stream,[],state.compactingThreads.get('t'),new Set());assert.equal(nodes.at(-1).className,'compact-pending');
  const before=calls.length;await ctx.compactFromComposer();assert.equal(calls.length,before);
  ctx.switchThread('other');ctx.detailCache.set('/api/threads/t',{});finish({mode:'native'});await pending;
  assert.match(toasts.pop(),/「原会话」工具原生压缩已完成/);assert(!state.compactingThreads.has('t'));assert(!ctx.detailCache.has('/api/threads/t'));assert.equal(state.compactEvents.length,0);ctx.switchThread('t');
  for(const result of [{mode:'web_fallback',message:'网页摘录完成'},{message:'旧版摘录完成'}]){compactResult=result;await submit('/compress');assert.equal(toasts.pop(),result.message);}

  // 动态目录只保留 native 与 skill，并保持后端顺序；网页及终端项绝不出现在菜单中。
  state.slashCaps.discovery=true;await ctx.refreshSlashDirectory();assert.equal(calls.at(-1).silent,true);assert.match(decodeURIComponent(calls.at(-1).path),/engine=agy&workspace_dir=\/工作区/);
  const liveHtml=type('/');
  assert.deepEqual([...liveHtml.matchAll(/data-slash="([^"]+)"/g)].map(match=>match[1]),[...liveCommands.filter(row=>['native','skill'].includes(row.source)).map(row=>row.name),...expectedWebNames]);
  assert.doesNotMatch(liveHtml,/slash-badge|aria-disabled|data-slash="\/(diff|fork)"/);
  assert.match(type('/kdoc'),/data-slash="\/kdocs"/);key('Escape');assert.equal(popup.hidden,true);

  // 选中命令只补全并等待参数；再次 Enter 或带参提交均原样直传官方上游。
  for(const name of ['/goal','/plan','/grill-me','/kdocs']){
    type(name.slice(0,-1));key('Tab');assert.equal(input.value,name+' ');assert.equal(popup.hidden,true);
  }
  type('/go');ctx.acceptSlash('/goal',true);assert.equal(input.value,'/goal ');await sent('/goal');
  await sent('/goal 完成迁移');await sent('/plan 梳理架构');await sent('/kdocs 查文档');await sent('/docs 查文档','/kdocs 查文档');await sent('/plugin list');
  type('/plan /gr');assert.match(menu.innerHTML,/data-slash="\/grill-me"/);key('Tab');assert.equal(input.value,'/plan /grill-me ');
  await sent('/plan /grill-me 对齐约束');
  ctx.showSlashHelp();const help=sheets.pop();assert.match(help,/官方上游命令与技能/);assert.match(help,/\/plan/);assert.doesNotMatch(help,/网页工作台命令|仅原生终端命令|\/diff|\/fork/);

  // 已保存的空闲云端会话中，对唯一 /compact 词按 Enter 才直接触发原生压缩。
  compactResult={mode:'native',engine:'agy',summary:'直接压缩'};const compactStart=calls.length;type('/compac');key('Enter');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,compactStart+1);assert.equal(calls.at(-1).path,'/api/threads/t/compact');assert.equal(input.value,'');
  type('/compact');ctx.acceptSlash('/compact',false);assert.equal(input.value,'/compact ');assert.equal(calls.length,compactStart+1);

  state.selectedEngine='codex';type('/rev');assert.match(menu.innerHTML,/data-slash="\/review"/);assert.doesNotMatch(menu.innerHTML,/aria-disabled/);key('Escape');assert.equal(popup.hidden,true);
  await ctx.refreshSlashDirectory(true);await sent('/review 关注并发');
  for(const driver of ['pi','kimi','muse','openclaw','custom_acme']){
    state.selectedEngine=driver;await ctx.refreshSlashDirectory(true);
    if(driver.startsWith('custom_')){type('/');assert.equal(menu.hidden,false);assert.match(menu.innerHTML,/data-slash="\/relay"/);assert.match(menu.innerHTML,/data-slash="\/remind"/);}
    else{await ctx.refreshSlashDirectory(true);}
  }
  for(const driver of ['custom_alpha','custom_beta']){state.selectedEngine=driver;await ctx.refreshSlashDirectory(true);type('/');assert.equal(menu.hidden,false);assert.match(menu.innerHTML,/data-slash="\/relay"/);assert.match(menu.innerHTML,/data-slash="\/remind"/);}
  type('/');assert.equal(menu.hidden,false);assert.match(menu.innerHTML,/data-slash="\/relay"/);assert.match(menu.innerHTML,/data-slash="\/remind"/);assert.equal(popup.hidden,false);
  state.selectedEngine='agy';offline=true;const count=toasts.length;await ctx.refreshSlashDirectory(true);assert.equal(toasts.length,count);assert.match(type('/compac'),/\/compact/);
  assert.equal(menu.hidden,false);ctx.showSlashHelp();assert.match(sheets.pop(),/官方上游命令与技能/);
  for(const token of ['goal','grill-me','teamwork','boost','schedule','browser','swarm'])assert.match(type('/'+token),new RegExp(`data-slash="/${token}"`));
  for(const action of ['openDiffSheet','openRulesSheet','openWorktree','openDotsSheet','openContextBreakdownSheet','showSlashUsage'])assert.equal(typeof ctx.window.TailWorkbenchActions?.[action],'function');

  // 文中与行尾斜杠均按光标局部补全，保留前后文且复用已有空格。
  offline=false;state.selectedEngine='agy';await ctx.refreshSlashDirectory(true);
  for(const [raw,expected] of [['bug /pl','bug /plan '],['帮我看看/pl','帮我看看/plan '],['这段代码，/pl','这段代码，/plan ']]){
    type(raw);assert.equal(menu.hidden,false,raw+' 应弹出命令菜单');key('Enter');
    assert.equal(input.value,expected);assert.equal(input.selectionStart,expected.length);
  }
  const inline='先看下 /pl 再改代码', inlineCaret=inline.indexOf('/pl')+3;
  type(inline,inlineCaret);assert.equal(menu.hidden,false);key('Enter');
  assert.equal(input.value,'先看下 /plan 再改代码');assert.equal(input.selectionStart,input.value.indexOf('再改代码'));
  assert.equal(input.value[input.selectionStart-1],' ');assert.doesNotMatch(input.value,/  +/u);
  input.selectionStart=inlineCaret;input.selectionEnd=inlineCaret+1;ctx.showSlashMenu();assert.equal(menu.hidden,true);

  // URL、英文/数字路径及双斜杠不得被识别为命令菜单。
  for(const value of ['https://a.com','http:/','src/app.js','a/b','2026/12','./scripts','../app','~/dir','foo//bar']){
    type(value);assert.equal(menu.hidden,true,value+' 不应弹出命令菜单');
  }

  // 附件与引用只影响特殊命令的独立性，不再屏蔽普通斜杠菜单。
  ctx.setComposerFiles([{name:'note.txt',type:'text/plain',size:1}]);type('bug /pl');assert.equal(menu.hidden,false);key('Enter');assert.equal(input.value,'bug /plan ');ctx.setComposerFiles([]);
  state.quotes=[{text:'引用上下文'}];type('/pl');assert.equal(menu.hidden,false);key('Enter');assert.equal(input.value,'/plan ');state.quotes=[];

  // 非独立 /compact 仅补全；独立命令仍直接调用压缩接口。
  const compactBefore=calls.length;type('帮我看看 /compac');key('Enter');
  assert.equal(input.value,'帮我看看 /compact ');assert.equal(calls.length,compactBefore);
  ctx.setComposerFiles([{name:'note.txt',type:'text/plain',size:1}]);type('/compac');key('Enter');
  assert.equal(input.value,'/compact ');assert.equal(calls.length,compactBefore);ctx.setComposerFiles([]);
  compactResult={mode:'native',engine:'agy',summary:'独立压缩'};type('/compac');key('Enter');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,compactBefore+1);assert.equal(calls.at(-1).path,'/api/threads/t/compact');assert.equal(input.value,'');

  // 文中 /relay、/remind 无论回车或点击都只补全，不清草稿、不弹窗、不发请求。
  const specialCalls=[],specialBefore=calls.length;
  ctx.window.TailAIWaitRelay={openRelayModal(){specialCalls.push('relay');},openReminderSettingsModal(){specialCalls.push('remind');}};
  for(const [partial,canonical] of [['/rel','/relay'],['/rem','/remind']]){
    for(const viaClick of [false,true]){
      const raw='帮我看看 '+partial;type(raw);ctx.acceptSlash(canonical,!viaClick,viaClick);
      assert.equal(input.value,'帮我看看 '+canonical+' ');assert.deepEqual(specialCalls,[]);assert.equal(calls.length,specialBefore);
    }
  }
  state.quotes=[{text:'引用上下文'}];type('/rel');key('Enter');assert.equal(input.value,'/relay ');assert.deepEqual(specialCalls,[]);state.quotes=[];

  // codex 离线目录仍可识别中文标点后的 /review。
  state.selectedEngine='codex';offline=true;await ctx.refreshSlashDirectory(true);type('这段代码，/rev');assert.equal(menu.hidden,false);key('Enter');assert.equal(input.value,'这段代码，/review ');
  // 斜杠候选菜单滚动保持：轮询/同查询刷新/异步目录返回均不得重建 DOM 或把 scrollTop 弹回顶部。
  offline=false;state.selectedEngine='agy';await ctx.refreshSlashDirectory(true);
  ctx.document.activeElement=input;
  type('/');menu.scrollTop=180;
  const rebuildsBefore=menu.rebuilds, htmlBefore=menu.innerHTML;
  menu.scrollIntoViewCalls.length=0;
  ctx.showSlashMenu(false);
  assert.equal(menu.rebuilds,rebuildsBefore,'showSlashMenu(false) 不应重建相同 DOM');
  assert.equal(menu.innerHTML,htmlBefore);
  assert.equal(menu.scrollTop,180,'showSlashMenu(false) 不应重置 scrollTop');
  assert.equal(menu.scrollIntoViewCalls.length,0,'被动刷新不应触发 scrollIntoView');
  ctx.showSlashMenu(true);
  assert.equal(menu.rebuilds,rebuildsBefore,'同查询 showSlashMenu(true) 不应重建 DOM');
  assert.equal(menu.scrollTop,180,'同查询 showSlashMenu(true) 不应重置 scrollTop');
  assert.equal(menu.scrollIntoViewCalls.length,0);
  await ctx.refreshSlashDirectory(true);
  assert.equal(menu.rebuilds,rebuildsBefore,'异步 refreshSlashDirectory 不应重建相同 DOM');
  assert.equal(menu.scrollTop,180,'异步 refreshSlashDirectory 不应重置 scrollTop');
  assert.equal(menu.scrollIntoViewCalls.length,0,'异步目录返回不应触发 scrollIntoView');

  // 键盘导航：原地更新 aria-selected 并滚动到目标项，但不重置列表 scrollTop。
  key('ArrowDown');
  assert.equal(menu.rebuilds,rebuildsBefore,'ArrowDown 应原地更新而非重建 DOM');
  assert.equal(menu.scrollTop,180,'ArrowDown 不应重置 scrollTop');
  assert.equal(menu.options.get('slash-opt-0').getAttribute('aria-selected'),'false');
  assert.equal(menu.options.get('slash-opt-1').getAttribute('aria-selected'),'true');
  assert.equal(input.attrs['aria-activedescendant'],'slash-opt-1');
  assert.deepEqual(menu.scrollIntoViewCalls.map(call=>call.id),['slash-opt-1']);
  assert.equal(menu.scrollIntoViewCalls[0].opts.block,'nearest');
  menu.scrollIntoViewCalls.length=0;
  key('ArrowUp');
  assert.equal(menu.rebuilds,rebuildsBefore,'ArrowUp 应原地更新而非重建 DOM');
  assert.equal(menu.scrollTop,180,'ArrowUp 不应重置 scrollTop');
  assert.equal(menu.options.get('slash-opt-0').getAttribute('aria-selected'),'true');
  assert.equal(menu.options.get('slash-opt-1').getAttribute('aria-selected'),'false');
  assert.equal(input.attrs['aria-activedescendant'],'slash-opt-0');
  assert.deepEqual(menu.scrollIntoViewCalls.map(call=>call.id),['slash-opt-0']);

  // 输入新的过滤词属于查询变化：重置选中项与滚动位置。
  const rebuildsBeforeFilter=menu.rebuilds;
  const filtered=type('/co');
  assert.match(filtered,/data-slash="\/compact"/);
  assert.equal(menu.rebuilds,rebuildsBeforeFilter+1,'查询变化应重建候选列表');
  assert.equal(menu.scrollTop,0,'查询变化应重置 scrollTop');
  assert.equal(menu.options.get('slash-opt-0').getAttribute('aria-selected'),'true');
  assert.equal(input.attrs['aria-activedescendant'],'slash-opt-0');

  console.log('官方上游目录、干净渲染、补全直传、动态发现、离线回退、压缩、全局动作、文中斜杠补全及候选菜单滚动保持均通过');
})().catch(error=>{console.error(error);process.exitCode=1;});
