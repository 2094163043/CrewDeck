'use strict';
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const read=name=>fs.readFileSync(require.resolve('../static/'+name),'utf8');
// 不生成构建产物，直接拼接待验源码模块，确保专项测试覆盖尚未打包的编辑附件实现。
const source70=read('src/70_pty_bootstrap.js'),bundled=read('app.js');
const replaceEditModule=script=>{
  // 构建产物会剔除纯注释行，改用函数定义与变量声明作为源码边界标记。
  const start=script.indexOf('  function restoreOption(available, options = {}){'),end=script.indexOf("  let pointerKind=",start);
  const sourceStart=source70.indexOf('  function restoreOption(available, options = {}){'),sourceEnd=source70.indexOf("  let pointerKind=",sourceStart);
  if(start<0||end<0||sourceStart<0||sourceEnd<0)throw Error('未找到编辑重发源码边界');
  return script.slice(0,start)+source70.slice(sourceStart,sourceEnd)+script.slice(end);
};
const nodes=new Map(),calls=[],toasts=[];let response={},compressed=0;
function node(id){
  if(!nodes.has(id)){
    const classes=new Set();nodes.set(id,{classes,hidden:true,events:{},style:{},dataset:{},
      classList:{toggle:(name,on)=>on?classes.add(name):classes.delete(name)},setAttribute(name,value){this[name]=value;},
      addEventListener(type,fn){this.events[type]=fn;},focus(){},getBoundingClientRect:()=>({left:80,top:420})});
  }
  return nodes.get(id);
}
const env={document:Object.assign(node('document'),{getElementById:node}),window:node('window'),navigator:{},localStorage:{getItem:()=>null},
  innerWidth:900,innerHeight:700,requestAnimationFrame(){},request:async(url,opts)=>{calls.push([url,opts]);return response;},toast:text=>toasts.push(text),compact:()=>compressed++};
vm.runInNewContext(replaceEditModule(read('app.js')).replace('  init();',`apiFetch=request;showToast=toast;compactFromComposer=compact;
  redrawAgyQuota=openSheet=renderStream=scrollBottom=connectThreadWs=()=>{};
  waitingPair=text=>[{role:'user',content:text},{role:'assistant'}];
  Object.assign(globalThis,{state,contextCard,renderContextChip,bindMeters,parseDiffSections,renderDiffView,openDiffSheet,
    queryAgyQuota,renderQuotaCard,fmtResetTime,restoreOption,replay,
    setStats:ctx=>computeActiveContextStats=()=>ctx});`),env);
