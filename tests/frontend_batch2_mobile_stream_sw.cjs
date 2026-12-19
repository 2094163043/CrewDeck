'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs'), vm=require('node:vm');
const read=name=>fs.readFileSync(require.resolve('../static/'+name),'utf8');
const app=read('app.js'), launch='/tmp/idle-open-test/launch.cjs';

function streaming(){
  const timers=new Map(), paints=[], scrolls=[];
  const env={navigator:{},window:{},localStorage:{getItem:()=>null},paints,scrolls,
    setTimeout(fn,delay){assert.equal(delay,50);timers.set(fn,fn);return fn;},clearTimeout:key=>timers.delete(key)};
  vm.runInNewContext(app.replace('  init();',`Object.assign(globalThis,{state,scheduleTurn,renderMarkdown,streamParts,trimStreamTail,highlightCache});
    const original=highlightCode;globalThis.calls=0;highlightCode=(...args)=>{calls++;return original(...args)};
    updateCard=m=>paints.push([m.status,m.content]);scrollBottom=()=>scrolls.push(1);commitScrollBottomNow=()=>scrolls.push(1);`),env);
  const msg={id:1,status:'streaming',content:''};env.state.messages=[msg];
  for(const ch of 'abc'){msg.content+=ch;env.scheduleTurn(msg);}
  assert.equal(timers.size,1);assert.equal(paints.length,0);
  const [tick]=timers.keys();timers.delete(tick);tick();assert.equal(paints[0][1],'abc');
  for(const status of ['done','error','interrupted']){
    msg.status='streaming';env.scheduleTurn(msg);msg.status=status;env.scheduleTurn(msg);
    assert.equal(timers.size,0);assert.equal(paints.at(-1)[0],status);
  }
  msg.status='streaming';env.scheduleTurn(msg);env.scheduleTurn(msg,true);assert.equal(timers.size,0);assert.equal(scrolls.length,5);
  const code='```js\nconst x = 2;';assert.doesNotMatch(env.renderMarkdown(code),/tok-kw/);assert.equal(env.calls,0);
  for(let i=0;i<2;i++)assert.match(env.renderMarkdown(code+'\n```'),/tok-kw/);assert.equal(env.calls,1);
  for(let i=0;i<220;i++)env.renderMarkdown('```js\n'+i+'\n```');assert.equal(env.highlightCache.size,200);
  const body=['段落','- 一\n  - 二','> 引用','|表|列|\n|---|---|\n|1|2|','$$a\n\nb$$','\\[c\n\nd\\]',code+'\n\n```','```mermaid\ngraph TD\n```','末段'].join('\n\n');
  let prev;for(let end=1;end<=body.length;end++){
    // 增量渲染须等于整段渲染；流式尾段只额外隐去末尾未写完的标记行与半截链接。
    const text=body.slice(0,end);prev=env.streamParts(text,'test',prev);assert.equal(prev.stable+prev.tail,env.renderMarkdown(env.trimStreamTail(text),'test'));
  }assert.ok(prev.end>body.indexOf('mermaid'));
  assert.equal(env.streamParts('段落\n-','t').tail,env.renderMarkdown('段落\n','t'));
  assert.doesNotMatch(env.streamParts('列表\n1. *','t').tail,/<ul>/);
  const partialLink=env.streamParts('见 [db.py](file:///data/apps/x/db','t').tail;
  assert.match(partialLink,/见 db\.py/);assert.doesNotMatch(partialLink,/\]\(|file:/);
}

async function worker(){
  const origin='https://local.test', handlers={}, buckets=new Map(), network=[];let offline=false;
  const keyOf=req=>typeof req==='string'?new URL(req,origin).href:req.url;
  const caches={async open(key){if(!buckets.has(key))buckets.set(key,new Map());const store=buckets.get(key);return {match:req=>store.get(keyOf(req)),put:(req,res)=>store.set(keyOf(req),res),clear:()=>store.clear()};},keys:()=>[...buckets.keys()],delete:key=>buckets.delete(key)};
  vm.runInNewContext(read('sw.js'),{URL,caches,self:{location:{origin},clients:{claim(){}},skipWaiting(){},addEventListener:(key,fn)=>handlers[key]=fn},fetch:async(req,opt)=>{
    network.push(opt);if(offline)throw Error('离线');return {ok:true,number:network.length,clone(){return this;}};
  }});
  for(const key of ['tailai-shell-11111111','tailai-static-22222222','other'])await caches.open(key);
  // 安装阶段预热当前版本首页外壳，随后激活并清理旧版本缓存（未知第三方缓存保留）。
  let installed;handlers.install({waitUntil:p=>installed=p});await installed;
  const shellKey=[...buckets.keys()].find(key=>key.startsWith('tailai-shell-')&&key!=='tailai-shell-11111111');
  assert.ok(shellKey);assert.equal(network.length,1);assert.equal(network[0].cache,'no-cache');
  const warmed=await(await caches.open(shellKey)).match('/');assert.equal(warmed.number,1);
  let activated;handlers.activate({waitUntil:p=>activated=p});await activated;
  assert.deepEqual(caches.keys().sort(),['other',shellKey].sort());
  function request(path,method='GET',accept='',mode='cors'){let reply;handlers.fetch({request:{url:new URL(path,origin).href,method,mode,headers:{get:()=>accept}},respondWith:value=>reply=value});return reply;}
  for(const path of ['/api/me','/ws/chat','https://other.test/static/x?v=1','/static/unknown'])assert.equal(request(path),undefined);
  assert.equal(request('/','POST'),undefined);assert.equal(network.length,1);
  // 首次深链离线访问回退到安装阶段预热的首页外壳。
  offline=true;assert.equal((await request('/deep-thread','GET','','navigate')).number,warmed.number);offline=false;
  // 外壳缓存为空时，离线导航仍应保留原始网络异常。
  await(await caches.open(shellKey)).clear();offline=true;
  await assert.rejects(request('/deep-thread','GET','','navigate'),/离线/);offline=false;
  for(const path of ['/static/fonts/font.ttf','/f.woff','/f.woff2','/static/icon.svg?v=a','/static/apple-touch-icon.png','/manifest.webmanifest','/static/app.js?v=1','/static/app.css?v=2','/static/vendor/v.js?v=3']){
    const before=network.length;assert.equal((await request(path)).number,(await request(path)).number);assert.equal(network.length,before+1);
  }
  for(const [path,accept,mode] of [['/'],['/index.html'],['/page','text/html'],['/nav','','navigate']]){
    const get=()=>request(path,'GET',accept,mode);const first=await get(),next=await get();assert.notEqual(first.number,next.number);assert.equal(network.at(-1).cache,'no-cache');offline=true;assert.equal((await get()).number,next.number);offline=false;
  }
}

