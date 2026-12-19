'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const read=file=>fs.readFileSync(require.resolve('../static/'+file),'utf8');
const css=read('app.css'),source=read('app.js');
assert.match(css,/@media\(pointer:coarse\)\{body input,[^}]*\.xterm-helper-textarea[^}]*16px!important/);
assert.doesNotMatch(css,/\.pty-actions\s*\{|\.pty-top-left\s*\{[^}]*35%/);
for(const edge of ['left','right','top','bottom'])assert.ok(css.includes('env(safe-area-inset-'+edge));
assert.match(source,/if\(open\)\{toggleMobileSidebar\(false\);if\(side\)closeBranch\(\)/);
assert.match(source,/if\(open\)\{if\(side\)closeBranch\(\);if\(state.uiPrefs.drawer_open\)setOverview\(false\)/);
assert.match(source,/window\.__tailaiHandleBack\(\)/);
const layers={ptyOverlay:80,sheetOverlay:100,modelPopover:110,modePopover:110,contextPopover:112,statsPopover:112,selectionPopover:118,imageOverlay:125,loadBar:150,inlineQuotePopover:1250,taskPopupStack:1280,uxToast:1300,lockOverlay:1400};
const compact=css.replace(/\s+/g,'');
const tail=compact.slice(compact.lastIndexOf(':root{--safe-l:'));
for(const [id,level] of Object.entries(layers)){
  const selector=id==='taskPopupStack'?'.task-popup-stack':'#'+id;
  const rules=[...tail.matchAll(/([^{}]+)\{([^{}]*?)\}/g)].filter(match=>match[1].split(',').includes(selector));
  assert.equal(rules.flatMap(match=>[...match[2].matchAll(/(?:^|;)z-index:(\d+)(?:;|$)/g)]).at(-1)?.[1],String(level),id);
}
for(const edge of ['left','right','top','bottom'])assert.ok(tail.includes(`--safe-${edge[0]}:env(safe-area-inset-${edge},0px)`));
for(const rule of [
  '@media(max-width:860px){.pty-overlay{padding:0}.pty-drawer{width:100%;height:var(--visual-height,100dvh);max-height:100%}',
  '@media(max-width:640px){.sheet-overlay:has(.is-wide){padding-inline:0}.sheet-panel.is-wide{width:100%}',
  '@media(max-width:1180px){.drawer-pinned.main-stage{margin-right:0}.branch-pane{position:fixed;',
  '@media(max-height:500px)and(orientation:landscape){.sidebar{position:fixed;',
  '#appShell:has(#branchPane:not([hidden]))#msgNav.msg-nav-rail{display:none}',
  '#msgNav.msg-nav-rail{right:max(8px,var(--safe-r))}#mainStage:has(#msgNav:not([hidden])).chat-scroll{padding-right:max(58px,calc(46px+var(--safe-r)))}',
  '@media(max-width:600px){#msgNav.msg-nav-rail{right:max(2px,var(--safe-r))}#mainStage:has(#msgNav:not([hidden])).chat-scroll{padding-right:calc(32px+var(--safe-r))}'
])assert.ok(tail.includes(rule),rule);

const nodes=new Map();
const context={window:{innerWidth:820},quoteEditor:null,meterMenu:false,modelMenu:false,modeMenu:false,side:true,
  state:{uiPrefs:{drawer_open:false}},$:(id)=>{
    if(!nodes.has(id))nodes.set(id,{hidden:true,classList:{contains:()=>false,toggle:(_,open)=>{context.mobile=open;}}});
    return nodes.get(id);
  }, closeBranch:()=>{context.side=false;},saveUiPrefs:prefs=>Object.assign(context.state.uiPrefs,prefs),
  closeImagePreview:()=>{context.$('imageOverlay').hidden=true;},syncSidebarToggleAria(){},refreshOverview(){},scheduleDiff(){},loadDrawerUsage(){} };
context.$('toggleDrawerBtn').focus=()=>{};
const extract=pattern=>{const match=source.match(pattern);assert.ok(match,String(pattern));return match[0];};
require('node:vm').runInNewContext([
  extract(/function toggleMobileSidebar\(force\) \{[\s\S]*?\n  \}/),extract(/function setOverview\(open\)[^\n]+/),
  extract(/window\.__tailaiHandleBack = function \(\) \{[\s\S]*?\n  \};/)
].join('\n'),context);
context.setOverview(true);
assert.deepEqual([context.side,context.mobile,context.state.uiPrefs.drawer_open],[false,false,true]);
context.side=true;context.toggleMobileSidebar(true);
assert.deepEqual([context.side,context.mobile,context.state.uiPrefs.drawer_open],[false,true,false]);
context.$('sidebar').classList.contains=()=>context.mobile;
const back=context.window.__tailaiHandleBack;
context.$('lockOverlay').hidden=context.$('imageOverlay').hidden=false;
assert.equal(back(),false);assert.equal(context.$('imageOverlay').hidden,false);
context.$('lockOverlay').hidden=true;
assert.equal(back(),true);assert.equal(context.$('imageOverlay').hidden,true);assert.equal(context.mobile,true);
assert.equal(back(),true);assert.equal(context.mobile,false);assert.equal(back(),false);
console.log('移动端静态规则、抽屉互斥与返回键行为通过');

async function audit(){
  const configured=process.env.TAILAI_BROWSER_LAUNCHER;
  if(!configured || !fs.statSync(configured,{throwIfNoEntry:false})?.isFile()){
    console.log('未指定有效浏览器启动器，跳过 11 视口几何验收');return;
  }
  const launch=require('node:path').resolve(configured);
  const browser=await require(launch)();
  try{
    const page=await browser.newPage();
    await page.setViewport({width:320,height:640,hasTouch:true,isMobile:true});
    await page.setRequestInterception(true);
    page.on('request',req=>req.isNavigationRequest()?req.respond({contentType:'text/html',body:'<!doctype html>'}):req.abort());
    await page.goto('http://audit.test/');
    await page.setContent(read('index.html').replace(/<script\b[^>]*>[\s\S]*?<\/script>|<link\b[^>]*>/gi,''));
    await page.addStyleTag({content:css});
    await page.addScriptTag({content:source.replace('  init();','')});
    for(const [width,height] of [[320,640],[360,780],[375,812],[390,844],[414,896],[768,1024],[820,1180],[932,430],[1024,1366],[1180,820],[1366,1024]]){
      await page.setViewport({width,height,hasTouch:true,isMobile:true});
      const result=await page.evaluate(ids=>{
        const el=id=>document.getElementById(id),rect=id=>el(id).getBoundingClientRect();
        const shell=el('appShell'),pty=el('ptyOverlay'),sheet=el('sheetOverlay');
        shell.classList.add('drawer-pinned');el('lockOverlay').hidden=true;pty.hidden=false;
        document.documentElement.style.setProperty('--visual-height',(innerHeight-140)+'px');
        const size=el('ptyCloseBtn').getBoundingClientRect(),exit=rect('ptyExitBtn'),left=document.querySelector('.pty-top-left').getBoundingClientRect();
        const facts={header:rect('toggleDrawerBtn').right<=innerWidth && rect('workspaceName').width>=24,
          terminal:size.right<=innerWidth && size.left>=0 && exit.width>0 && exit.right<=left.right+1,
          height:Math.abs(document.querySelector('.pty-drawer').offsetHeight-(innerHeight-140))<=1,
          main:rect('mainStage').width, layers:Object.fromEntries(ids.map(id=>[id,Number(getComputedStyle(el(id)).zIndex)]))};
        el('sheetPanel').classList.add('is-wide');sheet.hidden=false;facts.sheet=el('sheetPanel').offsetWidth;sheet.hidden=true;pty.hidden=true;
        el('msgNav').hidden=false;el('branchPane').hidden=false;facts.nav=getComputedStyle(el('msgNav')).display;el('branchPane').hidden=true;
        el('imageOverlay').hidden=false;facts.back=window.__tailaiHandleBack() && el('imageOverlay').hidden;
        return facts;
      },Object.keys(layers));
      assert.deepEqual(result.layers,layers);assert.equal(result.nav,'none');assert.ok(result.back);
      for(const key of ['header','terminal','height'])assert.ok(result[key],`${width}×${height} ${key} ${JSON.stringify(result)}`);
      if(width<=860)assert.equal(result.sheet,width);if(width>=861)assert.ok(result.main>=480);
    }
    console.log('11 组触屏尺寸：顶栏、终端、抽屉宽度、层级、安全区规则、导航避让和返回键通过');
  }finally{await browser.close();}
}
audit().catch(error=>{console.error(error);process.exitCode=1;});
