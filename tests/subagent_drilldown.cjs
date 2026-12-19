'use strict';
const fs=require('node:fs'), http=require('node:http'), os=require('node:os'), path=require('node:path');
const {spawn}=require('node:child_process');
const root=path.resolve(__dirname,'../static');
const srcDir=path.join(root,'src');
const {FRONTEND_MODULES}=require('../scripts/build_app_js.mjs');
// 与正式构建使用同一模块清单、包裹和拼接方式；仅不执行构建瘦身与产物发布。
const frontendSource="(() => {\n  'use strict';\n"+FRONTEND_MODULES
  .map(name=>fs.readFileSync(path.join(srcDir,name),'utf8')).join('')+'})();\n';
async function scenario(){
  const check=(test,label)=>{if(!test)throw Error(label);};
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  async function until(fn,label){
    for(let tries=0;tries<80;tries++){if(fn())return;await wait(50);}
    throw Error(label);
  }
  const base={depth:1,status:'running',harness:'codex',harness_name:'Codex',model:'测试模型',effort:'high',
    permission_mode:'plan',exit_id:'测试出口',tool_count:2,duration_ms:1250,child_count:2,task:'检查接口',task_preview:'检查接口'};
  const rootRun={...base,id:'sa_top',parent_run_id:''};
  const other={...rootRun,id:'sa_other',child_count:0,task:'验证另一份配置',task_preview:'验证另一份配置'};
  const child={...base,id:'sa_child',parent_run_id:rootRun.id,depth:2,status:'error',task:'验证结果',task_preview:'验证结果',child_count:0};
  const rootTool={title:'Shell: tailai-subagent',detail:'tailai-subagent 检查接口',output:'子代理：Codex｜会话：sa_top｜模式：plan',status:'done'};
  const grandTool={title:'run_subagent',detail:'会话：sa_child',output:'',status:'done'};
  const message={id:1,role:'assistant',engine:'codex',status:'done',content:'完成',tool_events:[rootTool],subagent_runs:[other,rootRun,child]};
  state.messages=[message];state.activeThreadId='thread';state.exits=[];
  state.uiPrefs.drawer_open=false;
  const ancestor=({id,depth})=>({id,depth});
  const extraChild={...child,id:'sa_extra',task:'核对配置'};
  const tree={
    sa_other:{...other,ancestors:[ancestor(other)],children:[]},
    sa_extra:{...extraChild,ancestors:[rootRun,extraChild].map(ancestor),children:[]},
    sa_top:{...rootRun,task:'### 任务目标\n检查 `demo.txt` 与 **接口**：检查接口',ancestors:[ancestor(rootRun)],children:[child,extraChild],tool_events:[grandTool,{title:'shell',detail:'pwd',output:'/work'},
      {title:'read_file',detail:{path:'demo.txt'}},{title:'grep',detail:{pattern:'接口'}}],
      thinking:'**分析记录**',content:'**执行回复**',changed_files:['demo.txt'],change_summary:'修改 1 项',diff_excerpt:'-旧行\n+新行'},
    sa_child:{...child,ancestors:[rootRun,child].map(ancestor),children:[],tool_events:[],changed_files:[],content:'孙任务回复',error_text:'测试错误'}
  };
  const calls=[],requestUrls=[],diffCalls=[],pane=$('subagentPane'),body=$('subagentBody'),chat=$('chatStream');
  let defer,completed=false,copied='',customApiHandler=null;
  apiFetch=async(url,opts)=>{
    requestUrls.push(url);
    if(customApiHandler){
      const handled=await customApiHandler(url,opts);
      if(handled!==undefined)return handled;
    }
    const parsed=new URL(url,'http://localhost');
    if(parsed.pathname.endsWith('/diff')){
      const runId=parsed.pathname.split('/')[4];
      const filePath=parsed.searchParams.get('path')||'';
      diffCalls.push({runId,path:filePath,url});
      check(opts?.silent,'diff 请求应为只读静默');
      return {ok:true,run_id:runId,path:filePath,diff:`-old line\n+new line\n+extra line`};
    }
    const id=parsed.pathname.split('/').pop();
    check(parsed.pathname==='/api/subagents/runs/'+id&&parsed.searchParams.get('slim')==='1'&&opts.silent,'只读静默 slim=1 请求：'+url);
    calls.push(id);if(defer){const fn=defer;defer=null;await fn();}
    const runData={...tree[id],status:completed&&id==='sa_top'?'done':tree[id].status};
    const knownVersion=parsed.searchParams.get('known_version')||'';
    if(knownVersion&&runData.version&&knownVersion===runData.version){
      return {unchanged:true,version:runData.version};
    }
    return runData.version?{ok:true,run:runData,version:runData.version}:{ok:true,run:runData};
  };
  copyTextSafe=async value=>{copied=value;return true;};showToast=()=>{};bindEvents();
  for(const key of ['report','tools','timeline_exec'])state.traceOpenOverrides.set('thread_1:'+key,true);
  const task='按顺序核对接口的分页、筛选、权限校验以及断点续传行为，逐个记录输入输出和边界条件。'.repeat(8);
  const longRun={...rootRun,task,task_preview:task.slice(0,160),tool_count:0,child_count:0};
  const commandTool={title:'Shell',detail:{cmd:'tailai-subagent '+task.slice(0,12)+'\n   '+task.slice(12,54)},status:'running'};
  longRun.task=task.slice(0,12)+'  \n'+task.slice(12);
  longRun.task_preview=longRun.task.slice(0,160);
  const live={...message,status:'streaming',content:'主对话正文',tool_events:[commandTool],subagent_runs:[]};
  state.messages=[live];updateCard(live,0);
  const refresh=()=>{live.content+='继续';updateCard(live,0);};
  const liveCard=()=>chat.querySelector('.subagent-card[data-subagent-id="sa_top"]');
  live.subagent_runs=[other,longRun];refresh();
  check(liveCard()?.textContent.includes('0 步工具'),'流式正文中新建子对话卡片');
  check(liveCard().dataset.status==='running','主卡片运行态');
  check(chat.querySelector('.codex-worklog .worklog-step.is-subagent-seg .subagent-card[data-subagent-id="sa_top"]')===liveCard(),'流式子代理卡片内联在思考框时间线内');
  check(chat.querySelector('.worklog-step.is-subagent-seg')?.textContent.includes('子代理1')&&chat.querySelector('.worklog-step.is-subagent-seg')?.textContent.includes('子代理2'),'流式子代理批次按真实顺序内联');
  const toolLink=chat.querySelector('.tool-step .subagent-link');
  check(toolLink?.dataset.subagentId===longRun.id && toolLink.textContent==='查看子代理详情 ›','运行中长命令预览配对 .tool-step');
  toolLink.click();await until(()=>subagentView?.run?.id===longRun.id,'打开运行中的长命令');$('subagentClose').click();
  liveCard().click();await until(()=>subagentView?.run?.id===longRun.id,'点击内联子代理卡片打开长命令');$('subagentClose').click();
  longRun.tool_count++;refresh();check(liveCard().textContent.includes('1 步工具'),'工具数流式增长');
  longRun.child_count++;live.subagent_runs.push(child);refresh();
  check(liveCard().textContent.includes('含 1 个下属子代理') && chat.querySelectorAll('.subagent-card').length===2,'流式新增孙对话徽章');
  longRun.status='done';refresh();check(liveCard().dataset.status==='done' && liveCard().querySelector('.run-status').dataset.status==='done','子对话完成态实时更新');
  const unknown={title:'run_subagent',detail:'截断',status:'running'};
  const fallback={...live,tool_events:[unknown,{title:'shell',detail:'pwd'},rootTool]};
  const probe=document.createElement('div');probe.innerHTML=renderCard(fallback,0);
  const links=Array.from(probe.querySelectorAll('.tool-step'),step=>step.querySelector('.subagent-link')?.dataset.subagentId);
  check(links[0]===other.id && !links[1] && links[2]===longRun.id,'保留显式 ID，剩余步骤唯一配对');
  probe.innerHTML=renderCard({...live,tool_events:[unknown,unknown],subagent_runs:[longRun]},0);
  check(!probe.querySelector('.subagent-link'),'多个未配对步骤不争用唯一候选');
  cards.clear();calls.length=0;state.messages=[message];state.uiPrefs.thinking_display='auto';
  chat.innerHTML=renderCard(message,0);
  check(!chat.querySelector('.subagent-card'),'收起思考框时子代理卡片随思考框一并收起，框外不得裸露卡片');
  state.uiPrefs.thinking_display='expanded';
  chat.innerHTML=renderCard(message,0);
  check(chat.querySelector('.codex-worklog .worklog-step.is-subagent-seg .subagent-card[data-subagent-id="sa_top"]'),'展开思考框时子代理批次位于思考框内部');
  check(chat.querySelector('.codex-worklog .worklog-step.is-subagent-seg')?.querySelectorAll('.subagent-card').length===2,'展开思考框时子代理卡片按真实顺序内联');
  const card=chat.querySelector('[data-subagent-id="sa_top"].subagent-card'),step=chat.querySelector('.tool-step .subagent-link'),timeline=chat.querySelector('.turn-timeline .subagent-link');
  check(cardLabels(chat)==='子代理1,子代理2' && card.textContent.includes('含 2 个下属子代理')&&card.textContent.includes('2 步工具'),'顶层卡片');
  check(step.dataset.subagentId===rootRun.id&&timeline.dataset.subagentId===rootRun.id,'两处步骤入口');
  check(!renderCard({...message,subagent_runs:undefined,tool_events:[]},0).includes('subagent-list'),'历史消息无空入口');
  const ready=id=>until(()=>subagentView?.run?.id===id&&!subagentView?.isSummarySeed&&!$('subagentNotice').textContent.includes('错误'),'加载 '+id);
  function cardLabels(container){
    return [...container.querySelectorAll('.subagent-card .subagent-level')].map(node=>node.textContent).join(',');
  }
  function checkDetail(label,crumbs){
    check($('subagentTitle').textContent===label+' 执行详情','抽屉标题 '+label);
    const meta=body.querySelector('.subagent-meta > div');
    check(meta.querySelector('dt').textContent==='编号' && meta.querySelector('dd').textContent===label,'概览编号 '+label);
    check($('subagentCrumbs').textContent===crumbs,'导航 '+crumbs);
    check(!/子对话 L1|孙对话 L2/.test(chat.textContent+pane.textContent),'页面和抽屉已移除层级标识');
  }
  chat.querySelector('.subagent-card').click();await ready(other.id);
  checkDetail('子代理1','主对话 › 子代理1');$('subagentClose').click();
  state.traceOpenOverrides.set(':step1',true);
  card.click();await ready('sa_top');
  checkDetail('子代理2','主对话 › 子代理2');
  check(cardLabels(body)==='子代理1,子代理2' && body.querySelector('.subagent-list').previousElementSibling.textContent==='下属子代理','下属子代理卡片顺序');
  check(!pane.hidden&&!$('subagentShade').hidden,'抽屉和遮罩');
  check(document.activeElement===pane,'打开后焦点应落在抽屉本身');
  const labels=[...body.querySelectorAll('.tool-step > summary')].map(el=>el.textContent.trim());
  check(labels.some(text=>text.startsWith('已读取 demo.txt')) && labels.some(text=>text.startsWith('已搜索 接口')),'读取和搜索步骤使用纯文本标签：'+JSON.stringify(labels));
  check(!labels.some(text=>/📄|🔍/u.test(text)),'工具步骤不应含文件或搜索 Emoji');
  for(const value of ['子代理2','运行中','Codex','测试模型','high','只读规划','测试出口','1.3 秒','检查接口','分析记录','工具调用明细','工作区客观变更','demo.txt','执行回复'])
    check(body.textContent.includes(value),'详情缺少 '+value);
  check(body.querySelector('.diff-add')&&body.querySelector('.diff-del')&&body.querySelector('.md-prose strong'),'差异着色与 Markdown');
  const sectionOf=key=>body.querySelector(`[data-run-section="${key}"]`);
  // 任务区默认收起：未展开时仅渲染空占位容器，不提前解析 Markdown。
  check(sectionOf('task')?.open===false,'派发任务指令默认收起');
  check(!sectionOf('task')?.querySelector('.run-task.md-prose'),'收起态任务区不应提前渲染 Markdown');
  check(sectionOf('task')?.querySelector(':scope > .subagent-lazy-body')?.dataset.lazyRendered==='0','收起态任务区应标记未渲染');
  sectionOf('task').querySelector(':scope > summary').click();
  await until(()=>Boolean(sectionOf('task')?.querySelector('.run-task.md-prose')),'展开任务区后惰性渲染 Markdown');
  const prose=body.querySelector('.run-task.md-prose');
  check(prose?.querySelector('h3')?.textContent==='任务目标' && prose.querySelector('code')?.textContent==='demo.txt' && prose.querySelector('strong')?.textContent==='接口' && !prose.textContent.includes('### '),'指令 Markdown 结构');
  sectionOf('task').querySelector(':scope > summary').click();
  check(sectionOf('task').open===false,'可重新收起任务区');
  check(getComputedStyle(body.querySelector('details.run-section > summary')).listStyleType==='none','隐藏原生箭头');
  check(body.querySelector('.subagent-meta-status')?.dataset.status==='running','概览状态属性');
  check(sectionOf('tools')?.open===true,'运行中工具区默认展开');
  check(sectionOf('think')?.open===true,'运行中思考区默认展开');
  // 用户手动收起思考区后，运行中轮询不得强制重新展开。
  sectionOf('think').querySelector(':scope > summary').click();
  check(sectionOf('think').open===false,'用户可手动收起思考区');
  const shellStep=[...body.querySelectorAll('.tool-step')].find(el=>el.querySelector('summary')?.textContent.includes('已运行 pwd'));
  check(shellStep&&shellStep.open,'已展开的运行 pwd 工具步骤存在');
  const command=body.querySelector('[data-copy-command]');check(command,'命令复制按钮已渲染');command.click();check(copied==='pwd','复制命令');
  const beforePoll=calls.length;await until(()=>calls.length>beforePoll,'运行中轮询');
  check(body.querySelector('[data-copy-command]').closest('details').open,'轮询保留折叠状态');
  // 防闪烁回归：DiffAnnotations 已在顶部插入 .da-summary，连续三次耗时变化轮询不得重建关键节点。
  const summary=body.querySelector('.da-summary'),meta=body.querySelector('.subagent-meta');
  const taskDetails=body.querySelector('[data-run-section="task"]'),crumbButton=$('subagentCrumbs').querySelector('button');
  const summaryText=summary?.querySelector('.da-summary-count')?.firstChild,summaryAction=summary?.querySelector('[data-da-act="attach"]');
  check(summary&&meta&&taskDetails&&crumbButton&&summaryText&&summaryAction,'防闪烁验收节点缺失');
  check(summary.nextElementSibling===meta,'.da-summary 应始终位于 .subagent-meta 前');
  body.scrollTop=Math.min(160,Math.max(0,body.scrollHeight-body.clientHeight));
  const scrollTop=body.scrollTop;check(scrollTop>0,'防闪烁验收需要可滚动的详情内容');
  for(let poll=0;poll<3;poll++){
    const before=calls.length;tree.sa_top.duration_ms+=500;
    await until(()=>calls.length>before,'防闪烁轮询 '+(poll+1));await wait(30);
    check(body.querySelector('.da-summary')===summary,'轮询重建了 .da-summary');
    check(body.querySelector('.subagent-meta')===meta,'轮询重建了 .subagent-meta');
    check(body.querySelector('[data-run-section="task"]')===taskDetails,'轮询重建了派发任务指令');
    check($('subagentCrumbs').querySelector('button')===crumbButton,'轮询重建了面包屑按钮');
    check(summary.querySelector('.da-summary-count')?.firstChild===summaryText,'轮询重写了批注汇总文本节点');
    check(summary.querySelector('[data-da-act="attach"]')===summaryAction,'轮询重建了批注按钮');
    check(body.scrollTop===scrollTop,'轮询导致详情滚动位置漂移 '+scrollTop+' -> '+body.scrollTop);
    check(sectionOf('think').open===false,'轮询保持用户收起思考区偏好');
    check(sectionOf('tools').open===true,'运行中工具区轮询后仍默认展开');
  }
  // 用户重新展开思考区后，偏好同样跨轮询保持；结束后无偏好的工具区自动收起。
  sectionOf('think').querySelector(':scope > summary').click();
  check(sectionOf('think').open===true,'用户可手动展开思考区');
  const beforePrefPoll=calls.length;await until(()=>calls.length>beforePrefPoll,'思考区偏好轮询');await wait(30);
  check(sectionOf('think').open===true,'轮询保持用户展开思考区偏好');
  body.querySelector('.subagent-card').click();await ready('sa_child');
  checkDetail('子代理1','主对话 › 子代理2 › 子代理1');
  check(body.querySelector('.msg-error').textContent.includes('测试错误'),'下属子代理错误卡');
  $('subagentCrumbs').querySelector('[data-subagent-id]').click();await ready('sa_top');
  body.querySelector('[data-subagent-id="sa_extra"]').click();await ready(extraChild.id);
  checkDetail('子代理2','主对话 › 子代理2 › 子代理2');
  $('subagentBack').click();await ready(rootRun.id);
  body.querySelector('.subagent-link').click();await ready('sa_child');
  $('subagentBack').click();await ready('sa_top');
  // 同一抽屉会话内用户手动展开思考区，结束刷新后仍尊重偏好；未改动的工具区自动收起。
  sectionOf('think').querySelector(':scope > summary').click();
  check(sectionOf('think').open===false,'结束前用户可收起思考区');
  sectionOf('think').querySelector(':scope > summary').click();
  check(sectionOf('think').open===true,'结束前用户重新展开思考区');
  completed=true;$('subagentRefresh').click();await until(()=>subagentView?.run?.status==='done','完成态刷新');
  check(sectionOf('tools').open===false,'结束后工具区默认收起');
  check(sectionOf('think').open===true,'结束后保持用户展开思考区偏好');
  const stopped=calls.length;await wait(1650);check(calls.length===stopped,'完成态停止轮询');
  $('subagentBack').click();check(pane.hidden,'根层返回主对话');
  // 终态已写入 subagentRunCache：再次点开应 0ms 同步直出且不发网络请求。
  const beforeCachedOpen=calls.length;
  const folded=step.closest('details').open;step.click();
  check(!pane.hidden&&subagentView?.run?.id==='sa_top'&&subagentView?.run?.status==='done','终态缓存应 0ms 同步渲染');
  check(calls.length===beforeCachedOpen,'终态缓存命中不应发起阻塞请求');
  checkDetail('子代理2','主对话 › 子代理2');
  check(step.closest('details').open===folded,'步骤折叠状态稳定');
  const escEvent=new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true});
  document.dispatchEvent(escEvent);
  check(pane.hidden,'Esc 关闭 '+JSON.stringify({view:subagentView?.id,prevented:escEvent.defaultPrevented,lock:$('lockOverlay').hidden,sheet:$('sheetOverlay').hidden,image:$('imageOverlay').hidden,active:document.activeElement?.id||document.activeElement?.tagName}));
  const closed=calls.length;await wait(1650);check(calls.length===closed,'关闭后停止轮询');
  // 清理终态缓存以验证在途过期响应不会重开已关闭抽屉。
  subagentRunCache.delete('sa_top');completed=false;
  let release;defer=()=>new Promise(resolve=>{release=resolve;});timeline.click();
  $('subagentShade').click();release();await wait(20);check(pane.hidden&&!subagentView,'过期响应不重开抽屉');
  const finalCard=chat.querySelector('[data-subagent-id="sa_top"].subagent-card');
  // navigate() 会把 opener 切成加载态；静态夹具不重绘卡片，复用前恢复其真实按钮状态。
  resetOperationButton(finalCard);
  finalCard.click();await ready('sa_top');$('subagentClose').click();check(pane.hidden,'关闭按钮');

  // === 新增专项断言：摘要首显、有界 LRU、slim=1&known_version unchanged 短路、折叠惰性渲染与按需 /diff 缓存 ===
  // 1) 有界 LRU 缓存上限 60 条
  subagentRunCache.clear();subagentDiffCache.clear();
  for(let i=0;i<65;i++)putSubagentRunCache({id:`lru_${i}`,status:'done',version:`v_${i}`},`v_${i}`);
  check(subagentRunCache.size===60,'subagentRunCache 上限应为 60 条');
  check(!subagentRunCache.has('lru_0')&&!subagentRunCache.has('lru_4')&&subagentRunCache.has('lru_64'),'subagentRunCache 应淘汰最旧条目');
  subagentRunCache.clear();

  // 2) 摘要即时首显：缓存未命中时先渲染消息摘要，不白屏干等
  const seedSummary={id:'sa_seed',parent_run_id:'',depth:1,status:'running',harness:'codex',harness_name:'Codex',
    model:'测试模型',permission_mode:'plan',tool_count:1,duration_ms:900,child_count:0,task:'摘要首显任务',activity_kind:'tool',activity_text:'正在分析文件'};
  state.messages[0].subagent_runs.push(seedSummary);
  tree.sa_seed={...seedSummary,version:'ver_seed_1',ancestors:[ancestor(seedSummary)],children:[],tool_events:[],changed_files:[],content:'完整回复'};
  let releaseSeed;
  defer=()=>new Promise(resolve=>{releaseSeed=resolve;});
  const seedPromise=openSubagent('sa_seed');
  check(!pane.hidden&&subagentView?.isSummarySeed===true,'未命中缓存时应先以摘要首显');
  check(body.textContent.includes('正在分析文件')&&body.textContent.includes('测试模型'),'摘要首显应包含状态与进展');
  releaseSeed();await seedPromise;
  check(subagentView?.isSummarySeed===false&&body.textContent.includes('完整回复'),'摘要首显后应平滑升级为完整 slim 详情');
  $('subagentClose').click();

  // 3) 轮询携带 ?slim=1&known_version= 且命中 unchanged 短路跳过重绘
  const verRun={id:'sa_ver',parent_run_id:'',depth:1,status:'running',version:'ver_0001_abcdef',harness:'codex',harness_name:'Codex',
    model:'测试模型',permission_mode:'plan',tool_count:1,duration_ms:1000,child_count:0,task:'版本校验任务',content:'版本正文',
    ancestors:[{id:'sa_ver',depth:1}],children:[],tool_events:[],changed_files:[],file_changes:[]};
  tree.sa_ver=verRun;
  const origRenderDetail=renderSubagentDetail,origMorph=morph;
  let detailRenderCount=0,morphCount=0;
  renderSubagentDetail=run=>{detailRenderCount++;return origRenderDetail(run);};
  morph=(a,b)=>{morphCount++;return origMorph(a,b);};
  requestUrls.length=0;
  await openSubagent('sa_ver');
  check(requestUrls.some(u=>u==='/api/subagents/runs/sa_ver?slim=1'),'首次冷开应请求 ?slim=1');
  const rendersBeforeUnchanged=detailRenderCount,morphsBeforeUnchanged=morphCount;
  const beforeVerPoll=requestUrls.length;
  await until(()=>requestUrls.length>beforeVerPoll,'known_version 轮询');
  await wait(30);
  check(requestUrls.some(u=>u==='/api/subagents/runs/sa_ver?slim=1&known_version=ver_0001_abcdef'),'轮询应携带 known_version');
  check(detailRenderCount===rendersBeforeUnchanged,'unchanged 应跳过 renderSubagentDetail');
  check(morphCount===morphsBeforeUnchanged,'unchanged 应跳过 DOM morph');
  renderSubagentDetail=origRenderDetail;morph=origMorph;
  $('subagentClose').click();

  // 4) 终态默认折叠区惰性渲染 + 按需 /diff 拉取、缓存复用与回滚失效
  const lazyFile='src/lazy_demo.js';
  const lazyRun={id:'sa_lazy',parent_run_id:'',depth:1,status:'done',version:'ver_lazy_1',harness:'codex',harness_name:'Codex',
    model:'测试模型',permission_mode:'auto',tool_count:2,duration_ms:2100,child_count:0,
    task:'### 惰性任务\n详细指令 **加粗**',thinking:'### 惰性思考\n完整推理过程',content:'',
    ancestors:[{id:'sa_lazy',depth:1}],children:[],
    tool_events:[{title:'read_file',detail:{path:lazyFile},output:'ok',status:'done'},{title:'shell',detail:{cmd:'echo ok'},output:'ok',status:'done'}],
    changed_files:[lazyFile],change_summary:'修改 1 个文件',
    file_changes:[{path:lazyFile,change_type:'modified',added_lines:2,removed_lines:1,has_diff:true,diff_lines:3,diff_text:'',can_revert:true,reverted:false}]};
  tree.sa_lazy=lazyRun;
  const origMd=renderMarkdown,origToolStep=renderToolStep,origDiff=diffPreview,origEnhance=enhanceRichContent,origDa=window.DiffAnnotations?.enhanceDiffPane;
  const mdIds=[],toolStepCalls=[],diffPreviewCalls=[];let enhanceCalls=0,daCalls=0;
  renderMarkdown=(text,id)=>{mdIds.push(id);return origMd(text,id);};
  renderToolStep=(...args)=>{toolStepCalls.push(args);return origToolStep(...args);};
  diffPreview=(...args)=>{diffPreviewCalls.push(args);return origDiff(...args);};
  enhanceRichContent=root=>{enhanceCalls++;return origEnhance(root);};
  if(window.DiffAnnotations)window.DiffAnnotations.enhanceDiffPane=(...args)=>{daCalls++;return origDa(...args);};
  diffCalls.length=0;
  await openSubagent('sa_lazy');
  check(sectionOf('task').open===false&&sectionOf('think').open===false&&sectionOf('tools').open===false,'终态任务/思考/工具区默认收起');
  const fcSection=body.querySelector('details.subagent-file-card');
  check(fcSection&&fcSection.open===false,'终态文件变更卡片默认收起');
  check(mdIds.length===0,'收起态不应调用 renderMarkdown：'+JSON.stringify(mdIds));
  check(toolStepCalls.length===0,'收起态不应调用 renderToolStep');
  check(diffPreviewCalls.length===0,'收起态不应调用 diffPreview');
  check(enhanceCalls===0,'收起态无可见富文本时不应调用 enhanceRichContent');
  check(daCalls===0,'收起态无可见 diff 时不应调用 DiffAnnotations.enhanceDiffPane');
  check(diffCalls.length===0,'收起态不应请求 /diff');
  // 逐一展开各折叠区，验证惰性渲染与 /diff 拉取
  sectionOf('task').querySelector(':scope > summary').click();
  await until(()=>mdIds.includes('sa_lazy_task'),'展开任务区渲染 Markdown');
  check(enhanceCalls>=1,'展开任务区后应调用 enhanceRichContent');
  sectionOf('think').querySelector(':scope > summary').click();
  await until(()=>mdIds.includes('sa_lazy_think'),'展开思考区渲染 Markdown');
  sectionOf('tools').querySelector(':scope > summary').click();
  await until(()=>toolStepCalls.length===2,'展开工具区渲染工具步骤');
  fcSection.querySelector(':scope > summary').click();
  await until(()=>diffCalls.length===1&&Boolean(fcSection.querySelector('.diff-add')),'展开文件卡按需拉取 /diff 并渲染');
  check(diffCalls[0].runId==='sa_lazy'&&diffCalls[0].path===lazyFile,'/diff 参数应匹配目标文件');
  check(diffPreviewCalls.length>=1,'取回 diff 后应调用 diffPreview');
  check(daCalls>=1,'取回 diff 后应调用 DiffAnnotations.enhanceDiffPane');
  // 再次强制重开并展开同一文件卡：命中 subagentDiffCache，不再重复请求 /diff
  $('subagentClose').click();
  await openSubagent('sa_lazy',{force:true});
  const fcAgain=body.querySelector('details.subagent-file-card');
  fcAgain.querySelector(':scope > summary').click();
  await until(()=>Boolean(fcAgain.querySelector('.diff-add')),'命中 diff 缓存应立即渲染');
  check(diffCalls.length===1,'命中 subagentDiffCache 不应重复请求 /diff');
  // 回滚文件应清理对应 run 的 diff 缓存
  customApiHandler=async url=>{
    if(url.endsWith('/revert-file')){
      return {ok:true,result:{message:'已回滚'},run:{...lazyRun,version:'ver_lazy_2',file_changes:[{...lazyRun.file_changes[0],reverted:true,can_revert:false}]}};
    }
    return undefined;
  };
  fcAgain.querySelector('[data-revert-ask]').click();
  fcAgain.querySelector('[data-revert-confirm]').click();
  await until(()=>subagentView?.version==='ver_lazy_2','回滚后更新版本');
  check(!subagentDiffCache.has('sa_lazy::'+lazyFile),'回滚后应失效对应 diff 缓存');
  check(subagentRunCache.get('sa_lazy')?.version==='ver_lazy_2','回滚后应同步更新 run 缓存');
  renderMarkdown=origMd;renderToolStep=origToolStep;diffPreview=origDiff;enhanceRichContent=origEnhance;
  if(window.DiffAnnotations)window.DiffAnnotations.enhanceDiffPane=origDa;
  customApiHandler=null;
  $('subagentClose').click();

  // 5) 侧边对话 openBranch/closeBranch 局部高亮，避免每次开关整棵 renderThreads()，并验证缓存命中不清空 branchLog
  // 注：95_branch_view.js 内 applyBranchSnapshot 会调用增量 renderThreads(new Set([id]))，openBranch/closeBranch 本身不得触发无参全量重建。
  const origRenderThreads=renderThreads;
  let fullRenderThreadsCount=0,totalRenderThreadsCount=0;
  renderThreads=changedRows=>{totalRenderThreadsCount++;if(!changedRows)fullRenderThreadsCount++;};
  customApiHandler=async url=>String(url).startsWith('/api/threads/')?{ok:true,unchanged:true}:undefined;
  const threadList=$('threadList');
  threadList.innerHTML='<div class="thread-row" data-tid="b_local"></div><div class="thread-row" data-tid="b_other"></div>';
  state.threads=[{id:'b_local',title:'本地分支'},{id:'b_other',title:'其他分支'}];
  const verBranch='a'.repeat(64);
  if(typeof putMemDetail==='function'){
    putMemDetail('/api/threads/b_local',{version:verBranch,thread:state.threads[0],before:null,messages:[{id:901,role:'assistant',status:'done',content:'分支缓存瞬开'}]});
  }
  const branchLog=$('branchLog');
  const origReplaceChildren=branchLog.replaceChildren.bind(branchLog);
  let branchReplaceCalls=0;
  branchLog.replaceChildren=(...args)=>{branchReplaceCalls++;return origReplaceChildren(...args);};
  openBranch(state.threads[0]);
  check(branchReplaceCalls===0,'命中分支缓存时不应清空 branchLog');
  check(branchLog.textContent.includes('分支缓存瞬开'),'命中分支缓存应 0ms 首显');
  check(threadList.querySelector('[data-tid="b_local"]').classList.contains('branch-current'),'openBranch 应局部高亮目标分支');
  check(fullRenderThreadsCount===0,'目标行在 DOM 时 openBranch 不应触发全量 renderThreads()');
  const beforeCloseRenderCount=totalRenderThreadsCount;
  closeBranch();
  check(!threadList.querySelector('[data-tid="b_local"]').classList.contains('branch-current'),'closeBranch 应移除局部高亮');
  check(totalRenderThreadsCount===beforeCloseRenderCount,'closeBranch 不应调用 renderThreads');
  // 目标行不在侧栏 DOM 且缓存未命中时应显示加载提示并降级回退 renderThreads
  openBranch({id:'b_missing',title:'缺失分支'});
  check(branchReplaceCalls===1&&branchLog.querySelector('[data-branch-loading="1"]'),'缓存未命中时应清空旧 DOM 并显示轻量加载提示');
  check(fullRenderThreadsCount>=1,'目标行不在侧栏 DOM 时应降级调用全量 renderThreads()');
  closeBranch();
  branchLog.replaceChildren=origReplaceChildren;
  customApiHandler=null;
  renderThreads=origRenderThreads;
}
const script=frontendSource.replace('  init();',
  `(${scenario.toString()})().then(()=>report('通过'),error=>report(error.stack));`);
