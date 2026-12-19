// 子代理面板回归：7 组视口验证倍率去重、思考深度栏位置、搜索过滤与无横向溢出，并跑真实点击交互
const fs=require('node:fs');
const http=require('node:http');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');

// 静态资源目录：优先 static/src，缺失时回退 static
const roots=[path.join(__dirname,'..','static','src'),path.join(__dirname,'..','static')];
const root=roots.find(dir=>fs.existsSync(path.join(dir,'app.js'))&&fs.existsSync(path.join(dir,'index.html')));
if(!root)throw Error('未找到 app.js 与 index.html 所在目录');

// 注意：本函数会被 toString() 注入浏览器执行，内部只能使用 DOM 与浏览器全局
async function* scenario(){
  // ---------- 页面内工具 ----------
  const $=(selector)=>document.querySelector(selector);
  const $$=(selector)=>Array.from(document.querySelectorAll(selector));
  const textOf=(el)=>el.textContent.replace(/\s+/g,' ').trim();
  const isVisible=(el)=>Boolean(el&&el.getClientRects().length&&!el.hidden&&getComputedStyle(el).visibility!=='hidden'&&getComputedStyle(el).display!=='none');
  const raf=()=>new Promise((resolve)=>requestAnimationFrame(()=>resolve()));
  const raf2=async()=>{await raf();await raf();};
  const sleep=(ms)=>new Promise((resolve)=>setTimeout(resolve,ms));
  const until=async(check,label)=>{
    const deadline=performance.now()+4000;
    while(performance.now()<deadline){
      if(await check())return true;
      await sleep(25);
    }
    throw Error('等待超时：'+label);
  };
  const expect=(ok,message)=>{if(!ok)throw Error(message);};

  // ---------- 面板契约数据 ----------
  const harnesses={
    workbuddy:{
      id:'workbuddy',label:'WorkBuddy',
      efforts:['','minimal','low','medium','high','xhigh','max'],
      default_model:'kimi-k3',
      preset_models:[
        {id:'',label:'WorkBuddy 默认模型'},
        {id:'kimi-k3',label:'Kimi-K3',tag:'目录倍率 1.62×'},
        {id:'ref-m',label:'RefModel',tag:'参考倍率 1.5×'},
        {id:'no-rate',label:'NoRate',tag:'倍率未返回'},
        {id:'wb-m5',label:'WB-5',tag:'目录倍率 0.5×'},
        {id:'wb-m6',label:'WB-6',tag:'目录倍率 0.5×'},
        {id:'wb-m7',label:'WB-7',tag:'目录倍率 0.5×'},
        {id:'wb-m8',label:'WB-8',tag:'目录倍率 0.5×'},
        {id:'wb-m9',label:'WB-9',tag:'目录倍率 0.5×'},
        {id:'wb-m10',label:'WB-10',tag:'目录倍率 0.5×'}
      ]
    },
    droid:{
      id:'droid',label:'Droid',
      efforts:['','low','medium','high'],
      default_model:'claude-fable-5',
      preset_models:[
        {id:'claude-fable-5',label:'Fable'},
        {id:'claude-sonnet-5',label:'Sonnet'}
      ]
    },
    agy:{
      id:'agy',label:'AGY',
      efforts:['','low','medium','high'],
      default_model:'gemini-4-neon-low',
      preset_models:[
        {id:'gemini-4-neon-low',label:'Gemini 4 Neon'},
        {id:'gemini-4-neon-high',label:'Gemini 4 Neon'},
        {id:'gemini-4-pro-low',label:'Gemini 4 Pro'},
        {id:'gemini-4-pro-high',label:'Gemini 4 Pro'}
      ]
    },
    codex:{
      id:'codex',label:'Codex',
      efforts:['','low','medium','high'],
      default_model:'gpt-6.2-astra',
      preset_models:[
        {id:'gpt-6.2-astra',label:'GPT-6.2-Astra'},
        {id:'fixed-m',label:'FixedModel',efforts:['']}
      ]
    }
  };

  // ---------- 接管网络：真实页面资源放行，接口返回约定数据 ----------
  const realFetch=window.fetch.bind(window);
  const prefs=[];
  const json=(data)=>new Response(JSON.stringify(data),{status:200,headers:{'content-type':'application/json'}});
  window.fetch=async(input,init={})=>{
    const url=typeof input==='string'?input:String((input&&input.url)||'');
    const method=String((init&&init.method)||(input&&input.method)||'GET').toUpperCase();
    if(!url.includes('/api/'))return realFetch(input,init);
    if(url.includes('/api/subagents/harnesses')&&method==='GET')return json({harnesses:Object.values(harnesses).map((item)=>Object.assign({logged_in:true,installed:true},item))});
    if(url.includes('/api/ui-prefs')&&method==='POST'){
      try{prefs.push(JSON.parse(String((init&&init.body)||'{}')));}
      catch{prefs.push({raw:String((init&&init.body)||'')});}
      return json({});
    }
    return json({});
  };

  // ---------- 运行状态 ----------
  // state.engines 与 replaceEngines 保持同构：数组，每项带 id 与登录/安装标记
  state.engines=Object.values(harnesses).map((item)=>Object.assign({logged_in:true,installed:true},item));
  state.customProviders=[{id:'custom_gw',name:'网关渠道',has_key:true,models:['gw-a','gw-b'],default_model:'gw-a'}];
  state.engineAccounts={codex:{active:'default',items:[{id:'default',name:'默认账号'},{id:'acct_gw',name:'网关渠道'}]}};
  state.gatewayBindings={codex:{acct_gw:{provider_id:'custom_gw'}}};
  state.activeThreadId='thread';
  state.exits=[];
  state.uiPrefs=Object.assign({},state.uiPrefs||{},{drawer_open:false,show_unauth_engines:false});
  state.permissionMode='delegate';
  state.defaultSubagent='workbuddy';

  bindEvents();
  $('#modeChipBtn').click();
  if(window.deckError)throw Error('面板渲染异常：'+window.deckError);
  const pop=$('#modePopover');
  await until(()=>{
    if(window.deckError)throw Error('面板渲染异常：'+window.deckError);
    return isVisible(pop)&&pop.querySelector('.mode-subagents');
  },'模式面板未渲染');
  const subDetails=$('details.mode-subagents');
  // 分组默认收起时先像用户一样点开摘要，再断言其处于展开态
  if(!subDetails.open){
    const summary=subDetails.querySelector('summary');
    if(summary)summary.click();
    await raf2();
  }
  expect(subDetails.open===true,'子代理分组无法展开');

  // 展开所有祖先 details，保证目标元素可点
  const reveal=(el)=>{
    let node=el;
    while(node){
      if(node.tagName==='DETAILS')node.open=true;
      node=node.parentElement;
    }
  };
  // 滚动到视口内后回报中心点，由外层用真实鼠标事件点击
  async function* click(target,label){
    const el=typeof target==='string'?$(target):target;
    if(!el)throw Error('找不到可点击元素：'+(label||target));
    reveal(el);
    el.scrollIntoView({block:'nearest',inline:'nearest'});
    await raf2();
    const rect=el.getBoundingClientRect();
    if(!rect.width||!rect.height)throw Error('元素不可见：'+(label||target));
    yield {x:rect.left+rect.width/2,y:rect.top+rect.height/2};
    await raf2();
  }
  const options=()=>subagentOptions();
  const visibleModels=()=>$$('[data-model]').filter(isVisible);
  const modelBy=(needle)=>visibleModels().find((el)=>textOf(el).includes(needle));
  const openBox=(el)=>{
    if(!el)return;
    if(el.tagName==='DETAILS')el.open=true;
    else{el.hidden=false;el.removeAttribute('hidden');el.classList.remove('is-collapsed','collapsed');}
  };
  const closeBox=(el)=>{
    if(!el)return;
    if(el.tagName==='DETAILS')el.open=false;
    else el.hidden=true;
  };

  // ---------- 7 组视口巡检 ----------
  const viewports=[[1440,900,'light'],[1440,900,'dark'],[1024,768,'light'],[820,1180,'dark'],[390,844,'light'],[360,780,'dark'],[320,640,'light']];
  for(const [width,height,theme] of viewports){
    const label=width+'×'+height+' '+theme;
    try{
      yield {width,height};
      await until(()=>innerWidth===width&&innerHeight===height,'视口未生效 '+label);
      document.documentElement.dataset.theme=theme;
      await raf2();
      // 视口变化若触发面板收起，重新打开后再校验
      if(!isVisible(pop))$('#modeChipBtn').click();
      await until(()=>isVisible(pop),label+' 模式面板未显示');
      // 重绘会替换 innerHTML，必须重新查询 details 再判断展开态
      const currentDetails=$('details.mode-subagents');
      expect(currentDetails&&currentDetails.open===true,label+' 子代理分组未展开');
      yield* click($('[data-harness="workbuddy"]'),label+' WorkBuddy 页签');
      await until(()=>modelBy('Kimi-K3'),label+' WorkBuddy 模型未渲染');

      // 倍率去重：完整倍率只出现一次，原始标签不裸露，title 保留原始说明
      const kimi=modelBy('Kimi-K3');
      const kimiText=textOf(kimi);
      expect((kimiText.match(/1\.62×/g)||[]).length===1,label+' Kimi-K3 倍率应只出现 1 次，实际：'+kimiText);
      expect(!kimiText.includes('目录倍率'),label+' Kimi-K3 不应裸露“目录倍率”：'+kimiText);
      expect(kimi.getAttribute('title')==='目录倍率 1.62×',label+' Kimi-K3 title 应保留完整倍率，实际：'+kimi.getAttribute('title'));

      const ref=modelBy('RefModel');
      const refText=textOf(ref);
      expect((refText.match(/参考 1\.5×/g)||[]).length===1,label+' RefModel 参考倍率应只出现 1 次，实际：'+refText);
      expect(!refText.includes('参考倍率'),label+' RefModel 不应裸露“参考倍率”：'+refText);
      expect(ref.getAttribute('title')==='参考倍率 1.5×',label+' RefModel title 应保留原始倍率，实际：'+ref.getAttribute('title'));
      expect(textOf(modelBy('NoRate')).includes('倍率未返回'),label+' NoRate 应提示倍率未返回');

      // 思考深度栏必须排在搜索框与模型列表上方
      const depth=$('.mode-depth-bar');
      const filter=$('[data-filter]');
      const models=$('.mode-models');
      expect(depth&&filter&&models,label+' 缺少深度栏、搜索框或模型列表');
      const depthRect=depth.getBoundingClientRect();
      expect(depthRect.bottom<=filter.getBoundingClientRect().top+1,label+' 深度栏未位于搜索框上方');
      expect(depthRect.bottom<=models.getBoundingClientRect().top+1,label+' 深度栏未位于模型列表上方');

      // 深度档位按钮：横向不越界、互不重叠、滚动后中心命中自身
      const popRect=pop.getBoundingClientRect();
      const levels=$$('.mode-depth-bar [data-level]');
      expect(levels.length>0,label+' 未渲染思考深度档位');
      const levelRects=levels.map((btn)=>({btn,rect:btn.getBoundingClientRect()}));
      for(const {btn,rect} of levelRects){
        expect(rect.left>=popRect.left-1&&rect.right<=popRect.right+1,label+' 档位“'+textOf(btn)+'”超出面板横向范围');
      }
      for(let i=0;i<levelRects.length;i+=1){
        for(let j=i+1;j<levelRects.length;j+=1){
          const a=levelRects[i].rect,b=levelRects[j].rect;
          const overlap=a.left<b.right-0.5&&b.left<a.right-0.5&&a.top<b.bottom-0.5&&b.top<a.bottom-0.5;
          expect(!overlap,label+' 档位“'+textOf(levelRects[i].btn)+'”与“'+textOf(levelRects[j].btn)+'”矩形重叠');
        }
      }
      for(const {btn} of levelRects){
        btn.scrollIntoView({block:'nearest',inline:'nearest'});
        await raf2();
        const rect=btn.getBoundingClientRect();
        const hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
        expect(hit===btn||btn.contains(hit),label+' 档位“'+textOf(btn)+'”中心不可点击');
      }

      // 搜索：标签匹配、倍率数值匹配、清空恢复
      const type=async(value)=>{
        filter.focus();
        filter.value=value;
        filter.dispatchEvent(new Event('input',{bubbles:true}));
        await raf2();
      };
      await type('参考倍率');
      await until(()=>{
        const list=visibleModels();
        return list.length===1&&textOf(list[0]).includes('RefModel');
      },label+' 搜索“参考倍率”未只留 RefModel');
      await type('1.62');
      await until(()=>visibleModels().some((el)=>textOf(el).includes('Kimi-K3')),label+' 搜索“1.62”未命中 Kimi-K3');
      await type('');
      await until(()=>visibleModels().length===$$('[data-model]').length,label+' 清空搜索后模型未全部恢复');

      // 展开手动与省电区块后逐容器检查横向溢出
      const manual=$('.mode-manual');
      const eco=$('.mode-eco-box');
      openBox(manual);
      openBox(eco);
      await raf2();
      const containers=[['页面',document.documentElement],['面板',pop],['模型页签',$('.model-tabs')],['深度栏',depth],['档位区',$('.mode-efforts')],['模型列表',models]];
      for(const runtime of $$('.mode-runtime'))containers.push(['运行参数',runtime]);
      for(const [name,el] of containers){
        if(!el)continue;
        expect(el.scrollWidth<=el.clientWidth+1,label+' '+name+' 出现横向溢出：'+el.scrollWidth+'>'+el.clientWidth);
      }

      // 窄屏输入框字号不得小于 16px，避免 iOS 聚焦放大
      if(width<=640){
        const fields=[['搜索框',filter],['手动模型输入',manual&&manual.querySelector('input')],['对话输入框',$('#promptInput')]];
        for(const [name,el] of fields){
          expect(el,label+' 缺少'+name);
          const size=parseFloat(getComputedStyle(el).fontSize);
          expect(size>=16,label+' '+name+' 字号 '+size+'px 小于 16px');
        }
      }
      closeBox(manual);
      closeBox(eco);
      await raf2();
    }catch(error){
      throw Error('['+label+'] '+error.message);
    }
  }

  // ---------- 1440×900 真实点击交互 ----------
  yield {width:1440,height:900};
  await until(()=>innerWidth===1440&&innerHeight===900,'交互视口未生效');
  document.documentElement.dataset.theme='light';
  await raf2();
  if(!isVisible(pop))$('#modeChipBtn').click();
  await until(()=>isVisible(pop),'交互阶段面板未打开');
  yield* click($('[data-harness="workbuddy"]'),'WorkBuddy 页签');
  await until(()=>modelBy('Kimi-K3'),'WorkBuddy 模型未就绪');

  // 选中 Max 档位后应持久化到子代理参数
  const maxBtn=$$('.mode-depth-bar [data-level]').find((btn)=>textOf(btn)==='Max');
  expect(maxBtn,'未找到 Max 档位');
  yield* click(maxBtn,'Max 档位');
  // 每次提交后面板都会重绘，断言必须重新查询当前 DOM
  await until(()=>$$('.mode-depth-bar [data-level]').some((btn)=>textOf(btn)==='Max'&&btn.getAttribute('aria-pressed')==='true'),'Max 档位未高亮');
  expect(options().default_subagent_effort==='max','点击 Max 后未写入 default_subagent_effort，实际：'+options().default_subagent_effort);

  // 只换模型不应清空已选深度
  yield* click(modelBy('RefModel'),'RefModel 行');
  await until(()=>options().default_subagent_model==='ref-m','RefModel 未写入');
  expect(options().default_subagent_effort==='max','换模型后深度被重置，实际：'+options().default_subagent_effort);

  // Droid：倍率展示去重
  yield* click($('[data-harness="droid"]'),'Droid 页签');
  await until(()=>modelBy('Fable'),'Droid 模型未就绪');
  const fableText=textOf(modelBy('Fable'));
  expect((fableText.match(/4×/g)||[]).length===1,'Fable 行 4× 应只出现 1 次，实际：'+fableText);

  // AGY：先选 High 再选 Pro，自动落到高档模型且不残留深度
  yield* click($('[data-harness="agy"]'),'AGY 页签');
  await until(()=>modelBy('Gemini 4 Neon'),'AGY 模型未就绪');
  const highBtn=$$('.mode-depth-bar [data-level]').find((btn)=>textOf(btn)==='High');
  expect(highBtn,'AGY 未找到 High 档位');
  yield* click(highBtn,'AGY High 档位');
  const proRow=visibleModels().find((el)=>textOf(el).includes('Gemini 4 Pro'));
  expect(proRow,'AGY 未找到 Gemini 4 Pro 行');
  yield* click(proRow,'Gemini 4 Pro 行');
  await until(()=>options().default_subagent_model==='gemini-4-pro-high','AGY 未落到 gemini-4-pro-high，实际：'+options().default_subagent_model);
  expect(options().default_subagent_effort==='','AGY 选模后深度应清空，实际：'+options().default_subagent_effort);

  // Codex：固定深度模型提示 + 网关账号默认模型
  yield* click($('[data-harness="codex"]'),'Codex 页签');
  await until(()=>modelBy('FixedModel'),'Codex 模型未就绪');
  yield* click(modelBy('FixedModel'),'FixedModel 行');
  await until(()=>{
    const tip=$('.mode-depth-fixed');
    return isVisible(tip)&&textOf(tip).includes('该模型固定深度');
  },'未出现固定深度提示');
  yield* click($('[data-subagent-account="acct_gw"]'),'网关账号');
  await until(()=>{
    const first=$$('.mode-models [data-model]').filter(isVisible)[0];
    return Boolean(first&&textOf(first).includes('默认'));
  },'网关账号首个模型未标记默认');
}

