'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const read=file=>fs.readFileSync(require.resolve('../static/'+file),'utf8');
const buildSrc=fs.readFileSync(require.resolve('../scripts/build_app_js.mjs'),'utf8');
const FRONTEND_MODULES=[...buildSrc.match(/const modules = \[([\s\S]*?)\]\.map/)[1].matchAll(/'([^']+)'/g)].map(m=>m[1]+'.js');
const appSource=()=>FRONTEND_MODULES.map(f=>read('src/'+f)).join('\n');
assert.match(read('index.html'),/<nav id="msgNav"[^>]* hidden>/);
for(const id of ['backBottom','questionQuickBackdrop','questionQuickSheet','questionQuickCount','questionQuickList','questionQuickClose'])assert.ok(read('index.html').includes(`id="${id}"`),id);
for(const stale of ['chatJumpBar','jumpQuestionGroup','jumpQuestionBtn','jumpQuestionListBtn'])assert.ok(!read('index.html').includes(stale),stale);
const nodes=new Map(),queue=[];
function node(id){
  if(!nodes.has(id))nodes.set(id,{id,hidden:false,classList:new Set(),dataset:{},value:'',children:[],style:{setProperty(){}},contains(){return false;},
    appendChild(child){child.parent=this;this.children.push(child);},get lastElementChild(){return this.children.at(-1);},remove(){this.parent.children.pop();},
    set innerHTML(html){this.children=['small','span','time'].map(tag=>node(id+tag));},addEventListener(event,fn){this[event]=fn;},
    setAttribute(key,value){this[key]=value;},removeAttribute(key){delete this[key];},querySelector(key){return node(id+key);},
    focus(){},getBoundingClientRect:()=>({top:0,bottom:0}),scrollTo(options){this.scrollTop=options.top;this.behavior=options.behavior;}});
  return nodes.get(id);
}
const document=Object.assign(node('document'),{getElementById:node,createElement:()=>node('el'+nodes.size),querySelectorAll:()=>[]});
let clock=0,timer=0;const timers=new Map();
function advance(ms){const end=clock+ms;while(true){const next=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];if(!next||next[1].at>end)break;timers.delete(next[0]);clock=next[1].at;next[1].fn();}clock=end;}
const ctx={document,navigator:{},localStorage:{getItem:()=>null},window:node('window'),requestAnimationFrame:fn=>queue.push(fn),cancelAnimationFrame(){},setTimeout(fn,ms){timers.set(++timer,{fn,at:clock+ms});return timer;},clearTimeout(id){timers.delete(id);}};
vm.runInNewContext(appSource().replace('  init();','Object.assign(globalThis,{state,cards,bindMsgNav,scheduleMsgNav,syncHeaderQuestionTrigger,rowSub,renderCard,messageDoneAt,fmtFullTime});'),ctx);
const flush=()=>{while(queue.length)queue.shift()();},sc=node('chatScroll'),root=node('msgNav'),count=node('msgNavCount');
const click=(nav,index)=>{root.click({target:{closest:()=>({dataset:index==null?{nav}:{navIndex:String(index)}})}});flush();};
const key=(key,editing=false)=>{let used=false;document.keydown({key,altKey:true,target:{closest:()=>editing},preventDefault(){used=true;}});return used;};
const now=Math.floor(Date.now()/1000),reply={id:2,engine:'codex',role:'assistant',status:'done',content:'**结果**',created_at:now-9,duration_ms:2250,done_at:now};
assert.equal(ctx.messageDoneAt(reply),now);assert.equal(ctx.messageDoneAt({...reply,done_at:0}),now-6.75);assert.equal(ctx.messageDoneAt({...reply,done_at:0,duration_ms:0}),now-9);
const card=ctx.renderCard(reply,1);assert.ok(card.includes(`title="完成于 ${ctx.fmtFullTime(now)}"`));assert.match(card,/总耗时 2\.3 秒/);assert.match(ctx.rowSub({id:'t',last_status:'done',last_done_at:now}),/row-finished[^>]*>完成 \d\d:\d\d/);
assert.match(ctx.renderCard({...reply,done_at:now-172800},1),/>完成于 \d\d-\d\d \d\d:\d\d:\d\d</);
ctx.bindMsgNav();flush();assert.ok(root.hidden);
// 短对话阈值：< 6 条消息（2 条、5 条）时右侧轮次导航条完全隐藏
const cardOf=(msg,index)=>{const el=node('card'+index);el.classList.remove=el.classList.delete;el.getBoundingClientRect=()=>({top:10+index*220-sc.scrollTop});ctx.cards.set(msg.id,{node:el});};
sc.scrollTop=0;sc.clientHeight=500;sc.scrollHeight=1200;
ctx.state.messages=[{id:1,role:'user',content:'# 甲'},reply];
ctx.state.messages.forEach(cardOf);ctx.scheduleMsgNav(true);flush();assert.ok(root.hidden);
ctx.state.messages=[{id:1,role:'user',content:'# 甲'},reply,{id:3,role:'user',content:'**乙**'},reply,{id:5,role:'user',content:'丙'}];
ctx.state.messages.forEach(cardOf);ctx.scheduleMsgNav(true);flush();assert.ok(root.hidden);
for(const pc of [false,true]){
  ctx.state.activeThreadId=pc?null:'t';ctx.state.activePcSessionId=pc?'pc':null;sc.scrollTop=0;sc.clientHeight=200;sc.scrollHeight=800;
  ctx.state.messages=[{id:1,role:'user',content:'# 甲'},reply,{id:3,role:'user',content:'**乙**'},{...reply,id:4},{id:5,role:'user',content:'丙'},{...reply,id:6}];
  ctx.state.messages.forEach(cardOf);
  ctx.scheduleMsgNav(true);flush();assert.ok(!root.hidden);assert.equal(count.textContent,'1 / 6');
  const track=node('msgNavTrack'),tick=track.children[1],preview=node('msgNavPreview'),target={closest:()=>tick};assert.deepEqual(track.children.map(b=>b.dataset.role),['user','assistant','user','assistant','user','assistant']);
  for(const event of ['pointerover','focusin']){track[event]({target});assert.equal(preview.hidden,false);assert.equal(preview.querySelector('b').textContent,'Codex');assert.match(preview.querySelector('small').textContent,/#2 ·/);assert.equal(preview.querySelector('span').textContent,'结果');track.pointerleave();assert.ok(preview.hidden);}
  root.click({target});assert.equal(sc.scrollTop,220);assert.ok(node('card1').classList.has('is-nav-target'));sc.wheel();sc.scrollTop=0;sc.scroll();flush();
  click('toggle');const list=node('msgNavList'),labels=()=>list.children.flatMap(b=>b.children.map(c=>c.textContent)).join(' ');assert.match(labels(),/#2 Codex/);
  click('user');assert.equal(count.textContent,'1 / 3');assert.doesNotMatch(labels(),/Codex|\*\*乙/);click('next');assert.equal(sc.scrollTop,440);click('prev');assert.equal(sc.scrollTop,0);
  assert.ok(key('ArrowDown'));assert.equal(count.textContent,'2 / 3');assert.ok(key('ArrowUp'));assert.equal(count.textContent,'1 / 3');assert.ok(!key('ArrowDown',true));
  node('msgNavSearch').input({target:{value:'乙'}});flush();assert.equal(count.textContent,'1 / 1');click(null,2);assert.equal(sc.behavior,'smooth');assert.ok(node('card2').classList.has('is-nav-target'));
  node('msgNavSearch').input({target:{value:''}});flush();click('all');sc.wheel();sc.scrollTop=220;sc.scroll();sc.scroll();assert.equal(queue.length,1);flush();assert.equal(count.textContent,'2 / 6');assert.equal(track.children[1]['aria-current'],'true');
  document.pointerdown({target:{}});flush();assert.ok(node('msgNavPanel').hidden);click('toggle');key('Escape');flush();assert.ok(node('msgNavPanel').hidden);
  ctx.state.messages[2].status='interrupted';ctx.scheduleMsgNav(true);flush();assert.equal(track.children[2].dataset.state,'warn');
  root.classList.remove=root.classList.delete;track.children[0].getBoundingClientRect=()=>({top:0,height:16});
  const pointer={pointerId:4,button:0,clientY:1,target:track.children[0]};advance(1400);
  track.pointerdown(pointer);track.pointermove({...pointer,clientY:38});assert.ok(root.classList.has('is-scrubbing'));assert.equal(sc.behavior,'auto');assert.equal(sc.scrollTop,440);assert.match(preview.querySelector('small').textContent,/#3 ·/);assert.equal(preview.querySelector('span').textContent,'乙');assert.ok(!node('card2').classList.has('is-nav-target'));
  track.pointerup({...pointer,type:'pointerup'});flush();assert.ok(!root.classList.has('is-scrubbing')&&preview.hidden&&node('card2').classList.has('is-nav-target'));assert.deepEqual(track.children.map(el=>el.dataset.near),['2','1',undefined,'1','2',undefined]);
  for(const [action,start,middle,end] of [['prev',3,2,1],['next',1,2,3]]){const button=root.querySelector(`[data-nav="${action}"]`);button.pointerdown(pointer);advance(319);assert.equal(count.textContent,`${start} / 6`);advance(1);assert.equal(count.textContent,`${middle} / 6`);advance(95);assert.equal(count.textContent,`${end} / 6`);button.pointerup();}
  const wheel=(time,shift=false)=>{let used=false;root.wheel({timeStamp:clock+time,target:track.children[1],deltaY:-10,shiftKey:shift,preventDefault(){used=true;},stopPropagation(){}});return used;};
  track.contains=el=>track.children.includes(el);track.clientHeight=track.scrollHeight=50;assert.ok(wheel(1));assert.equal(count.textContent,'2 / 6');wheel(15);assert.equal(count.textContent,'2 / 6');track.scrollHeight=250;assert.ok(!wheel(200));assert.ok(wheel(210,true));assert.equal(count.textContent,'1 / 6');
}
// 2 条消息超长对话：导航条仍隐藏；顶栏会话标题升级为「本对话提问」触发入口
ctx.state.activeThreadId='t';ctx.state.activePcSessionId=null;
sc.clientHeight=500;sc.scrollHeight=1200;sc.scrollTop=0;
const tallUser={id:201,role:'user',content:'一个对话太长了，我想滑上去看问题都很麻烦'},tallReply={...reply,id:202,content:'很长的回复'};
ctx.state.messages=[tallUser,tallReply];
ctx.state.messages.forEach((m,i)=>{const el=node('tallcard'+i);el.classList.remove=el.classList.delete;el.getBoundingClientRect=()=>({top:10+i*220-sc.scrollTop});ctx.cards.set(m.id,{node:el});});
root.hidden=true;ctx.scheduleMsgNav(true);flush();assert.ok(root.hidden);
const title=node('activeThreadTitle'),sheet=node('questionQuickSheet'),backdrop=node('questionQuickBackdrop'),quickList=node('questionQuickList'),quickCount=node('questionQuickCount');
sheet.hidden=true;backdrop.hidden=true;
assert.equal(title.dataset.hasQuestions,'true');assert.equal(title.role,'button');assert.equal(title['aria-haspopup'],'dialog');assert.equal(title['aria-controls'],'questionQuickSheet');
// 4 条消息（2 轮提问）：点击顶栏标题展开目录、渲染 2 条提问、点击第 1 条平滑跳回顶部并收起
sc.clientHeight=500;sc.scrollHeight=1200;sc.scrollTop=0;
const u1={id:401,role:'user',content:'第一个问题'},a1={...reply,id:402,content:'答一'},u2={id:403,role:'user',content:'第二个问题'},a2={...reply,id:404,content:'答二'};
ctx.state.messages=[u1,a1,u2,a2];
ctx.state.messages.forEach((m,i)=>{const el=node('qcard'+i);el.classList.remove=el.classList.delete;el.getBoundingClientRect=()=>({top:10+i*220-sc.scrollTop});ctx.cards.set(m.id,{node:el});});
ctx.scheduleMsgNav(true);flush();assert.ok(root.hidden);assert.equal(title.dataset.hasQuestions,'true');assert.equal(title['aria-expanded'],'false');
sc.scrollTop=600;sc.scroll();flush();
document.click({target:{closest:sel=>sel==='#activeThreadTitle'?title:null}});flush();
assert.ok(!sheet.hidden);assert.equal(title['aria-expanded'],'true');assert.ok(backdrop.hidden);assert.equal(quickCount.textContent,'2 条');assert.equal(quickList.children.length,2);
assert.match(quickList.children[0].children[1].textContent,/第一个问题/);assert.match(quickList.children[1].children[1].textContent,/第二个问题/);
assert.equal(quickList.children[0]['aria-current'],undefined);assert.equal(quickList.children[1]['aria-current'],'true');
quickList.click({target:{closest:()=>quickList.children[0]}});flush();
assert.equal(sc.scrollTop,0);assert.equal(sc.behavior,'smooth');assert.ok(node('qcard0').classList.has('is-nav-target'));assert.ok(sheet.hidden);assert.equal(title['aria-expanded'],'false');
// 键盘 Enter 同样可切换目录；无提问时移除触发态
let keyUsed=false;document.keydown({key:'Enter',target:{closest:sel=>sel==='#activeThreadTitle'?title:null},preventDefault(){keyUsed=true;}});flush();
assert.ok(keyUsed);assert.ok(!sheet.hidden);document.keydown({key:'Escape',target:{closest:()=>false},preventDefault(){}});flush();assert.ok(sheet.hidden);
// CSS 双色刻度与零 chatStream ResizeObserver 静态校验
const css=read('app.css'),src=appSource();
assert.match(css,/#msgNavTrack \[data-role="user"\]\[aria-current\]::after[^}]*--nav-user/);
assert.match(css,/#msgNavTrack \[data-role="assistant"\]\[aria-current\]::after[^}]*--nav-reply/);
assert.ok(!/streamObserver|new ResizeObserver[^\n]*chatStream/.test(src));
assert.ok(!css.includes('.chat-jump-bar')&&!css.includes('.jump-q-group'));
assert.ok(css.includes('--nav-user')&&css.includes('--nav-reply')&&css.includes('.q-quick-sheet')&&css.includes('data-has-questions')&&css.includes('#backBottom'));
ctx.state.messages=[];ctx.scheduleMsgNav(true);flush();assert.ok(root.hidden);assert.equal(title.dataset.hasQuestions,undefined);console.log('完成时间及云端、本机导航交互通过');

async function checkBrowser(){
  const browser=await require(process.env.MSGNAV_PUPPETEER).launch({executablePath:process.env.MSGNAV_CHROMIUM,headless:true,args:['--no-sandbox','--disable-gpu']});
  try{for(const width of [1440,390])for(const theme of ['light','dark']){
    const page=await browser.newPage();await page.setViewport({width,height:width===390?844:900});
    const errors=[];page.on('pageerror',error=>errors.push(error.message));await page.setRequestInterception(true);
    page.on('request',req=>req.isNavigationRequest()?req.respond({contentType:'text/html; charset=utf-8',body:read('index.html').replace(/<script\b[^>]*>[\s\S]*?<\/script>|<link\b[^>]*>/gi,'')}):req.abort());
    await page.goto('http://msgnav.test/',{timeout:4000});await page.addStyleTag({content:read('app.css')});
    await page.evaluate(theme=>document.documentElement.setAttribute('data-theme',theme),theme);
    await page.addScriptTag({content:appSource().replace('  init();',`$('mainStage').classList.remove('is-empty');$('backBottom').hidden=false;
      state.messages=Array.from({length:100},(_,id)=>{const node=document.createElement('article');node.style.height='120px';$('chatStream').appendChild(node);cards.set(id,{node});return {id,role:id%2?'assistant':'user',content:'测试消息'+id};});bindMsgNav();`)});
    await page.waitForSelector('#msgNavTrack button',{visible:true,timeout:3000});
    const bounds=await page.evaluate(()=>{
      const rect=s=>document.querySelector(s).getBoundingClientRect(),rail=rect('#msgNav'),overlaps=r=>r.left<rail.right&&r.right>rail.left&&r.top<rail.bottom&&r.bottom>rail.top;
      return {width:rail.width,top:rail.top,bottom:rail.bottom,clear:['.floating-header','.composer-stage','#backBottom'].every(s=>!overlaps(rect(s))),scrollable:msgNavTrack.scrollHeight>msgNavTrack.clientHeight};
    });assert.ok(bounds.clear&&bounds.scrollable);if(width===390)assert.ok(bounds.width<=28);
    const trackBox=await (await page.$('#msgNavTrack')).boundingBox(),x=trackBox.x+trackBox.width/2;
    await page.mouse.move(x,trackBox.y+6);await page.mouse.down();await page.mouse.move(x,trackBox.y+trackBox.height-1,{steps:10});
    await page.waitForFunction(()=>msgNav.classList.contains('is-scrubbing')&&msgNavPreview.getClientRects().length&&msgNavPreview.querySelector('span').textContent==='测试消息99'&&chatScroll.scrollTop>0,{timeout:6000});await page.mouse.up();
    assert.ok(await page.evaluate(()=>!msgNav.classList.contains('is-scrubbing')&&msgNavPreview.hidden&&chatStream.lastElementChild.matches('.is-nav-target')));
    await page.evaluate(()=>{chatScroll.scrollTop=chatScroll.scrollHeight;});await page.waitForFunction(()=>msgNavTrack.lastElementChild.matches('[aria-current]')&&msgNavTrack.scrollTop>0,{timeout:3000});
    await page.evaluate(()=>msgNavCount.click());await page.waitForFunction(()=>msgNavList.scrollTop>0,{timeout:3000});
    assert.ok(await page.evaluate(()=>{const panel=msgNavPanel.getBoundingClientRect();return panel.left>=0&&panel.right<=msgNav.getBoundingClientRect().left&&panel.top>=document.querySelector('.floating-header').getBoundingClientRect().bottom&&panel.bottom<=document.querySelector('.composer-stage').getBoundingClientRect().top;}));
    await page.evaluate(()=>{overviewDrawer.hidden=false;});assert.equal(await page.$eval('#msgNav',el=>getComputedStyle(el).display),'none');
    // 概览抽屉为纯浮层：主区不被挤压且右侧 58px 空白竖槽被收回
    assert.equal(await page.$eval('.main-stage',el=>getComputedStyle(el).marginRight),'0px');
    assert.ok(await page.$eval('.chat-scroll',el=>parseFloat(getComputedStyle(el).paddingRight))<48,'概览打开后 .chat-scroll 右内边距应小于 48px');
    assert.deepEqual(errors,[]);console.log(width,theme,bounds);await page.close();
  }}finally{await browser.close();}
}
if(process.env.MSGNAV_CHROMIUM)checkBrowser().catch(error=>{console.error(error);process.exitCode=1;});