const page=fs.readFileSync(path.join(root,'index.html'),'utf8').replace('<head>','<head><script>function report(result){fetch("/result",{method:"POST",body:result})}window.onerror=m=>report(String(m));</script>');
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'subagent-drilldown-'));
let browser,timer,done=false;
function finish(result){
  if(done)return;done=true;clearTimeout(timer);console.log(result);process.exitCode=result==='通过'?0:1;
  browser?.kill();server.close();server.closeAllConnections();
}
const server=http.createServer((req,res)=>{
  if(req.url==='/result'){let body='';req.on('data',chunk=>body+=chunk);req.on('end',()=>{res.end();finish(body);});return;}
  const url=req.url.split('?')[0];
  if(url==='/')res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(page);
  else if(url==='/api/auth/status')res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({unlocked:true,authenticated:true,auth_enabled:false}));
  else if(url==='/api/bootstrap')res.writeHead(200,{'content-type':'application/json'}).end('{}');
  else if(url==='/static/app.js')res.writeHead(200,{'content-type':'application/javascript'}).end(script);
  else if(url==='/static/app.css')res.writeHead(200,{'content-type':'text/css'}).end(fs.readFileSync(path.join(root,'app.css')));
  else res.writeHead(404).end();
});
server.listen(0,'127.0.0.1',()=>{
  const bin=process.env.CHROMIUM_BIN||['/usr/bin/chromium','/usr/bin/chromium-browser','/tmp/chromium'].find(fs.existsSync)||'chromium';
  browser=spawn(bin,['--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking',
    '--window-size=390,800','--user-data-dir='+profile,`http://127.0.0.1:${server.address().port}/`],{stdio:'ignore'});
  browser.on('error',error=>finish(error.message));browser.on('exit',()=>finish('浏览器提前退出'));
  timer=setTimeout(()=>finish('浏览器测试超时'),30000);
});
process.on('exit',()=>fs.rmSync(profile,{recursive:true,force:true,maxRetries:3}));
