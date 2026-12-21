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
    for(let tries=0;tries<160;tries++){if(fn())return;await wait(30);}
    throw Error(label);
  }
  const toasts=[];
  showToast=message=>{toasts.push(String(message));};

  // === 1) 测试请求桩：项目策略读写、合并动作与模式弹层基础请求 ===
  const policyGets=[],policyPuts=[],policyDeletes=[],mergeCalls=[];
  let policyState={
    workspace_dir:'/workspace/demo',isolation_mode:'off',conflict_policy:'manual',isolate_main_turns:false,
    extra_skip_dirs:['tmp'],include_dirs:[],extra_high_risk_patterns:['billing/*'],verify_cmds:['pytest -q'],
    ecosystems:['python','node','go','rust'],shared_dirs:['__pycache__'],manifest_files:['pyproject.toml'],
    source:'db',has_db_override:true,has_project_file:false
  };
  let customMergeHandler=null;
  let putHit=false,releasePut=null;
  const putGate=new Promise(resolve=>{releasePut=resolve;});
  apiFetch=async(url,options={})=>{
    const method=String(options.method||'GET').toUpperCase();
    const body=options.body?JSON.parse(options.body):null;
    const parsed=new URL(String(url),'http://localhost');
    if(parsed.pathname==='/api/workspaces/merge-policy'){
      const dir=parsed.searchParams.get('workspace_dir');
      if(method==='GET'){
        policyGets.push({url:String(url),dir});
        return {ok:true,policy:{...policyState}};
      }
      if(method==='PUT'){
        policyPuts.push({url:String(url),dir,body});
        if(!putHit){putHit=true;await putGate;}
        policyState={...policyState,...body,source:'db',has_db_override:true,has_project_file:false};
        return {ok:true,policy:{...policyState}};
      }
      if(method==='DELETE'){
        policyDeletes.push({url:String(url),dir});
        policyState={...policyState,isolation_mode:'auto_merge',conflict_policy:'auto_last_intent',
          isolate_main_turns:true,extra_skip_dirs:[],extra_high_risk_patterns:[],verify_cmds:[],
          source:'ui_prefs',has_db_override:false,has_project_file:false};
        return {ok:true,policy:{...policyState}};
      }
    }
    if(String(url)==='/api/ui-prefs'&&method==='POST')return {ok:true,ui_prefs:{}};
    const mergeMatch=/^\/api\/subagents\/merges\/([^/]+)\/(revert|switch-side|retry-arbiter)$/.exec(parsed.pathname);
    if(mergeMatch){
      const id=decodeURIComponent(mergeMatch[1]),action=mergeMatch[2];
      mergeCalls.push({id,action,body});
      if(customMergeHandler){
        const handled=await customMergeHandler(id,action,body);
        if(handled!==undefined)return handled;
      }
      throw Error('未预期的合并请求 '+url);
    }
    if(parsed.pathname==='/api/subagents/harnesses')return {harnesses:[]};
    throw Error('未预期请求 '+method+' '+url);
  };

  // === 2) 模式弹层基础状态 ===
  state.activeThreadId='thread';
  state.uiPrefs.drawer_open=false;
  state.workspaceDir='/workspace/demo';
  state.workspaces=[{id:'demo',name:'演示项目',path:'/workspace/demo'}];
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
  await until(()=>pop.querySelector('details.mode-project-policy'),'模式弹层未渲染当前项目专属规则折叠块');
  let details=pop.querySelector('details.mode-project-policy');
  check(details.querySelector('.mode-project-policy-head')?.textContent.includes('当前项目专属规则'),'折叠头缺少当前项目专属规则标题');
  check(details.querySelector('.mode-project-policy-head')?.textContent.includes('演示项目'),'折叠头未展示当前工作区名称');

  // === 3) 展开拉取 GET、来源徽标与技术栈胶囊 ===
  details.querySelector('.mode-project-policy-head').click();
  await until(()=>policyGets.length===1,'展开当前项目专属规则未触发 GET');
  check(policyGets[0].dir==='/workspace/demo','GET 缺少 workspace_dir 查询参数');
  await until(()=>pop.querySelector('details.mode-project-policy [data-policy-source="db"]'),'GET 返回后未刷新生效来源徽标');
  details=pop.querySelector('details.mode-project-policy');
  check(details.open,'GET 返回重绘后折叠块不应自动收起');
  check(details.querySelector('.mode-project-source')?.textContent==='本项目覆盖','生效来源徽标应显示本项目覆盖');
  const ecoTexts=[...details.querySelectorAll('.mode-project-ecos .mode-project-eco')].map(el=>el.textContent.trim());
  check(ecoTexts.join(',')==='Python,Node,Go,Rust','技术栈胶囊展示错误：'+ecoTexts.join(','));
  check(details.scrollWidth<=details.clientWidth+1,'项目规则折叠块横向溢出 '+details.scrollWidth+'/'+details.clientWidth);
  const body=details.querySelector('.mode-project-policy-body');
  check(body.scrollWidth<=body.clientWidth+1,'项目规则正文横向溢出 '+body.scrollWidth+'/'+body.clientWidth);

  // === 4) 控件初值、字号与草稿修改 ===
  check(details.querySelector('[data-project-isolation-mode="off"]')?.getAttribute('aria-pressed')==='true','本项目并行策略初值错误');
  check(details.querySelector('[data-project-conflict-policy="manual"]')?.getAttribute('aria-pressed')==='true','本项目冲突裁决初值错误');
  check(details.querySelector('[data-project-isolate-main="false"]')?.getAttribute('aria-pressed')==='true','并发主对话自动隔离初值错误');
  for(const input of details.querySelectorAll('.mode-project-input')){
    check(parseFloat(getComputedStyle(input).fontSize)>=16,'项目规则输入框字号应不小于 16px');
    check(input.scrollWidth<=input.clientWidth+1,'项目规则输入框横向溢出');
  }
  details.querySelector('[data-project-isolation-mode="auto_merge"]').click();
  details.querySelector('[data-project-conflict-policy="auto_compat_only"]').click();
  details.querySelector('[data-project-isolate-main="true"]').click();
  check(details.querySelector('[data-project-isolation-mode="auto_merge"]')?.getAttribute('aria-pressed')==='true','并行策略点击后选中态未更新');
  check(details.querySelector('[data-project-conflict-policy="auto_compat_only"]')?.getAttribute('aria-pressed')==='true','冲突裁决点击后选中态未更新');
  check(details.querySelector('[data-project-isolate-main="true"]')?.getAttribute('aria-pressed')==='true','自动隔离点击后选中态未更新');
  const setField=(field,value)=>{
    const input=details.querySelector(`[data-project-field="${field}"]`);
    input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));
  };
  setField('extra_skip_dirs','tmp2\ncache, dist');
  setField('extra_high_risk_patterns','billing/*, migrations/*');
  setField('verify_cmds','pytest -q\nmake test');

  // === 5) 保存 PUT：防连点、载荷与轻提示 ===
  details.querySelector('[data-project-save]').click();
  await until(()=>putHit,'保存本项目规则未发送 PUT');
  const savingBtn=pop.querySelector('[data-project-save]');
  check(savingBtn?.disabled&&savingBtn.textContent.includes('保存中'),'保存态未禁用按钮或缺少保存中文案');
  savingBtn.click();
  await wait(60);
  check(policyPuts.length===1,'保存态未防止重复提交');
  releasePut();
  await until(()=>policyPuts.length===1&&toasts.some(item=>item.includes('保存')),'保存成功未给出轻提示');
  const put=policyPuts[0];
  check(put.dir==='/workspace/demo'&&put.body.workspace_dir==='/workspace/demo','PUT 缺少工作区目录');
  check(put.body.isolation_mode==='auto_merge'&&put.body.conflict_policy==='auto_compat_only'&&put.body.isolate_main_turns===true,'PUT 策略字段错误');
  check(JSON.stringify(put.body.extra_skip_dirs)==='["tmp2","cache","dist"]','PUT 额外跳过目录解析错误');
  check(JSON.stringify(put.body.extra_high_risk_patterns)==='["billing/*","migrations/*"]','PUT 高风险路径解析错误');
  check(JSON.stringify(put.body.verify_cmds)==='["pytest -q","make test"]','PUT 验测命令解析错误');
  await until(()=>{
    const btn=pop.querySelector('[data-project-save]');
    return btn&&!btn.disabled&&btn.textContent.includes('保存本项目规则');
  },'保存完成后按钮未恢复可用');

  // === 6) 本地短缓存：收起后再次展开不重复闪烁请求 ===
  details=pop.querySelector('details.mode-project-policy');
  details.open=false;details.dispatchEvent(new Event('toggle'));
  details.open=true;details.dispatchEvent(new Event('toggle'));
  await wait(80);
  check(policyGets.length===1,'短缓存失效，重复展开触发了多余 GET');

  // === 7) 恢复继承全局 DELETE ===
  details=pop.querySelector('details.mode-project-policy');
  details.querySelector('[data-project-reset]').click();
  await until(()=>policyDeletes.length===1,'恢复继承全局未发送 DELETE');
  check(policyDeletes[0].dir==='/workspace/demo','DELETE 缺少 workspace_dir 查询参数');
  await until(()=>toasts.some(item=>item.includes('继承全局')),'恢复继承全局未给出轻提示');
  await until(()=>pop.querySelector('details.mode-project-policy [data-policy-source="global"]'),'恢复后来源徽标未回到继承全局');
  details=pop.querySelector('details.mode-project-policy');
  check(details.querySelector('.mode-project-source')?.textContent==='继承全局','恢复后徽标文案错误');

  // === 8) workspace_merge_policy_updated：清缓存并同步刷新展开面板 ===
  policyState={...policyState,source:'project_file',has_project_file:true,has_db_override:false,
    ecosystems:['rust'],isolation_mode:'off',conflict_policy:'manual',isolate_main_turns:false};
  handleWorkspaceMergePolicyUpdated({type:'workspace_merge_policy_updated',workspace_dir:'/workspace/demo'});
  await until(()=>policyGets.length===2,'workspace_merge_policy_updated 未清缓存并重新拉取');
  await until(()=>pop.querySelector('details.mode-project-policy [data-policy-source="project_file"]'),'策略更新事件后弹层未同步刷新来源徽标');
  details=pop.querySelector('details.mode-project-policy');
  check(details.querySelector('.mode-project-source')?.textContent==='项目配置文件','项目配置文件来源徽标错误');
  check([...details.querySelectorAll('.mode-project-eco')].map(el=>el.textContent.trim()).join(',')==='Rust','策略更新后技术栈胶囊未刷新');
  $('modeChipBtn').click();

  // === 9) 主对话 turn_isolation_active：状态条轻量刷新 ===
  state.uiPrefs.thinking_display='expanded';
  const message={id:501,role:'assistant',engine:'codex',status:'done',content:'已完成修改',tool_events:[],subagent_runs:[]};
  state.messages=[message];
  const chat=$('chatStream');
  chat.innerHTML=renderCard(message,0);
  check(!chat.querySelector('.turn-isolation-banner'),'普通消息不应渲染隔离状态条');
  handleTurnIsolationActive({type:'turn_isolation_active',thread_id:'thread',message_id:501,active:true,isolation_mode:'worktree'});
  check(message._isolationActive===true&&message.turn_isolation_active===true,'隔离状态未写入对应消息');
  let banner=chat.querySelector('.turn-isolation-banner');
  check(banner&&banner.textContent.includes('同目录并发')&&banner.textContent.includes('隔离副本并行修改')&&banner.textContent.includes('完工自动融合'),'主对话隔离状态条文案不完整');

  // === 10) subagent_merge_updated（holder_kind=main_turn）：渲染主对话融合卡片 ===
  handleSubagentMergeUpdated({type:'subagent_merge_updated',holder_kind:'main_turn',message_id:501,
    merge_record:{id:'m_main',status:'arbiter_merged',isolation_mode:'worktree',policy:'auto_last_intent',
      arbiter_model:'claude-sonnet',arbiter_decision:'merged_both',arbiter_rationale:'双方逻辑可共存，保留新增校验。',
      conflict_files:['modules/demo.py'],merged_files:['modules/demo.py'],verify_passed:true,verify_summary:'pytest 通过'}});
  check(message.merge_record?.id==='m_main'&&message.merge_record.status==='arbiter_merged','主对话融合记录未写入消息');
  await until(()=>chat.querySelector('.main-merge-card[data-merge-status="arbiter_merged"]'),'主对话融合卡片未渲染');
  let mainCard=chat.querySelector('.main-merge-card');
  check(mainCard.textContent.includes('新 AI 已自动裁决')&&mainCard.textContent.includes('claude-sonnet')&&mainCard.textContent.includes('双方逻辑可共存'),'主对话融合卡片内容不完整');
  check(mainCard.querySelector('[data-merge-revert-ask]')&&mainCard.querySelector('[data-merge-switch-ask="ours"]')&&mainCard.querySelector('[data-merge-switch-ask="theirs"]')&&mainCard.querySelector('[data-merge-retry]'),'主对话融合卡片缺少操作按钮');
  check(mainCard.scrollWidth<=mainCard.clientWidth+1,'主对话融合卡片横向溢出 '+mainCard.scrollWidth+'/'+mainCard.clientWidth);

  // === 11) 一键撤回（二次确认、取消、成功刷新） ===
  const revertAsk=mainCard.querySelector('[data-merge-revert-ask]');
  revertAsk.click();
  const revertConfirmWrap=revertAsk.nextElementSibling;
  check(revertAsk.hidden&&!revertConfirmWrap.hidden,'主对话撤回未展开二次确认');
  mainCard.querySelector('[data-merge-revert-cancel]').click();
  check(!revertAsk.hidden&&revertConfirmWrap.hidden,'主对话取消撤回未收起二次确认');
  check(mergeCalls.length===0,'取消撤回不应发送请求');
  customMergeHandler=async(id,action,body)=>{
    if(id==='m_main'&&action==='revert'){
      return {ok:true,result:{message:'已撤回融合'},merge_record:{...message.merge_record,status:'reverted',reverted_at:1234567900}};
    }
    if(id==='m_main'&&action==='switch-side'){
      return {ok:true,result:{message:'已采用本任务'},merge_record:{...message.merge_record,status:'switched',side:body?.side||'theirs'}};
    }
    if(id==='m_main'&&action==='retry-arbiter'){
      return {ok:true,result:{message:'已重新融合'},merge_record:{...message.merge_record,status:'arbiter_merged',side:'',arbiter_rationale:'按补充指令保留双方逻辑与校验。'}};
    }
    return undefined;
  };
  mainCard.querySelector('[data-merge-revert-ask]').click();
  mainCard.querySelector('[data-merge-revert-confirm]').click();
  await until(()=>mergeCalls.some(item=>item.id==='m_main'&&item.action==='revert'),'主对话一键撤回未发送 revert 请求');
  await until(()=>message.merge_record?.status==='reverted'&&chat.querySelector('.main-merge-card[data-merge-status="reverted"]'),'主对话撤回成功后卡片未刷新为已撤回');
  await until(()=>toasts.some(item=>item.includes('已撤回融合')),'主对话撤回成功未给出清晰提示');
  mainCard=chat.querySelector('.main-merge-card');
  check(mainCard.textContent.includes('已撤回'),'主对话撤回后卡片缺少已撤回文案');

  // === 12) 改选先合入方/本任务 ===
  const switchAsk=mainCard.querySelector('[data-merge-switch-ask="theirs"]');
  check(switchAsk,'撤回后缺少改选本任务入口');
  switchAsk.click();
  check(switchAsk.hidden&&!switchAsk.nextElementSibling.hidden,'主对话改选未展开二次确认');
  switchAsk.nextElementSibling.querySelector('[data-merge-switch-cancel]').click();
  check(!switchAsk.hidden&&switchAsk.nextElementSibling.hidden,'主对话取消改选未收起二次确认');
  mainCard.querySelector('[data-merge-switch-ask="theirs"]').click();
  mainCard.querySelector('[data-merge-switch-confirm="theirs"]').click();
  await until(()=>mergeCalls.some(item=>item.id==='m_main'&&item.action==='switch-side'&&item.body?.side==='theirs'),'主对话改选本任务未发送 switch-side 请求');
  await until(()=>message.merge_record?.status==='switched'&&chat.querySelector('.main-merge-card[data-merge-status="switched"]'),'主对话改选后卡片未更新为已切换');
  await until(()=>toasts.some(item=>item.includes('已采用本任务')),'主对话改选成功未给出清晰提示');
  mainCard=chat.querySelector('.main-merge-card');
  check(mainCard.textContent.includes('当前采用本任务'),'主对话改选后卡片缺少当前采用本任务文案');

  // === 13) 补指令重融合 ===
  mainCard.querySelector('[data-merge-retry]').click();
  const retryRow=mainCard.querySelector('[data-merge-retry-row]');
  check(retryRow&&!retryRow.hidden,'主对话补指令重融合输入行未展开');
  const retryInput=retryRow.querySelector('[data-merge-retry-input]');
  check(parseFloat(getComputedStyle(retryInput).fontSize)>=16,'主对话补指令输入框字号应不小于 16px');
  retryInput.value='保留双方校验逻辑';
  retryRow.querySelector('[data-merge-retry-send]').click();
  await until(()=>mergeCalls.some(item=>item.id==='m_main'&&item.action==='retry-arbiter'&&item.body?.instruction==='保留双方校验逻辑'),'主对话补指令重融合未发送请求或载荷错误');
  await until(()=>message.merge_record?.status==='arbiter_merged'&&chat.querySelector('.main-merge-card[data-merge-status="arbiter_merged"]')?.textContent.includes('按补充指令保留双方逻辑'),'主对话补指令重融合完成后卡片未刷新');

  // === 14) 隔离状态结束：横幅轻量移除 ===
  handleTurnIsolationActive({type:'turn_isolation_active',thread_id:'thread',message_id:501,active:false});
  check(message._isolationActive===false&&message.turn_isolation_active===false,'隔离结束状态未写入消息');
  check(!chat.querySelector('.turn-isolation-banner'),'隔离结束后状态条未移除');
}

const script=frontendSource.replace('  init();',
  `(${scenario.toString()})().then(()=>report('通过'),error=>report(error.stack));`);
const page=fs.readFileSync(path.join(root,'index.html'),'utf8').replace('<head>','<head><script>function report(result){fetch("/result",{method:"POST",body:result})}window.onerror=m=>report(String(m));</script>');
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'workspace-merge-policy-ui-'));
let browser,timer,done=false;
function finish(result){
  if(done)return;done=true;clearTimeout(timer);console.log(result);process.exitCode=result==='通过'?0:1;
  browser?.kill();server.close();server.closeAllConnections();
}
const server=http.createServer((req,res)=>{
  if(req.url==='/result'){let body='';req.on('data',chunk=>body+=chunk);req.on('end',()=>{res.end('ok');finish(body);});return;}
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
  timer=setTimeout(()=>finish('浏览器测试超时'),60000);
});
process.on('exit',()=>fs.rmSync(profile,{recursive:true,force:true,maxRetries:3}));
