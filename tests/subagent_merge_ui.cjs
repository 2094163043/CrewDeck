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
    for(let tries=0;tries<120;tries++){if(fn())return;await wait(30);}
    throw Error(label);
  }
  const toasts=[];
  showToast=message=>{toasts.push(String(message));};

  // === 1) 偏好默认值、归一化与选项透传 ===
  check(state.uiPrefs.subagent_isolation_mode==='auto_merge','默认并行写策略应为 auto_merge');
  check(state.uiPrefs.subagent_conflict_policy==='auto_last_intent','默认冲突裁决应为 auto_last_intent');
  check(subagentIsolationMode()==='auto_merge'&&subagentConflictPolicy()==='auto_last_intent','默认读取辅助函数返回值错误');
  check(subagentIsolationMode(' OFF ')==='off'&&subagentIsolationMode('Auto_Merge')==='auto_merge'&&subagentIsolationMode('bad')==='auto_merge','隔离模式归一化错误');
  check(subagentConflictPolicy(' AUTO_COMPAT_ONLY ')==='auto_compat_only'&&subagentConflictPolicy('manual')==='manual'&&subagentConflictPolicy('bad')==='auto_last_intent','裁决策略归一化错误');
  applyRemoteUiPrefs({subagent_isolation_mode:' OFF ',subagent_conflict_policy:' AUTO_COMPAT_ONLY '});
  check(state.uiPrefs.subagent_isolation_mode==='off'&&state.uiPrefs.subagent_conflict_policy==='auto_compat_only','远端偏好未归一化同步');
  applyRemoteUiPrefs({subagent_isolation_mode:'bogus',subagent_conflict_policy:'bogus'});
  check(state.uiPrefs.subagent_isolation_mode==='auto_merge'&&state.uiPrefs.subagent_conflict_policy==='auto_last_intent','非法远端值未回落默认');
  const initialOptions=subagentOptions({ignoreThreadOverride:true});
  check(initialOptions.subagent_isolation_mode==='auto_merge'&&initialOptions.subagent_conflict_policy==='auto_last_intent','subagentOptions 未透传并行写与裁决偏好');

  // === 2) 测试请求桩：拦截偏好保存、合并操作与只读详情 ===
  const prefsWrites=[],mergeCalls=[];
  const base={depth:1,status:'done',harness:'codex',harness_name:'Codex',model:'测试模型',effort:'high',
    permission_mode:'auto',exit_id:'测试出口',tool_count:1,duration_ms:1200,child_count:0,task:'检查接口',task_preview:'检查接口'};
  const ancestor=run=>[{id:run.id,depth:run.depth}];
  const makeRun=(id,extra={})=>{
    const run={...base,id,parent_run_id:'',...extra};
    return {...run,ancestors:ancestor(run),children:[],tool_events:[],changed_files:[],file_changes:[],content:'完成',version:'v1'};
  };
  const tree={
    sa_clean:makeRun('sa_clean',{merge_record:{id:'m_clean',run_id:'sa_clean',status:'clean_merged',isolation_mode:'worktree',policy:'auto_last_intent',merged_files:['a.py','b.py']}}),
    sa_arb:makeRun('sa_arb',{merge_record:{id:'m_arb',run_id:'sa_arb',status:'arbiter_merged',isolation_mode:'worktree',policy:'auto_last_intent',arbiter_model:'claude-sonnet',arbiter_decision:'merged_both',arbiter_rationale:'双方逻辑可共存，保留新增校验。',conflict_files:['modules/demo.py'],merged_files:['modules/demo.py'],verify_passed:true,verify_summary:'pytest 通过'}}),
    sa_pend:makeRun('sa_pend',{merge_record:{id:'m_pend',run_id:'sa_pend',status:'conflict_pending',isolation_mode:'worktree',policy:'manual',high_risk_reasons:['命中高风险合并红线：数据库迁移'],conflict_files:['db/migrations/001.sql'],verify_passed:false,verify_summary:'验测未通过'}}),
    sa_rev:makeRun('sa_rev',{merge_record:{id:'m_rev',run_id:'sa_rev',status:'reverted',isolation_mode:'worktree',reverted_at:1234567890}})
  };
  let customApiHandler=null;
  apiFetch=async(url,options={})=>{
    const method=String(options.method||'GET').toUpperCase();
    const body=options.body?JSON.parse(options.body):null;
    if(String(url)==='/api/ui-prefs'&&method==='POST'){
      prefsWrites.push(body||{});
      return {ok:true,ui_prefs:{}};
    }
    const mergeMatch=/^\/api\/subagents\/merges\/([^/]+)\/(revert|switch-side|retry-arbiter)$/.exec(String(url));
    if(mergeMatch){
      mergeCalls.push({id:decodeURIComponent(mergeMatch[1]),action:mergeMatch[2],body});
      if(customApiHandler){
        const handled=await customApiHandler(url,options,mergeMatch[1],mergeMatch[2],body);
        if(handled!==undefined)return handled;
      }
      throw Error('未预期的合并请求 '+url);
    }
    const parsed=new URL(String(url),'http://localhost');
    if(parsed.pathname==='/api/subagents/harnesses')return {harnesses:[]};
    const runMatch=/^\/api\/subagents\/runs\/([^/]+)$/.exec(parsed.pathname);
    if(runMatch&&method==='GET'){
      const id=decodeURIComponent(runMatch[1]),run=tree[id];
      if(!run)throw Object.assign(new Error('子对话不存在'),{status:404});
      return {ok:true,run:{...run},version:run.version||'v1'};
    }
    if(parsed.pathname.endsWith('/diff'))return {ok:true,diff:''};
    throw Error('未预期请求 '+method+' '+url);
  };

  // === 3) 模式弹层：并行写策略与冲突裁决分段开关渲染及保存 ===
  state.activeThreadId='thread';state.uiPrefs.drawer_open=false;
  state.subagentRuntimeDefaults={subagent_step_timeout:180,default_subagent_timeout:1500,
    subagent_verify_rounds:2,delegate_review_rounds:2,delegate_direct_max_files:2};
  state.subagentRuntimeLimits={subagent_step_timeout:[60,600],default_subagent_timeout:[180,1800],
    subagent_verify_rounds:[0,3],delegate_review_rounds:[1,3],delegate_direct_max_files:[0,3]};
  state.engines=[{id:'codex',name:'Codex',logged_in:true,installed:true}];
  state.selectedEngine='codex';state.permissionMode='delegate';state.defaultSubagent='codex';
  state.uiPrefs.show_unauth_engines=true;
  bindEvents();
  if(typeof initMotionCraft==='function')initMotionCraft();
  const pop=$('modelPopover');
  $('modeChipBtn').click();
  await until(()=>pop.querySelector('[data-isolation-mode="auto_merge"]'),'模式弹层未渲染并行写策略');
  check(pop.textContent.includes('并行写策略')&&pop.textContent.includes('冲突裁决'),'模式弹层缺少并行写策略或冲突裁决标题');
  check(pop.querySelector('[data-isolation-mode="auto_merge"]')?.getAttribute('aria-pressed')==='true','默认隔离自动融合未高亮');
  check(pop.querySelector('[data-isolation-mode="off"]')?.getAttribute('aria-pressed')==='false','默认排队等锁不应高亮');
  const policyButtons=[...pop.querySelectorAll('[data-conflict-policy]')].map(el=>el.dataset.conflictPolicy).join(',');
  check(policyButtons==='auto_last_intent,auto_compat_only,manual','冲突裁决三档选项顺序错误');
  check(pop.querySelector('[data-conflict-policy="auto_last_intent"]')?.getAttribute('aria-pressed')==='true','默认自动裁决未高亮');
  const segGroups=[...pop.querySelectorAll('.mode-seg-group')];
  check(segGroups.length===2,'模式弹层应有两个分段组');
  for(const group of segGroups){
    check(group.scrollWidth<=group.clientWidth+1,'模式分段组横向溢出 '+group.scrollWidth+'/'+group.clientWidth);
    for(const button of group.querySelectorAll('button')){
      const range=document.createRange();range.selectNodeContents(button);
      check(range.getClientRects().length===1,'模式分段按钮文字折行 '+button.textContent);
      check(getComputedStyle(button).whiteSpace==='nowrap','模式分段按钮应禁止折行');
    }
  }
  pop.querySelector('[data-isolation-mode="off"]').click();
  check(state.uiPrefs.subagent_isolation_mode==='off','点击排队等锁未立即更新状态');
  await until(()=>prefsWrites.some(item=>item.subagent_isolation_mode==='off'),'排队等锁未落库');
  await until(()=>pop.querySelector('[data-merge-row="conflict"]')?.classList.contains('is-dimmed'),'隔离关闭时冲突裁决行未降权');
  pop.querySelector('[data-isolation-mode="auto_merge"]').click();
  await until(()=>prefsWrites.some(item=>item.subagent_isolation_mode==='auto_merge'),'隔离自动融合未落库');
  await until(()=>!pop.querySelector('[data-merge-row="conflict"]')?.classList.contains('is-dimmed'),'隔离开启后冲突裁决行未恢复高亮');
  pop.querySelector('[data-conflict-policy="manual"]').click();
  await until(()=>prefsWrites.some(item=>item.subagent_conflict_policy==='manual'),'冲突策略 manual 未落库');
  await until(()=>pop.querySelector('[data-conflict-policy="manual"]')?.getAttribute('aria-pressed')==='true','manual 选中态未更新');
  check(state.uiPrefs.subagent_conflict_policy==='manual','manual 未同步到状态');
  pop.querySelector('[data-conflict-policy="auto_last_intent"]').click();
  await until(()=>prefsWrites.some(item=>item.subagent_conflict_policy==='auto_last_intent'),'冲突策略 auto_last_intent 未落库');
  $('modeChipBtn').click();

  // === 4) 子代理卡片紧凑徽标 ===
  const message={id:1,role:'assistant',engine:'codex',status:'done',content:'完成',
    subagent_runs:[tree.sa_clean,tree.sa_arb,tree.sa_pend,tree.sa_rev]};
  state.messages=[message];state.uiPrefs.thinking_display='expanded';
  const chat=$('chatStream'),body=$('subagentBody');
  chat.innerHTML=renderCard(message,0);
  const cardOf=id=>chat.querySelector(`.subagent-card[data-subagent-id="${id}"]`);
  check(cardOf('sa_clean')?.querySelector('.subagent-merge-pill')?.textContent==='已隔离融合','无冲突融合徽标错误');
  check(cardOf('sa_arb')?.querySelector('.subagent-merge-pill')?.textContent==='AI 已裁决','AI 裁决徽标错误');
  check(cardOf('sa_pend')?.querySelector('.subagent-merge-pill')?.textContent==='待决冲突','待决冲突徽标错误');
  check(cardOf('sa_rev')?.querySelector('.subagent-merge-pill')?.textContent==='已撤回','已撤回徽标错误');
  for(const card of chat.querySelectorAll('.subagent-card')){
    const pill=card.querySelector('.subagent-merge-pill');
    if(!pill)continue;
    check(getComputedStyle(pill).whiteSpace==='nowrap','子代理融合徽标应禁止折行');
    check(card.scrollWidth<=card.clientWidth+1,'子代理融合徽标撑宽卡片 '+card.scrollWidth+'/'+card.clientWidth);
  }

  // === 5) clean_merged 卡片与一键撤回（二次确认、取消、成功、409 冲突） ===
  cardOf('sa_clean').click();
  await until(()=>subagentView?.run?.id==='sa_clean'&&body.querySelector('.merge-card[data-merge-status="clean_merged"]'),'clean_merged 详情卡片未渲染');
  let mergeCard=body.querySelector('.merge-card');
  check(mergeCard.textContent.includes('已隔离融合')&&mergeCard.textContent.includes('隔离模式')&&mergeCard.textContent.includes('2 个文件'),'clean_merged 信息条内容不完整');
  check(mergeCard.textContent.includes('一键撤回'),'clean_merged 缺少一键撤回按钮');
  check(getComputedStyle(mergeCard.querySelector('[data-merge-revert-ask]')).whiteSpace==='nowrap','一键撤回按钮应禁止折行');
  const revertAsk=mergeCard.querySelector('[data-merge-revert-ask]');
  revertAsk.click();
  const confirmWrap=revertAsk.nextElementSibling;
  check(revertAsk.hidden&&!confirmWrap.hidden,'点击一键撤回未展开二次确认');
  mergeCard.querySelector('[data-merge-revert-cancel]').click();
  check(!revertAsk.hidden&&confirmWrap.hidden,'取消二次确认未收起');
  check(mergeCalls.length===0,'取消二次确认不应发送请求');
  // 409 冲突提示：先验证错误分支，再验证成功撤回。
  let revertConflict=true;
  customApiHandler=async(url,options,id,action)=>{
    if(action==='revert'){
      if(revertConflict)throw Object.assign(new Error('检测到合并后的后续修改，已拒绝回滚'),{status:409});
      if(id==='m_clean'){
        const next={...tree.sa_clean,version:'v2',merge_record:{...tree.sa_clean.merge_record,status:'reverted',reverted_at:1234567900}};
        tree.sa_clean=next;
        return {ok:true,result:{message:'已撤回融合'},run:next};
      }
    }
    return undefined;
  };
  mergeCard.querySelector('[data-merge-revert-ask]').click();
  mergeCard.querySelector('[data-merge-revert-confirm]').click();
  await until(()=>toasts.some(item=>item.includes('检测到合并后的后续修改')),'409 冲突未给出清晰提示');
  await until(()=>{
    const ask=body.querySelector('.merge-card[data-merge-status="clean_merged"] [data-merge-revert-ask]');
    const confirm=body.querySelector('.merge-card [data-merge-revert-confirm]');
    return Boolean(ask&&ask.getClientRects().length>0&&(!confirm||confirm.getClientRects().length===0));
  },'409 后按钮未恢复可用');
  check(subagentView.run.merge_record.status==='clean_merged','409 后不应错误修改合并状态');
  revertConflict=false;
  mergeCard=body.querySelector('.merge-card');
  mergeCard.querySelector('[data-merge-revert-ask]').click();
  mergeCard.querySelector('[data-merge-revert-confirm]').click();
  await until(()=>subagentView?.run?.merge_record?.status==='reverted'&&body.querySelector('.merge-card[data-merge-status="reverted"]'),'一键撤回成功后未更新为已撤回');
  check(mergeCalls.filter(item=>item.id==='m_clean'&&item.action==='revert').length===2,'撤回请求次数错误');
  check(body.querySelector('.merge-card').textContent.includes('已撤回'),'撤回后卡片缺少已撤回文案');
  check(body.querySelector('.merge-card [data-merge-switch-ask="ours"]')&&body.querySelector('.merge-card [data-merge-retry]'),'撤回后未保留重新切换或补指令重融合入口');

  // === 6) arbiter_merged 卡片、改选与补指令重融合 ===
  cardOf('sa_arb').click();
  await until(()=>subagentView?.run?.id==='sa_arb'&&body.querySelector('.merge-card[data-merge-status="arbiter_merged"]'),'arbiter_merged 详情卡片未渲染');
  mergeCard=body.querySelector('.merge-card');
  for(const text of ['新 AI 已自动裁决','claude-sonnet','双方逻辑可共存','modules/demo.py','验测通过','改选先合入方','改选本任务','补指令重合'])
    check(mergeCard.textContent.includes(text),'arbiter_merged 卡片缺少 '+text);
  check(mergeCard.querySelectorAll('.merge-file-pill').length===1,'arbiter_merged 冲突文件胶囊数量错误');
  // 409 冲突提示同样适用于改选前的撤回操作。
  revertConflict=true;
  mergeCard.querySelector('[data-merge-revert-ask]').click();
  mergeCard.querySelector('[data-merge-revert-confirm]').click();
  await until(()=>toasts.filter(item=>item.includes('检测到合并后的后续修改')).length>=2,'arbiter 撤回 409 未提示');
  await until(()=>body.querySelector('.merge-card[data-merge-status="arbiter_merged"] [data-merge-revert-ask]'),'arbiter 撤回失败后卡片未恢复');
  revertConflict=false;
  // 改选先合入方（ours）二次确认 + 请求载荷。
  mergeCard=body.querySelector('.merge-card');
  const switchAsk=mergeCard.querySelector('[data-merge-switch-ask="ours"]');
  switchAsk.click();
  check(switchAsk.hidden&&!switchAsk.nextElementSibling.hidden,'改选未展开二次确认');
  mergeCard.querySelector('[data-merge-switch-cancel]').click();
  check(!switchAsk.hidden&&switchAsk.nextElementSibling.hidden,'取消改选未收起二次确认');
  customApiHandler=async(url,options,id,action,payload)=>{
    if(id==='m_arb'&&action==='switch-side'){
      const next={...tree.sa_arb,version:'v3',merge_record:{...tree.sa_arb.merge_record,status:'switched',side:payload?.side||'ours'}};
      tree.sa_arb=next;
      return {ok:true,result:{message:'已改选'},run:next};
    }
    if(id==='m_arb'&&action==='retry-arbiter'){
      const next={...tree.sa_arb,version:'v4',merge_record:{...tree.sa_arb.merge_record,status:'arbiter_merged',side:'',arbiter_rationale:'按补充指令保留双方逻辑与校验。'}};
      tree.sa_arb=next;
      return {ok:true,result:{message:'已重新融合'},run:next};
    }
    return undefined;
  };
  mergeCard.querySelector('[data-merge-switch-ask="ours"]').click();
  mergeCard.querySelector('[data-merge-switch-confirm="ours"]').click();
  await until(()=>mergeCalls.some(item=>item.id==='m_arb'&&item.action==='switch-side'&&item.body?.side==='ours'),'改选先合入方请求未发送');
  await until(()=>subagentView?.run?.merge_record?.status==='switched'&&body.querySelector('.merge-card[data-merge-status="switched"]'),'改选后卡片未更新为已切换');
  check(body.querySelector('.merge-card').textContent.includes('已切换'),'改选后卡片缺少已切换文案');
  // 补指令重融合：原地展开输入框、字号 >=16px、提交时显示融合中并刷新。
  const retryButton=body.querySelector('.merge-card [data-merge-retry]');
  check(retryButton,'缺少补指令重融合按钮');
  retryButton.click();
  const retryRow=body.querySelector('.merge-card [data-merge-retry-row]');
  check(retryRow&&!retryRow.hidden,'补指令重融合输入行未原地展开');
  const retryInput=retryRow.querySelector('[data-merge-retry-input]');
  check(parseFloat(getComputedStyle(retryInput).fontSize)>=16,'补指令重融合输入框字号应不小于 16px');
  retryInput.value='保留双方校验逻辑';
  let releaseRetry=null;
  const retryPending=new Promise(resolve=>{releaseRetry=()=>resolve(undefined);});
  let retryHit=false;
  customApiHandler=async(url,options,id,action,payload)=>{
    if(id==='m_arb'&&action==='retry-arbiter'){
      retryHit=true;
      await retryPending;
      const next={...tree.sa_arb,version:'v5',merge_record:{...tree.sa_arb.merge_record,status:'arbiter_merged',side:'',arbiter_rationale:'按补充指令保留双方逻辑与校验。'}};
      tree.sa_arb=next;
      return {ok:true,result:{message:'已重新融合'},run:next};
    }
    return undefined;
  };
  retryRow.querySelector('[data-merge-retry-send]').click();
  await until(()=>retryHit,'补指令重融合请求未发送');
  await until(()=>body.querySelector('.merge-card .merge-card-status')?.textContent.includes('融合中'),'提交后未显示融合中状态');
  check(mergeCalls.some(item=>item.id==='m_arb'&&item.action==='retry-arbiter'&&item.body?.instruction==='保留双方校验逻辑'),'补指令重融合载荷错误');
  releaseRetry();
  await until(()=>subagentView?.run?.merge_record?.status==='arbiter_merged'&&body.querySelector('.merge-card[data-merge-status="arbiter_merged"]')?.textContent.includes('按补充指令保留双方逻辑'),'补指令重融合完成后未刷新裁决卡片');

  // === 7) conflict_pending 卡片与采用本任务 ===
  cardOf('sa_pend').click();
  await until(()=>subagentView?.run?.id==='sa_pend'&&body.querySelector('.merge-card[data-merge-status="conflict_pending"]'),'conflict_pending 详情卡片未渲染');
  mergeCard=body.querySelector('.merge-card');
  for(const text of ['待决冲突','命中高风险合并红线：数据库迁移','db/migrations/001.sql','采用先合入方','采用本任务','补一句话重融合'])
    check(mergeCard.textContent.includes(text),'conflict_pending 卡片缺少 '+text);
  check(getComputedStyle(mergeCard.querySelector('[data-merge-switch-ask="ours"]')).whiteSpace==='nowrap','待决卡片按钮应禁止折行');
  customApiHandler=async(url,options,id,action,payload)=>{
    if(id==='m_pend'&&action==='switch-side'){
      const next={...tree.sa_pend,version:'v2',merge_record:{...tree.sa_pend.merge_record,status:'switched',side:payload?.side||'theirs'}};
      tree.sa_pend=next;
      return {ok:true,result:{message:'已采用本任务'},run:next};
    }
    return undefined;
  };
  mergeCard.querySelector('[data-merge-switch-ask="theirs"]').click();
  mergeCard.querySelector('[data-merge-switch-confirm="theirs"]').click();
  await until(()=>mergeCalls.some(item=>item.id==='m_pend'&&item.action==='switch-side'&&item.body?.side==='theirs'),'采用本任务请求未发送或 side 错误');
  await until(()=>subagentView?.run?.merge_record?.status==='switched'&&body.querySelector('.merge-card[data-merge-status="switched"]'),'采用本任务后卡片未更新');
  check(body.querySelector('.merge-card').textContent.includes('当前采用本任务'),'采用本任务后卡片缺少状态文案');

  // === 8) WS 事件更新内存记录并给轻提示 ===
  const wsRun={...makeRun('sa_ws'),merge_record:null};
  state.messages=[{id:2,role:'assistant',status:'done',content:'',subagent_runs:[wsRun]}];
  handleSubagentMergeUpdated({type:'subagent_merge_updated',run_id:'sa_ws',merge_record:{id:'m_ws',run_id:'sa_ws',status:'conflict_pending',conflict_files:['x.py']}});
  check(wsRun.merge_record?.id==='m_ws'&&wsRun.merge_record.status==='conflict_pending','WS 事件未更新内存子代理记录');
  check(toasts.some(item=>item.includes('待决冲突')),'WS 待决冲突未给出轻提示');
}

const script=frontendSource.replace('  init();',
  `(${scenario.toString()})().then(()=>report('通过'),error=>report(error.stack));`);
const page=fs.readFileSync(path.join(root,'index.html'),'utf8').replace('<head>','<head><script>function report(result){fetch("/result",{method:"POST",body:result})}window.onerror=m=>report(String(m));</script>');
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'subagent-merge-ui-'));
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
  timer=setTimeout(()=>finish('浏览器测试超时'),45000);
});
process.on('exit',()=>fs.rmSync(profile,{recursive:true,force:true,maxRetries:3}));