async function mobile(){
  assert.match(read('index.html'),/id="composerMoreBtn"[^>]*>[^<]*<span class="chevron" data-ic="chevronDown"/);
  assert.match(read('app.css'),/\[data-ic\] > svg\s*\{[^}]*width:100%/);
  if(!fs.existsSync(launch)){console.log('未安装真浏览器启动器，跳过几何实测');return;}
  const browser=await require(launch)();try{
    for(const width of [375,390,430,820,1440]){
      const page=await browser.newPage();page.setDefaultTimeout(5000);
      await page.setViewport({width,height:832,isMobile:width<=820,hasTouch:width<=820,deviceScaleFactor:1});
      await page.goto('http://127.0.0.1:18880/',{waitUntil:'networkidle2',timeout:15000});
      await page.waitForSelector('#mainStage.is-empty');
      if(width>=820){
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
        if(width===820)await page.tap('#modelChipBtn');else await page.click('#modelChipBtn');
        await page.waitForSelector('#modelPopover',{visible:true});
        await page.close();console.log(width+'px 布局与选模验证通过');continue;
      }
      async function check(expanded){
        const points=await page.evaluate(expanded=>{
          const bar=document.querySelector('.composer-bar'),tools=document.querySelector('#composerMoreTools');
          if(!!tools.getClientRects().length!==expanded || document.documentElement.scrollWidth>innerWidth || bar.scrollWidth>bar.clientWidth)throw Error('工具状态或横向溢出');
          const boxes=[...bar.querySelectorAll('button')].filter(b=>b.getClientRects().length).map(b=>[b,b.getBoundingClientRect()]);
          const points={};for(const [i,[b,r]] of boxes.entries()){
            if(r.height<38 || r.left<0 || r.right>innerWidth)throw Error('触控区域 '+b.id);
            for(const [other,s] of boxes.slice(i+1))if(Math.min(r.right,s.right)>Math.max(r.left,s.left)&&Math.min(r.bottom,s.bottom)>Math.max(r.top,s.top))throw Error(b.id+' 重叠 '+other.id);
            const x=r.left+r.width/2,y=r.top+r.height/2;if(['modelChipBtn','composerMoreBtn'].includes(b.id)&&!b.contains(document.elementFromPoint(x,y)))throw Error('命中失败 '+b.id);points[b.id]=[x,y];
          }return points;
        },expanded);
        await page.touchscreen.tap(...points.modelChipBtn);await page.waitForSelector('#modelPopover',{visible:true});
        await page.keyboard.press('Escape');await page.waitForSelector('#modelPopover',{hidden:true});
        await page.touchscreen.tap(...points.composerMoreBtn);await page.waitForFunction(exp=>document.querySelector('#composerMoreBtn').getAttribute('aria-expanded')===String(exp),{},!expanded);
      }
      for(const long of [false,true]){if(long)await page.evaluate(()=>{modelChipLabel.textContent='gpt-6.2-astra';modelChipDepth.hidden=false;modelChipDepth.textContent='XHigh';});await check(false);await check(true);}
      if(width===375){
        const result=await page.evaluate(source=>{
          const hooks=eval(source.replace('  init();',`return {state,updateCard,renderMarkdown,observe(fn){const original=renderCard;renderCard=(...args)=>{fn();return original(...args);};}};`));
          const msg={id:'batch2',role:'assistant',engine:'codex',status:'streaming',content:'稳定段\n\n$$x$$\n\n\u0060\u0060\u0060mermaid\ngraph TD\nA-->B\n\u0060\u0060\u0060\n\n尾'};
          hooks.state.messages=[msg];let full=0;hooks.observe(()=>full++);hooks.updateCard(msg,0);
          const prose=document.querySelector('[data-msg-id="batch2"] [data-prose-idx]'),first=prose.firstChild;
          msg.content+='部\n\n新段';hooks.updateCard(msg,0);
          const expected=prose.cloneNode(false);expected.innerHTML=hooks.renderMarkdown(msg.content,msg.id);
          const facts=[full,prose.firstChild===first,prose.isEqualNode(expected),!!prose.querySelector('.katex,.mermaid-stage svg')];
          msg.status='done';hooks.updateCard(msg,0);return [...facts,full];
        },app);
        assert.deepEqual(result,[1,true,true,false,2]);await page.waitForSelector('[data-msg-id="batch2"] .math-tex .katex');await page.waitForSelector('[data-msg-id="batch2"] .mermaid-stage svg');
      }
      await page.close();console.log(width+'px 触控验证通过');
    }
  }finally{await browser.close();}
}
(async()=>{streaming();await worker();await mobile();console.log('移动布局、流式渲染、静态缓存专项通过');})().catch(err=>{console.error(err);process.exitCode=1;});