const {state}=env;
function context(){
  Object.assign(state,{activeThreadId:'saved',slashCaps:{compact:true},messages:[]});env.bindMeters();
  for(const [pct,level] of [[null,''],[69.9,''],[70,'warn'],[84.9,'warn'],[85,'danger'],[94.9,'danger'],[95,'critical'],[110,'critical']]){
    const ctx={activeUsed:pct||0,ctxLimit:pct==null?0:100,pct,win:{label:'窗口'}};env.setStats(ctx);env.renderContextChip(ctx);
    const html=env.contextCard([]);assert.equal(node('contextChipText').classes.has('is-ctx-critical'),level==='critical');
    assert.equal(node('contextChipBtn').classes.has('is-ctx-warn'),level==='warn');assert.equal(node('contextChipBtn').classes.has('is-ctx-danger'),pct>=85);
    if(level)assert.match(html,new RegExp(`ctx-alert ${level}`));else assert.doesNotMatch(html,/ctx-alert/);
  }
  const pop=node('contextPopover'),open=()=>node('contextChipBtn').events.click();
  open();assert.equal(pop.hidden,false);
  assert.doesNotMatch(pop.innerHTML,/\.ctx-actions/);
  for(const selector of ['data-ctx-compact','data-bill','data-cli-diag'])assert.equal(pop.innerHTML.includes(selector),false,selector);
  open();assert.equal(pop.hidden,true);
}
async function diff(){
  const paths=['root','src/a','src/lib/b','docs/c'],patch=(path,count)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,${count} @@\n--- old\n+++ new\n`+'+x\n'.repeat(count-1);
  response={branch:'dev',repo_root:'/repo',is_git:true,files:paths.map(path=>({path,status:' M'})),diff:paths.map((path,index)=>patch(path,index===1?82:1)).join('')};
  await env.openDiffSheet();const pane=node('diffPane'),html=pane.innerHTML;
  for(const text of ['dev','/repo','修改 4 个文件 · +85 / -4','根目录','<summary>lib</summary>','data-diff-filter','新建 Worktree'])assert.ok(html.includes(text),text);
  assert.match(html,/data-diff-file="root" open/);assert.doesNotMatch(html,/data-diff-file="(?:src\/a|docs\/c)" open/);
  const rows=paths.map(review=>({dataset:{review}})),cards=paths.map(diffFile=>({dataset:{diffFile}})),dirs=rows.map(row=>({querySelector:()=>!row.hidden}));
  pane.querySelectorAll=selector=>selector==='[data-diff-dir]'?dirs:selector==='[data-diff-file]'?cards:[...rows,...cards];
  pane.oninput({target:{matches:()=>true,value:'LIB'}});for(const list of [rows,cards,dirs])assert.deepEqual(list.map(row=>row.hidden),[true,true,false,true]);
  for(const value of ['1','0']){pane.onclick({target:{closest:()=>({hasAttribute:key=>key==='data-diff-open',dataset:{diffOpen:value}})}});assert.ok(cards.every(card=>card.open===(value==='1')));}
  const plain='--- /dev/null\n+++ b/new\n@@ -0,0 +1 @@\n+text\n';
  assert.equal(env.parseDiffSections(plain)[0].path,'new');assert.equal(env.parseDiffSections(plain)[0].add,1);
  const binary=env.parseDiffSections('diff --git a/icon b/icon\nBinary files differ\n'+plain);
  assert.equal(binary.length,2);assert.equal(binary[0].add,0);assert.equal(binary[1].add,1);
  assert.equal(env.parseDiffSections(response.diff+plain).length,5);assert.equal(env.parseDiffSections('@@ -1 +1 @@\n-old\n+new',[],'selected')[0].del,1);
  assert.match(env.renderDiffView({...response,truncated:true,summary:{changed:9,insertions:165,deletions:10}},{targetFile:'src/a'}),/修改 9 个文件 · \+165 \/ -10/);
  assert.match(env.renderDiffView(response,{targetFile:'src/a'}),/data-diff-file="src\/a" open/);
}
async function quota(){
  const card={engine:'agy',logged_in:true};state.usageCache={quotas:[card]};state.uiPrefs={engine_models:{agy:{model:'remembered'}}};
  const windows=[{window:'5h',used_pct:10,reset_at:1900000000},{window:'weekly',used_pct:20,reset_text:'周日重置'}];
  for(const [engine,selected,expected,modelFields] of [['agy',' selected ','selected',{queried_model:'server'}],['codex','other','remembered',{quotaModel:'nested'}],['agy','bad/model','',{}]]){
    Object.assign(state,{selectedEngine:engine,selectedModel:selected});response={ok:true,quota:{windows,queried_model:modelFields.quotaModel},queried_model:modelFields.queried_model};
    await env.queryAgyQuota();const [url,opts]=calls.at(-1);assert.equal(url,'/api/usage/agy/quota-query');assert.equal(opts.method,'POST');assert.equal(opts.body,expected?JSON.stringify({model:expected}):undefined);
    for(const html of [env.renderQuotaCard(card)]){
      // 紧凑窗口胶囊应真实渲染两个窗口的剩余占比，并保留重置倒计时摘要。
      assert.ok(html.includes('剩余 90%')&&html.includes('剩余 80%'),'查询结果窗口未写入卡片');
      assert.match(html,/后重置 · \d{2}-\d{2} \d{2}:\d{2}/);
      if(expected)assert.ok(html.includes('查询模型：'+(modelFields.queried_model||modelFields.quotaModel)));else assert.doesNotMatch(html,/查询模型/);
    }
  }
}
async function edit(){
  for(const [available,hint] of [[true,'发送前'],[false,'无可用快照'],[undefined,'需后端支持']]){
    const html=env.restoreOption(available);assert.ok(html.includes(hint));assert.doesNotMatch(html,/checked/);assert.equal(html.includes('disabled'),available===false);
  }
  assert.equal(env.restoreOption(false,{isGit:false}),'');
  assert.equal(env.restoreOption(undefined,{isGit:false}),'');
  assert.ok(env.restoreOption(true,{isGit:true}).includes('发送前'));
  assert.ok(env.restoreOption(undefined,{isGit:true}).includes('需后端支持'));
  for(const [requested,result,feedback] of [[false,{},null],[true,{workspace_restored:true,restored_files:['a.js','b.css'],restore_note:'完成'},'已还原 2 个工作区文件（a.js、b.css）；完成'],[true,{workspace_restored:false,restore_note:'无快照'},'无快照'],[true,{},'暂未加载'],[null,{},null]]){
    const editing=requested!==null;state.messages=[{role:'user',id:'u',content:'前'},{role:'assistant',id:'a'}];state.activeThreadId='tid';response={thread:{},...result};toasts.length=0;
    if(editing)await env.replay(0,'后',requested?{restoreWorkspace:true}:undefined);else await env.replay(1);
    const [url,opts]=calls.at(-1);assert.equal(url,'/api/threads/tid/messages/'+(editing?'u/edit':'a/regenerate'));const body=JSON.parse(opts.body);
    if(editing)assert.equal(body.restore_workspace,requested);else assert.ok(!Object.hasOwn(body,'restore_workspace'));
    if(feedback)assert.ok(toasts.at(-1)?.includes(feedback),String(toasts));else assert.deepEqual(toasts,[]);
  }
}
function assets(){
  const html=read('index.html');for(const ext of ['css','js']){
    const tags=html.match(new RegExp(`/static/app\\.${ext}\\?[^" ]+`,'g'));assert.equal(tags.length,1);
    const params='v=20261202-opt2&delegate=v3&layout=full1&'+(ext==='js'?'accounts=1&turns=2&':'')+'history=1&quote=inline1&ptyauth=1&ctxstats=1&slash=native1&feopt=b24';
    const actual=tags[0].split('?')[1],expected=params.replaceAll('&','&amp;');
    assert.ok(actual===expected||actual.startsWith(expected+'&amp;')||/^v=[0-9a-f]{10}$/.test(actual),actual);
  }
}
(async()=>{context();await diff();await quota();await edit();assets();console.log('上下文、差异审查、AGY、编辑还原与资源版本专项通过');})().catch(error=>{console.error(error);process.exitCode=1;});