const script=fs.readFileSync(path.join(root,'app.js'),'utf8').replace('  init();',()=>`window.deckScenario=(${scenario.toString()})();`);
const page=fs.readFileSync(path.join(root,'index.html'),'utf8').replace('<head>','<head><script>window.onerror=message=>{window.deckError=String(message);};</script>');
const server=http.createServer((req,res)=>{
  const url=req.url.split('?')[0];
  if(url==='/')res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(page);
  else if(url==='/static/app.js')res.writeHead(200,{'content-type':'application/javascript'}).end(script);
  else if(url==='/static/app.css')res.writeHead(200,{'content-type':'text/css'}).end(fs.readFileSync(path.join(root,'app.css')));
  else res.writeHead(404).end();
});

// 独立 Chromium 里通过调试管道注入真实鼠标或触屏事件，页面内断言沿用真实前端状态
async function runBrowser(origin){
  const profile=fs.mkdtempSync(path.join(os.tmpdir(),'subagent-depth-'));
  const bin=process.env.CHROMIUM_BIN||['/usr/bin/chromium','/usr/bin/chromium-browser','/tmp/chromium'].find(fs.existsSync)||'chromium';
  const browser=spawn(bin,['--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking',
    '--remote-debugging-pipe','--window-size=1440,900','--user-data-dir='+profile,'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
  const closed=new Promise((resolve)=>browser.once('close',resolve));
  const timer=setTimeout(()=>browser.kill('SIGKILL'),90000);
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
    while(!await evaluate('if(window.deckError)throw Error(window.deckError); Boolean(window.deckScenario)'))await new Promise((resolve)=>setTimeout(resolve,40));
    let touch=false,viewport='';
    while(true){
      const {value,done}=await evaluate('window.deckScenario.next()').catch((error)=>{throw Error(viewport+' '+error.message);});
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
    console.log('Chromium 7/7 视口通过（1440×900 明/暗、1024×768、820×1180、390×844、360×780、320×640） · 倍率去重、深度栏位置、模型搜索、无横向溢出与四项真实点击交互均通过');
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
