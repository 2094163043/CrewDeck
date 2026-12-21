'use strict';
const fs=require('node:fs'), http=require('node:http'), os=require('node:os'), path=require('node:path');
const {spawn}=require('node:child_process');
const root=path.resolve(__dirname,'../static');
const srcDir=path.join(root,'src');
const {FRONTEND_MODULES}=require('../scripts/build_app_js.mjs');
// 与正式构建使用同一模块清单、包裹和拼接方式；仅不执行构建瘦身与产物发布。
const frontendSource="(() => {\n  'use strict';\n"+FRONTEND_MODULES
  .map(name=>fs.readFileSync(path.join(srcDir,name),'utf8')).join('')+'})();\n';
async function* scenario(){
  const check=(ok,msg)=>{if(!ok)throw Error(msg);};
  async function until(test,label){
    for(let i=0;i<100;i++){if(test())return;await new Promise(resolve=>setTimeout(resolve,30));}
    throw Error(label);
  }
  const one=(parent,sel)=>{const el=parent.querySelector(sel);check(el,'找不到 '+sel);return el;};
  const changed='src/有 空格.js',outside='outside.txt',id='sa_deck',url='/api/subagents/runs/'+id;
  const run={id,depth:1,harness:'codex',status:'done',permission_mode:'plan',round_index:2,max_rounds:3,
    task_kind:'review',task:'核查本轮差异',routing_reason:'主力配额达到阈值',allowed_paths:['src/'],
    ancestors:[{id,depth:1}],thinking:'逐项核查',file_changes:[
      {path:changed,change_type:'modified',added_lines:1,removed_lines:1,can_revert:true,diff_text:'-旧值\n+新值'},
      {path:outside,change_type:'added',added_lines:1,removed_lines:0,out_of_scope:true,diff_text:'+越界内容'}]};
  const engine={id:'codex',name:'Codex',logged_in:true,installed:true};
  const harnesses=[engine,
    {id:'claude',name:'Claude',logged_in:true,installed:true},
    {id:'agy',name:'AGY',logged_in:true,installed:true},
    {id:'kimi',name:'Kimi',logged_in:true,installed:true},
    {id:'glm',name:'GLM',logged_in:true,installed:true},
    {id:'custom_fb4a4a20',name:'NPU365',logged_in:true,installed:true,is_custom:true},
    {id:'custom_openai_official',name:'OpenAI 官方 API',logged_in:true,installed:true,is_custom:true},
    {id:'workbuddy',name:'WorkBuddy',logged_in:true,installed:true},
    {id:'droid',name:'Droid',logged_in:true,installed:true},
    {id:'openclaw',name:'OpenClaw',logged_in:true,installed:true},
    {id:'muse',name:'Muse',logged_in:true,installed:true},
    {id:'pi',name:'Pi',logged_in:false,installed:true},
    {id:'custom_gw_dup',name:'重复网关渠道',logged_in:true,installed:true,is_custom:true}];
  const prefs=[],writes=[],diffs=[],unexpected=[];
  const realFetch=window.fetch.bind(window);
  // 只接管本页 API；不连接线上服务。保留 apiFetch、偏好防抖和事件委托的真实路径。
  window.fetch=async (input,opts={})=>{
    if(!String(input).startsWith('/api/'))return realFetch(input,opts);
    const method=opts.method||'GET',body=opts.body&&JSON.parse(opts.body);
    if(method==='POST' && input!=='/api/ui-prefs')writes.push({input,body});
    if(input==='/api/subagents/harnesses' && method==='GET')return Response.json({harnesses});
    if(input==='/api/ui-prefs' && method==='POST'){prefs.push(body);return Response.json({});}
    if(input===url && method==='GET')return Response.json({run});
    if(input===url+'/diff?path='+encodeURIComponent(changed) && method==='GET'){
      diffs.push(input);return Response.json({diff:' context\n'.repeat(162)+'+完整差异末行'});
    }
    if(input===url+'/revert-file' && method==='POST'){
      return Response.json({run:{...run,file_changes:run.file_changes.map(fc=>fc.path===body.path?{...fc,reverted:true}:fc)}});
    }
    unexpected.push(method+' '+input);return Response.json({}, {status:404});
  };
  state.activeThreadId='thread'; state.uiPrefs.drawer_open=false;
  Object.assign(state.uiPrefs,{subagent_escalate_effort:false,subagent_models:{codex:{model:'test-model',effort:'low'}}});
  // 出厂默认值与范围由 bootstrap 下发，这里按后端口径注入。
  state.subagentRuntimeDefaults={subagent_step_timeout:180,default_subagent_timeout:1500,
    subagent_verify_rounds:2,delegate_review_rounds:2,delegate_direct_max_files:2};
  state.subagentRuntimeLimits={subagent_step_timeout:[60,600],default_subagent_timeout:[180,1800],
    subagent_verify_rounds:[0,3],delegate_review_rounds:[1,3],delegate_direct_max_files:[0,3]};
  bindEvents();
  initMotionCraft();
  // 读写执行默认态点击模式胶囊仅打开主浮层且不展示角色页签；主审子做态则直接打开执行子代理页签。
  const pop=$('modelPopover');$('modeChipBtn').click();
  check(!pop.hidden&&pop.dataset.popoverTab==='main'&&!pop.querySelector('.model-role-tabs'),'读写执行态不应展示子代理页签');
  $('modeChipBtn').click();check(pop.hidden,'再次点击模式胶囊应收起浮层');
  state.permissionMode='delegate';syncModeChip();
  $('modeChipBtn').click();
  check(!pop.hidden&&pop.dataset.popoverTab==='subagent'&&Boolean(pop.querySelector('.model-role-tabs')),'模式浮层未打开子代理页签');
  await until(()=>pop.querySelector('[data-toggle-pref="subagent_escalate_effort"]'),'验收与升档开关未显示');
  const eco=()=>one(pop,'.mode-eco-box');
  const summary=one(eco(),'summary');check(summary.textContent.includes('验收与升档'),'折叠区标题');summary.click();
  check(!pop.querySelector('[data-eco-harness],[data-toggle-pref="subagent_auto_route"]'),'轻量槽入口应已删除');
  check(!one(eco(),'[data-runtime-reset]').disabled,'关闭打回升档即视为自定义，恢复默认应可用');
  async function preference(selector,expected){
    check(eco().open,'分流选项意外折叠');check(!pop.querySelector('select,button:not([type])'),'浮层表单契约');
    const count=prefs.length;
    one(eco(),selector).click();await until(()=>prefs.length>count,'偏好未写入 '+selector);
    check(prefs.length===count+1,'偏好重复请求');
    for(const [key,value] of Object.entries(expected))check(prefs[count][key]===value,'偏好载荷错误 '+key);
  }
  await preference('[data-toggle-pref="subagent_escalate_effort"]',{subagent_escalate_effort:true});check(!Object.hasOwn(prefs[prefs.length-1],'agy_native_orchestrator'),'escalate 增量载荷错误');
  check(one(eco(),'[data-runtime-reset]').disabled,'未自定义时恢复默认应禁用');
  await preference('[data-toggle-pref="agy_native_orchestrator"]',{agy_native_orchestrator:false});check(!Object.hasOwn(prefs[prefs.length-1],'subagent_escalate_effort')&&state.uiPrefs.subagent_escalate_effort===true,'AGY 开关增量载荷错误');
  await preference('[data-toggle-pref="agy_native_orchestrator"]',{agy_native_orchestrator:true});
  async function runtimeInput(key,raw,expected){
    const input=one(eco(),`[data-runtime-input="${key}"]`),count=prefs.length;
    check(Number(input.value)===state.subagentRuntimeDefaults[key]||Number.isInteger(state.uiPrefs[key]),'数值输入未显示当前值 '+key);
    input.value=String(raw);input.dispatchEvent(new Event('change',{bubbles:true}));
    await until(()=>prefs.length>count,'数值未写入 '+key);
    check(prefs.length===count+1&&prefs[count][key]===expected&&Object.keys(prefs[count]).length===1,'数值载荷错误 '+key);
    check(Number(one(eco(),`[data-runtime-input="${key}"]`).value)===expected,'数值回显错误 '+key);
  }
  await runtimeInput('subagent_step_timeout',240,240);
  await runtimeInput('subagent_step_timeout',10,60);
  await runtimeInput('default_subagent_timeout',5000,1800);
  check(eco().open&&!one(eco(),'[data-runtime-reset]').disabled,'自定义后恢复默认应可用');
  await preference('[data-runtime-reset]',{subagent_step_timeout:null,default_subagent_timeout:null,subagent_verify_rounds:null,
    delegate_review_rounds:null,delegate_direct_max_files:null,subagent_escalate_effort:true});
  check(Number(one(eco(),'[data-runtime-input="subagent_step_timeout"]').value)===180
    &&Number(one(eco(),'[data-runtime-input="default_subagent_timeout"]').value)===1500
    &&one(eco(),'[data-runtime-reset]').disabled,'恢复默认后未回落出厂值');
  $('modeChipBtn').click();

  // 三个 CLI 账号共用一个 Codex 标签，子代理独立选择挂载账号及其目录。
  // 同引擎主审/子代理分号隔离：主审与子代理同为 codex 时，切换子代理账号不得影响全局主账号。
  state.selectedEngine='codex';state.permissionMode='delegate';state.defaultSubagent='codex';state.uiPrefs.show_unauth_engines=false;
  state.engines=[engine,
    {id:'claude',name:'Claude',logged_in:true,installed:true},
    {id:'agy',name:'AGY',logged_in:true,installed:true},
    {id:'kimi',name:'Kimi',logged_in:true,installed:true},
    {id:'glm',name:'GLM',logged_in:true,installed:true},
    {id:'workbuddy',name:'WorkBuddy',logged_in:true,installed:true},
    {id:'droid',name:'Droid',logged_in:true,installed:true},
    {id:'openclaw',name:'OpenClaw',logged_in:true,installed:true},
    {id:'muse',name:'Muse',logged_in:true,installed:true}];
  state.customProviders=[
    {id:'custom_fb4a4a20',name:'NPU365',has_key:true,models:['deepseek-v4.1-flash','kimi-k2.5'],default_model:'deepseek-v4.1-flash'},
    {id:'custom_openai_official',name:'OpenAI 官方 API',has_key:true,models:['gpt-5.4'],default_model:'gpt-5.4'},
    {id:'custom_nokey',name:'未配密钥渠道',has_key:false,models:[],default_model:''}];
  state.engineAccounts={codex:{active:'default',items:[
    {id:'default',name:'默认账号'},{id:'acct_1',name:'NPU365'},{id:'acct_2',name:'OpenAI 官方 API'}]}};
  state.gatewayBindings={codex:{acct_1:{provider_id:'custom_fb4a4a20'},acct_2:{provider_id:'custom_openai_official'}}};
  $('modeChipBtn').click();check(!pop.hidden&&pop.dataset.popoverTab==='subagent','模式浮层未打开子代理页签');
  // 新契约：子代理页签默认直接外露账号按钮，不再要求先点状态条展开。
  await until(()=>pop.querySelector('[data-account-picker-toggle="subagent-account"]'),'账号状态条未渲染');
  await until(()=>pop.querySelector('[data-subagent-account="acct_1"]'),'NPU365 子代理账号未显示');
  // 一体化浮层不再使用旧折叠容器，改为断言子代理配置区默认实际可见。
  const subagentContent=one(pop,'.mode-subagent-content');
  check(subagentContent.getClientRects().length>0&&getComputedStyle(subagentContent).display!=='none','子代理区默认不可见');
  const noSpill=label=>{
    for(const [node,name] of [[pop,'浮层'],...['.model-tabs','.mode-models','.mode-efforts'].map(sel=>[one(pop,sel),sel])]){
      check(node.scrollWidth<=node.clientWidth,`${label} ${name} 横向溢出 ${node.scrollWidth}>${node.clientWidth}`);
    }
  };
  function checkRuntimeLayout(){
    const bounds=pop.getBoundingClientRect(),buttons=[];
    const rows=pop.querySelectorAll('.mode-runtime');
    check([...rows].map(row=>one(row,'strong').textContent).join(',')==='单步超时,整单上限,验收复审,小单直做,主审打回,等锁超时,并行拆分','运行设置行顺序（仅保留并行拆分）');
    check(!pop.textContent.includes('单账号并发上限'),'设置面板不应再出现单账号并发上限');
    for(const row of rows){
      const title=one(row,'strong'),group=one(row,'.mode-timeout-group');
      for(const el of [row,group]){
        const rect=el.getBoundingClientRect();
        check(rect.left>=bounds.left && rect.right<=bounds.right && el.scrollWidth<=el.clientWidth,`运行设置横向溢出 ${title.textContent} ${el.className} scroll=${el.scrollWidth}/${el.clientWidth} rect=${rect.left}/${rect.right} pop=${bounds.left}/${bounds.right}`);
      }
      // 运行参数改为纵向卡片：标题在上、按钮组在下，允许 1px 取整误差且不得相交。
      const titleRect=title.getBoundingClientRect(),groupRect=group.getBoundingClientRect();
      check(titleRect.bottom<=groupRect.top+1,'标题与按钮相叠 '+title.textContent);
      const choices=[...group.querySelectorAll('button')];
      for(const el of [title,...choices]){
        const range=document.createRange();range.selectNodeContents(el);
        check(range.getClientRects().length===1,'文字折行或隐藏 '+el.textContent);
      }
      for(const el of choices){
        const rect=el.getBoundingClientRect();
        check(el.getClientRects().length && rect.width>0 && rect.height>0 && el.type==='button' && el.hasAttribute('aria-pressed'),'按钮不可用 '+el.textContent);
        check(rect.left>=bounds.left && rect.right<=bounds.right,'按钮越出浮层 '+el.textContent);
        check(buttons.every(b=>rect.left>=b.right||rect.right<=b.left||rect.top>=b.bottom||rect.bottom<=b.top),'点击区重叠 '+el.textContent);
        buttons.push(rect);
      }
    }
    const parallelGroup=one(pop,'[data-mc-slider-key="subagent-delegate-parallel"]');
    check([...parallelGroup.querySelectorAll('button')].map(el=>el.textContent).join(',')==='串行,2 路,4 路,6 路,8 路','并行拆分应为 1/2/4/6/8 五档');
    check(!pop.textContent.includes('积极'),'并行拆分仍含积极字样');
    const popScroll=pop.scrollTop,bodyScroll=pop.querySelector('.model-mode-body')?.scrollTop;
    parallelGroup.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
    const groupRect=parallelGroup.getBoundingClientRect(),choiceRects=[...parallelGroup.querySelectorAll('button')].map(el=>el.getBoundingClientRect());
    const topSpread=Math.max(...choiceRects.map(rect=>rect.top))-Math.min(...choiceRects.map(rect=>rect.top));
    check(topSpread<=2,'并行拆分按钮折行 topSpread='+topSpread);
    check(groupRect.height>=28&&groupRect.height<=40,'并行拆分按钮组高度异常 '+groupRect.height);
    check(parallelGroup.scrollWidth<=parallelGroup.clientWidth,'并行拆分按钮组横向溢出');
    check(document.documentElement.scrollWidth<=innerWidth,'页面横向溢出');
    for(const button of parallelGroup.querySelectorAll('button')){
      const rect=button.getBoundingClientRect();
      check(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2)===button,'并行拆分按钮中心未命中 '+button.textContent);
    }
    pop.scrollTop=popScroll;const modeBody=pop.querySelector('.model-mode-body');if(modeBody)modeBody.scrollTop=bodyScroll;
  }
  async function checkParallelSlider(value){
    await until(()=>{
      const group=one(pop,'[data-mc-slider-key="subagent-delegate-parallel"]'),active=one(group,`[data-delegate-parallel="${value}"][aria-pressed="true"]`);
      const pill=group.querySelector('.mc-pill-slider');if(!pill)return false;
      const hostRect=group.getBoundingClientRect(),activeRect=active.getBoundingClientRect();
      const matrix=new DOMMatrixReadOnly(getComputedStyle(pill).transform);
      return Math.abs(matrix.m41-(activeRect.left-hostRect.left+group.scrollLeft))<=1
        &&Math.abs(matrix.m42-(activeRect.top-hostRect.top+group.scrollTop))<=1
        &&Math.abs(parseFloat(pill.style.width)-activeRect.width)<=1
        &&Math.abs(parseFloat(pill.style.height)-activeRect.height)<=1;
    },'并行拆分滑块未对齐 '+value);
  }
  const waitKey='subagent_lock_wait_sec',parallelKey='delegate_max_parallel';
  const current=attr=>one(pop,`[data-${attr}][aria-pressed="true"]`);
  for(const [attr,label,value] of [['step-timeout','3m','180'],['timeout','25m','1500'],['verify-rounds','2 轮','2'],['direct-files','2 文件','2'],['review-rounds','2 轮','2'],['lock-wait','3m','180'],['delegate-parallel','4 路','4']]){
    const button=current(attr);
    check(button.textContent===label && button.getAttribute('data-'+attr)===value && getComputedStyle(button).boxShadow!=='none','默认高亮 '+label);
  }
  for(const [width,height,theme] of [[1440,900,'light'],[1024,768,'dark'],[820,1180,'light'],[390,844,'light'],[360,780,'dark']]){
    yield {width,height};
    await until(()=>innerWidth===width && innerHeight===height,'视口尺寸错误');
    document.documentElement.dataset.theme=theme;
    if(width>640)check(pop.offsetWidth===428,'桌面或平板浮层宽度 '+pop.offsetWidth);
    // 视口切换后等待真实滑块模块完成 ResizeObserver 重定位，避免把上一视口的胶囊尺寸误判为按钮溢出。
    await until(()=>[...pop.querySelectorAll('.mode-timeout-group')].every(group=>{
      const active=group.querySelector('[aria-pressed="true"]'),pill=group.querySelector('.mc-pill-slider');if(!active||!pill)return false;
      const hostRect=group.getBoundingClientRect(),activeRect=active.getBoundingClientRect(),matrix=new DOMMatrixReadOnly(getComputedStyle(pill).transform);
      return Math.abs(matrix.m41-(activeRect.left-hostRect.left+group.scrollLeft))<=1
        &&Math.abs(matrix.m42-(activeRect.top-hostRect.top+group.scrollTop))<=1
        &&Math.abs(parseFloat(pill.style.width)-activeRect.width)<=1
        &&Math.abs(parseFloat(pill.style.height)-activeRect.height)<=1;
    }),'视口切换后滑块未重定位');
    checkRuntimeLayout();
    if(width<=640){
      const ecoBox=one(pop,'.mode-eco-box');if(!ecoBox.open)one(ecoBox,'summary').click();
      for(const inp of ecoBox.querySelectorAll('input')){
        check(parseFloat(getComputedStyle(inp).fontSize)>=16,'移动端输入框字号小于 16px');
      }
      if(ecoBox.open)one(ecoBox,'summary').click();
    }
    for(const [attr,key,value] of [
      ['step-timeout','subagent_step_timeout',120],['step-timeout','subagent_step_timeout',180],
      ['timeout','default_subagent_timeout',600],['timeout','default_subagent_timeout',900],
      ['verify-rounds','subagent_verify_rounds',0],['verify-rounds','subagent_verify_rounds',2],
      ['direct-files','delegate_direct_max_files',3],['direct-files','delegate_direct_max_files',2],
      ['lock-wait',waitKey,60],['lock-wait',waitKey,300],['lock-wait',waitKey,180],
      ['delegate-parallel',parallelKey,1],['delegate-parallel',parallelKey,2],['delegate-parallel',parallelKey,4],
      ['delegate-parallel',parallelKey,6],['delegate-parallel',parallelKey,8]
    ]){
      const button=one(pop,`[data-${attr}="${value}"]`);
      button.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
      const rect=button.getBoundingClientRect(),x=rect.left+rect.width/2,y=rect.top+rect.height/2;
      check(document.elementFromPoint(x,y)===button,'按钮中心被遮挡 '+button.textContent);
      const count=prefs.length,scroll=pop.scrollTop;
      let trusted=false;
      button.addEventListener('click',event=>{trusted=event.isTrusted;},{once:true});
      yield {x,y};
      await until(()=>prefs.length>count,'实点未提交 '+attr);
      check(trusted && prefs.length===count+1 && prefs[count][key]===value,'实点或偏好载荷错误 '+attr);
      if(attr==='delegate-parallel'){
        check(state.uiPrefs[parallelKey]===value,'并行拆分持久化状态错误 '+value);
        // 并行拆分不再向后端发送数字单账号并发上限，并顺带清理旧值。
        check(prefs[count].subagent_account_max_concurrency===null,'并行拆分应清理单账号并发旧值');
        check(!String($('modeChipBtn').title||'').includes('单号并发'),'模式摘要不应再出现单号并发');
      }
      check(current(attr)===document.activeElement && current(attr).getAttribute('data-'+attr)===String(value),'选中状态或焦点丢失 '+attr);
      if(attr==='delegate-parallel')await checkParallelSlider(value);
      check(pop.scrollTop===scroll,`点击后浮层滚位跳动 ${attr} ${viewport||''} pop=${scroll}->${pop.scrollTop} body=${pop.querySelector('.model-mode-body')?.scrollTop}`);
      checkRuntimeLayout();
    }
  }
  const npu=one(pop,'[data-subagent-account="acct_1"]');
  check(npu.textContent.includes('NPU365')&&!npu.textContent.includes('custom_fb4a4a20'),'NPU365 显示裸 ID');
  check(!pop.querySelector('[data-harness="pi"]'),'未登录引擎默认应折叠');
  check(!pop.querySelector('[data-harness^="custom_"]'),'出现独立渠道标签');
  check(one(pop,'footer').textContent.includes('未登录'),'隐藏文案未统计未登录引擎');
  noSpill('默认');
  npu.click();
  // 锁号后按钮排保持外露，直接校验锁定态高亮。
  await until(()=>prefs.at(-1).subagent_account_locks?.codex==='acct_1','账号偏好未持久化');
  await until(()=>pop.querySelector('[data-subagent-account="acct_1"][aria-pressed="true"]'),'NPU365 账号未切换');
  check(one(pop,'.mode-models').textContent.includes('deepseek-v4.1-flash'),'NPU365 模型列表未展示');
  check(state.engineAccounts.codex.active==='default','子代理切换影响了主账号');
  check(prefs.at(-1).default_subagent_account==='acct_1','锁定账号未同步默认子代理账号');
  check(prefs.at(-1).subagent_models.codex.account==='acct_1','每引擎账号偏好缺失');
  noSpill('切换后');
  one(pop,'[data-all]').click();
  await until(()=>pop.querySelectorAll('[data-harness]').length===10,'临时展开未显示全部 CLI');
  check([...pop.querySelectorAll('[data-harness]')].every(el=>el.getClientRects().length>0),'临时展开后仍有子代理不可见');
  check(!pop.querySelector('[data-harness^="custom_"]'),'临时展开出现独立渠道标签');
  noSpill('临时展开');
  $('modeChipBtn').click();

  // 验证子代理卡片精确区分单步超时、无输出卡死、整单上限超时与验收未通过标签。
  for(const [errText,expectedLabel] of [
    ['子任务单步执行超时（工具「pytest -q」连续 180 秒无进展）','失败 · 单步超时'],
    ['子任务连续无输出超时（判定卡死）（连续 180 秒无输出）','失败 · 无输出卡死'],
    ['子任务整单耗时达到上限（已达 900 秒上限）','失败 · 整单上限超时'],
    ['验收未通过（已达子代理侧自动验收整改上限（2 轮））：pytest 失败','失败 · 验收未通过']
  ]){
    check(runStatus('error',{status:'error',error_text:errText})===expectedLabel,'失败分类标签错误 '+errText);
  }
  const message={id:1,role:'assistant',engine:'codex',status:'done',content:'完成',thinking:'逐项核查',subagent_runs:[run]};
  state.messages=[message];state.uiPrefs.thinking_display='expanded';const chat=$('chatStream');chat.innerHTML=renderCard(message,0);
  const card=one(chat,'.subagent-card'),tags=[...card.querySelectorAll('.run-tag')].map(el=>el.textContent);
  check(tags.includes('第 2 轮')&&tags.includes('只读审查'),'主对话卡片标签');card.click();
  const pane=$('subagentPane');await until(()=>!pane.hidden&&pane.querySelector('.subagent-file-card'),'未打开文件详情');
  const meta=Object.fromEntries([...pane.querySelectorAll('dt')].map(dt=>[dt.textContent,dt.nextElementSibling.textContent]));
  check(meta['轮次']?.includes('2/3')&&meta['路由策略']===run.routing_reason&&meta['允许路径']==='src/','抽屉元数据');
  check(one(pane,'.subagent-guard-alert').textContent.includes('越界'),'缺越界告警');
  const file=name=>one(pane,`details[data-run-section="fc_${name}"]`);
  for(const name of [changed,outside]){
    const el=file(name);check(!el.open,'文件未折叠');one(el,'summary').click();check(el.open,'文件未展开');
  }
  check(one(file(outside),'summary').textContent.includes('越界'),'越界文件标记');
  const think=()=>one(pane,'details[data-run-section="think"]');one(think(),'summary').click();
  const counts=one(file(changed),'.subagent-line-count').textContent;check(counts.includes('+1')&&counts.includes('-1'),'净行数');
  for(const [sel,text,channel] of [['.diff-add','+新值',1],['.diff-del','-旧值',0]]){
    const line=one(file(changed),sel),rgb=getComputedStyle(line).backgroundColor.match(/[\d.]+/g).map(Number);
    check(line.textContent===text&&rgb[channel]>rgb[1-channel]&&rgb[3]!==0,'净差异内容与着色 '+text);
  }
  const action=key=>one(file(changed),`[data-${key}]`);
  action('load-full-diff').click();await until(()=>file(changed).textContent.includes('+完整差异末行'),'完整差异未更新');
  check(diffs.length===1,'完整差异请求次数');
  const visible=el=>el.getClientRects().length>0;
  function ask(){
    check(visible(action('revert-ask'))&&!visible(action('revert-confirm')),'确认前按钮状态');
    action('revert-ask').click();check(visible(action('revert-confirm'))&&visible(action('revert-cancel')),'内联确认不可见');
  }
  ask();action('revert-cancel').click();check(writes.length===0,'取消不应发送 POST');
  ask();action('revert-confirm').click();await until(()=>one(file(changed),'summary').textContent.includes('已回滚'),'回滚标签未更新');
  check(writes.length===1&&writes[0].input===url+'/revert-file'&&JSON.stringify(writes[0].body)===JSON.stringify({path:changed}),'回滚请求次数、端点或载荷错误');
  check(!file(changed).querySelector('[data-revert-ask],[data-revert-confirm],[data-revert-cancel]'),'回滚按钮残留');
  check(file(outside).open&&think().open,'回滚后丢失其他展开状态');check(!unexpected.length,'意外请求 '+unexpected.join(', '));
}
const script=frontendSource.replace('  init();',()=>`window.deckScenario=(${scenario.toString()})();`);
const page=fs.readFileSync(path.join(root,'index.html'),'utf8').replace('<head>','<head><script>window.onerror=message=>{window.deckError=String(message);};</script>');
const server=http.createServer((req,res)=>{
  const url=req.url.split('?')[0];
  if(url==='/')res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(page);
  else if(url==='/api/auth/status')res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({unlocked:true,authenticated:true,auth_enabled:false}));
  else if(url==='/api/bootstrap')res.writeHead(200,{'content-type':'application/json'}).end('{}');
  else if(url==='/static/app.js')res.writeHead(200,{'content-type':'application/javascript'}).end(script);
  else if(url==='/static/app.css')res.writeHead(200,{'content-type':'text/css'}).end(fs.readFileSync(path.join(root,'app.css')));
  else res.writeHead(404).end();
});
// 在独立浏览器里通过调试管道输入鼠标或触屏事件，页面内的断言沿用真实前端状态。
async function runBrowser(origin){
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'delegate-deck-'));
  const bin=process.env.CHROMIUM_BIN||['/usr/bin/chromium','/usr/bin/chromium-browser','/tmp/chromium'].find(fs.existsSync)||'chromium';
  const browser=spawn(bin,['--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking',
    '--remote-debugging-pipe','--window-size=390,844','--user-data-dir='+profile,'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
  const closed=new Promise(resolve=>browser.once('close',resolve));
  const timer=setTimeout(()=>browser.kill('SIGKILL'),45000);
  try{
    await require('node:events').once(browser,'spawn');
    async function* replies(){
      let partial='';
      for await(const chunk of browser.stdio[4].setEncoding('utf8')){
        const messages=(partial+chunk).split('\0');
        partial=messages.pop();
        for(const message of messages)yield JSON.parse(message);
      }
    }
    const messages=replies();let id=0;
    async function call(method,params={},sessionId){
      browser.stdio[3].write(JSON.stringify({id:++id,method,params,sessionId})+'\0');
      while(true){
        const {value,done}=await messages.next();
        if(done)throw Error('浏览器管道关闭或超时 '+method);
        if(value.id!==id)continue;
        if(value.error)throw Error(method+' '+value.error.message);
        return value.result;
      }
    }
    const {targetId}=await call('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await call('Target.attachToTarget',{targetId,flatten:true});
    const dev=(method,params)=>call(method,params,sessionId);
    async function evaluate(expression){
      const result=await dev('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
      if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);
      return result.result.value;
    }
    await dev('Page.navigate',{url:origin});
    while(!await evaluate('if(window.deckError)throw Error(window.deckError); Boolean(window.deckScenario)'))await new Promise(resolve=>setTimeout(resolve,40));
    let touch=false,viewport='';
    while(true){
      const {value,done}=await evaluate('window.deckScenario.next()').catch(error=>{throw Error(viewport+' '+error.message);});
      if(done){
        const pageError=await evaluate('window.deckError');
        if(pageError)throw Error(pageError);
        break;
      }
      if(value.width){
        const {width,height}=value;
        viewport=width+'×'+height;touch=width<=1024;
        await dev('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:touch});
        await dev('Emulation.setTouchEmulationEnabled',{enabled:touch});
      }else if(touch){
        await dev('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[value]});
        await dev('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      }else{
        for(const type of ['mousePressed','mouseReleased'])await dev('Input.dispatchMouseEvent',{type,...value,button:'left',clickCount:1});
      }
    }
    console.log('Chromium 5/5 视口通过（1440×900、1024×768、820×1180、390×844、360×780） · 7 行默认高亮、80 次实点载荷、并行 1/2/4/6/8 档滑块对齐与持久化、单行无溢出、数值输入与恢复默认、焦点、滚位和布局通过');
  }finally{
    browser.kill();browser.stdio[3].destroy();browser.stdio[4].destroy();
    await closed;clearTimeout(timer);
    fs.rmSync(profile,{recursive:true,force:true,maxRetries:3});
  }
}
server.listen(0,'127.0.0.1',async()=>{
  try{await runBrowser(`http://127.0.0.1:${server.address().port}/`);}
  catch(error){console.error(error);process.exitCode=1;}
  finally{server.close();server.closeAllConnections();}
});
