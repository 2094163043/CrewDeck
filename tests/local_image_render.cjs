'use strict';
// 本地图片缩略图卡片渲染测试：直接加载 markdown-it 与 00_state_markdown.js 片段。
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const root=path.resolve(__dirname,'..'),read=file=>fs.readFileSync(path.join(root,file),'utf8');
const noop=()=>{};
function element(tag='div'){
  return {tagName:String(tag).toUpperCase(),className:'',dataset:{},style:{},children:[],innerHTML:'',textContent:'',isConnected:false,
    setAttribute:noop,getAttribute:()=>null,removeAttribute:noop,append:noop,appendChild(child){this.children.push(child);return child;},
    remove:noop,querySelector:()=>null,querySelectorAll:()=>[],addEventListener:noop,
    classList:{add:noop,remove:noop,toggle:noop,contains:()=>false}};
}
const ctx=vm.createContext({
  window:{},navigator:{},localStorage:{getItem:()=>null,setItem:noop,removeItem:noop},
  crypto:require('node:crypto').webcrypto,console,setTimeout,clearTimeout,
  document:{createElement:element,getElementById:()=>null,querySelector:()=>null,querySelectorAll:()=>[],addEventListener:noop,
    body:element('body'),head:element('head'),documentElement:element('html')}
});
vm.runInContext(read('static/vendor/markdown-it.min.js'),ctx);
// 00 片段依赖后续源文件的小工具函数，按文件名顺序拼接（等价 static/app.js），去掉末尾 init 调用。
const srcDir=path.join(root,'static/src');
// 90 末尾的 init(); 在拼包中段也必须剥离（其后还有 91~94 分片），否则沙箱加载即执行完整初始化。
const bundle=fs.readdirSync(srcDir).filter(name=>name.endsWith('.js')).sort().map(name=>fs.readFileSync(path.join(srcDir,name),'utf8')).join('\n').replace(/\n  init\(\);\s*(?=\n|$)/,'\n');
const wrapped=`(() => {'use strict';\n${bundle}\nreturn {renderMarkdown,streamParts,fallbackMarkdown,resolveImageSource,renderImageCard,currentImageThreadId,currentImageWorkspace,markBrokenMdImage,findCardForImgRef,state};})()`;
const api=vm.runInContext(wrapped,ctx);
// 最小清洗器：保留允许的结构，剥离脚本、事件属性与危险协议，用于验证策略没有被放宽。
ctx.DOMPurify={sanitize(html){
  return String(html).replace(/<script\b[\s\S]*?<\/script>/gi,'')
    .replace(/\son\w+\s*=\s*"[^"]*"/gi,'')
    .replace(/\s(?:href|src)\s*=\s*"javascript:[^"]*"/gi,'');
}};
api.state.activeThreadId='thread-1';
api.state.activePcSessionId=null;
const html=(md,id='m0',options)=>api.renderMarkdown(md,id,options);

// 1. 本地绝对路径图片 → /api/local-image 缩略图卡片
let out=html('![绝对图](/tmp/pic/a.png)');
assert.match(out,/class="md-img-card"/);
assert.match(out,/data-img-orig="\/tmp\/pic\/a\.png"/);
assert.match(out,/src="\/api\/local-image\?path=%2Ftmp%2Fpic%2Fa\.png&amp;thread_id=thread-1"/);
assert.match(out,/alt="绝对图"/);
assert.match(out,/class="md-img-copy" data-copy-path="\/tmp\/pic\/a\.png"/);
assert.doesNotMatch(out,/<div|<figure/);

// 2. file:/// 与相对路径图片
out=html('![文件图](file:///tmp/pic/b.svg)\n\n![相对图](pics/c.webp)');
assert.match(out,/path=%2Ftmp%2Fpic%2Fb\.svg/);
assert.match(out,/data-img-orig="\/tmp\/pic\/b\.svg"/);
assert.match(out,/path=pics%2Fc\.webp/);
assert.match(out,/data-img-orig="pics\/c\.webp"/);

// 3. file:// 图片链接直接内联为紧凑缩略图卡片，不残留 📄 文件胶囊
out=html('[查看大图](file:///tmp/pic/d.png)');
assert.match(out,/class="md-img-card is-inline-link"/);
assert.match(out,/data-copy-path="\/tmp\/pic\/d\.png"/);
assert.match(out,/>查看大图</);
assert.doesNotMatch(out,/📄|md-file-chip/);

// 4. Windows 盘符图片 → 本机未同步占位胶囊，不请求 /api/local-image
out=html('![本机](C:/Users/me/e.png)\n\n[本机链接](file:///C:/Users/me/f.png)');  // privacy-audit: ignore
assert.equal([...out.matchAll(/is-local-win-img/g)].length,2);
assert.match(out,/data-copy-path="C:\/Users\/me\/e\.png"/);  // privacy-audit: ignore
assert.match(out,/data-copy-path="C:\/Users\/me\/f\.png"/);  // privacy-audit: ignore
assert.match(out,/💻|本机图片/);
assert.doesNotMatch(out,/🖼/);
assert.doesNotMatch(out,/api\/local-image/);

// 5. 非图片 file:// 保持文件胶囊（含 #L 行号），不得转成图片卡片
out=html('[源码](file:///tmp/src/a.c#L2)\n\n[文本](file:///tmp/notes.txt)');
assert.match(out,/class="md-file-chip file-badge"/);
assert.match(out,/data-copy-path="\/tmp\/src\/a\.c:2"/);
assert.match(out,/data-copy-path="\/tmp\/notes\.txt"/);
assert.doesNotMatch(out,/📄|<svg|data-file-kind="dir"/);
assert.doesNotMatch(out,/md-img-card/);

// 5b. 无扩展名目录与常见无扩展名文件名：主引擎和降级引擎使用同一判定契约
const directoryPath='/data/apps/tail-ai-hub/backups/subagent-reap-20261210';
for(const render of [html,api.fallbackMarkdown]){
  for(const target of [directoryPath,directoryPath+'/']){
    out=render(`[目录](file://${target})`);
    assert.match(out,/class="md-file-chip file-badge" data-file-kind="dir"/);
    assert.match(out,new RegExp('data-copy-path="'+target.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'"'));
    assert.doesNotMatch(out,/📄|<svg/);
  }
  out=render(`[带行号目录](file://${directoryPath}#L2)`);
  assert.match(out,/data-copy-path="\/data\/apps\/tail-ai-hub\/backups\/subagent-reap-20261210:2"/);
  assert.match(out,/<small>\s*· L2\s*<\/small>/);
  assert.doesNotMatch(out,/data-file-kind="dir"/);
  for(const name of ['Makefile','Dockerfile','Caddyfile','LICENSE','README','CHANGELOG','Procfile','Vagrantfile','Gemfile','Rakefile','Brewfile','Justfile','Taskfile']){
    out=render(`[${name}](file:///tmp/${name})`);
    assert.match(out,/class="md-file-chip file-badge"/);
    assert.doesNotMatch(out,/data-file-kind="dir"/,name+' 不应误判为目录');
  }
}

// 6. 危险协议与自定义协议拦截：mailto:/javascript:/data: 均不得变成图片或链接
out=html('[邮件](mailto:a.png)\n\n[脚本](javascript:alert(1))\n\n![数据](data:image/png;base64,AAAA)');
assert.doesNotMatch(out,/api\/local-image/);
assert.doesNotMatch(out,/href="javascript:|href="mailto:|src="data:/);
assert.doesNotMatch(out,/<script|onerror=/);
assert.equal(api.resolveImageSource('mailto:a.png',''),null);
assert.equal(api.resolveImageSource('tel:12345',''),null);
assert.equal(api.resolveImageSource('javascript:alert(1)',''),null);
assert.equal(api.resolveImageSource('data:image/png;base64,AA',''),null);
assert.equal(api.resolveImageSource('/tmp/../secret.png',''),null);

// 7. threadId 优先取 options.threadId，其次取当前会话
out=html('![opt](/tmp/g.png)','m0',{threadId:'opt-9'});
assert.match(out,/thread_id=opt-9/);
api.state.activePcSessionId='pc-1';
out=html('![pc](/tmp/h.png)');
assert.doesNotMatch(out,/thread_id=/);
api.state.activePcSessionId=null;
assert.equal(api.currentImageThreadId({threadId:'t0'}),'t0');
assert.equal(api.currentImageThreadId({}),'thread-1');

// 8. streamParts 流式拼接与整体渲染等价
const full='![流图](/tmp/i.png)\n\n[流链接](file:///tmp/j.png)\n\n[源码](file:///tmp/k.c#L3)\n\n$$a < b$$\n\n尾段';
let previous,text='';
for(const chunk of ['![流图](/tmp/i.png)\n\n','[流链接](file:///tmp/j.png)\n\n','[源码](file:///tmp/k.c#L3)\n\n','$$a < b$$\n\n','尾段']){
  text+=chunk;
  const parts=api.streamParts(text,'stream',previous);
  assert.equal(parts.stable,(previous?.stable||'')+parts.added,'流式稳定前缀');
  previous=parts;
}
assert.equal(previous.stable+previous.tail,html(full,'stream'),'流式 DOM 等价');
assert.match(previous.stable+previous.tail,/data-tex="a &lt; b"/);

// 9. fallbackMarkdown 降级引擎行为一致
out=api.fallbackMarkdown('![绝对图](/tmp/pic/a.png)\n\n[缩略](file:///tmp/pic/d.png)\n\n[文件](file:///tmp/src/a.c#L2)\n\n![本机](C:/Users/me/e.png)\n\n[邮件](mailto:a.png)');  // privacy-audit: ignore
assert.match(out,/md-img-card/);
assert.match(out,/md-img-card is-inline-link/);
assert.match(out,/data-copy-path="\/tmp\/pic\/d\.png"/);
assert.match(out,/data-copy-path="\/tmp\/src\/a\.c:2"/);
assert.match(out,/class="md-file-chip file-badge"/);
assert.match(out,/is-local-win-img/);
assert.doesNotMatch(out,/📄|<svg|data-file-kind="dir"/);
assert.doesNotMatch(out,/href="mailto:|api\/local-image\?path=mailto/);

// 10. 分层取图：常规图片默认 w=960，内联 file:// 图片默认 w=480，同时保留高清与原图属性
const pick=(block,name)=>{const match=block.match(new RegExp(name+'="([^"]*)"'));return match?match[1]:'';};
out=html('![本地图](/tmp/pic/layer.png)');
assert.match(out,/src="\/api\/local-image\?path=%2Ftmp%2Fpic%2Flayer\.png&amp;thread_id=thread-1&amp;w=960"/);
assert.match(out,/data-hd-src="[^"]*&amp;w=1600"/);
assert.doesNotMatch(pick(out,'data-full-src'),/[?&]w=/);
assert.match(out,/decoding="async"/);
assert.match(out,/data-preview><img/);

out=html('[内联图](file:///tmp/pic/layer-inline.png)');
assert.match(out,/src="\/api\/local-image\?path=%2Ftmp%2Fpic%2Flayer-inline\.png&amp;thread_id=thread-1&amp;w=480"/);
assert.match(out,/data-hd-src="[^"]*&amp;w=1600"/);
assert.doesNotMatch(pick(out,'data-full-src'),/[?&]w=/);
assert.match(out,/data-preview><img/);

out=html('![预览接口](/api/preview/raw?path=%2Ftmp%2Fpic%2Fraw.png)');
assert.match(out,/src="\/api\/preview\/raw\?path=%2Ftmp%2Fpic%2Fraw\.png&amp;w=960"/);
assert.match(out,/data-hd-src="[^"]*&amp;w=1600"/);
assert.doesNotMatch(pick(out,'data-full-src'),/[?&]w=/);

// 11. SVG/GIF/ICO、/static/ 资源与外部链接保持原样，不追加 w= 与升清属性
for(const markdown of ['![矢量](/tmp/pic/v.svg)','![动图](/tmp/pic/m.gif)','![图标](/tmp/pic/i.ico)','![静态](/static/icon.svg)','![外链](https://example.com/a.png)']){
  out=html(markdown);
  assert.doesNotMatch(out,/[?&](?:amp;)?w=\d/);
  assert.doesNotMatch(out,/data-hd-src|data-full-src/);
  assert.match(out,/data-preview><img/);
}
assert.match(html('![静态](/static/icon.svg)'),/data-preview><img src="\/static\/icon\.svg" alt="静态" loading="lazy"/);

// 12. streamParts 与 fallbackMarkdown 在分层取图下仍保持一致
const layered='![流图](/tmp/pic/layer.png)\n\n[内联](file:///tmp/pic/layer-inline.png)';
let layeredPrev=null,layeredText='';
for(const chunk of ['![流图](/tmp/pic/layer.png)\n\n','[内联](file:///tmp/pic/layer-inline.png)']){
  layeredText+=chunk;
  const parts=api.streamParts(layeredText,'layered',layeredPrev);
  assert.equal(parts.stable,(layeredPrev?.stable||'')+parts.added,'分层取图流式稳定前缀');
  layeredPrev=parts;
}
assert.equal(layeredPrev.stable+layeredPrev.tail,html(layered,'layered'),'分层取图流式 DOM 等价');
const fallback=api.fallbackMarkdown(layered);
for(const pattern of [/&amp;w=960/,/&amp;w=480/,/data-hd-src="[^"]*&amp;w=1600"/])assert.match(fallback,pattern);

// 13. 本机会话仅相对路径透传工作区，绝对路径与流式/降级渲染保持一致
api.state.activePcSessionId='pc-1';
api.state.pcSessions=[{id:'pc-1',workspace_dir:'/data/apps/pc-ws'}];
const pcOptions={};
assert.equal(api.currentImageWorkspace(pcOptions),'/data/apps/pc-ws');
const pcAbsolute=html('![pc](/tmp/h.png)','m0',pcOptions);
assert.doesNotMatch(pcAbsolute,/thread_id=|workspace=/);
const pcMarkdown='![pc](/tmp/h.png)\n\n![rel](sub/pic.png)';
const pcFull=html(pcMarkdown,'pc-stream',pcOptions);
assert.match(pcFull,/workspace=%2Fdata%2Fapps%2Fpc-ws/);
let pcPrev=null,pcText='';
for(const chunk of ['![pc](/tmp/h.png)\n\n','![rel](sub/pic.png)']){
  pcText+=chunk;
  const parts=api.streamParts(pcText,'pc-stream',pcPrev);
  assert.equal(parts.stable,(pcPrev?.stable||'')+parts.added,'本机会话流式稳定前缀');
  pcPrev=parts;
}
assert.equal(pcPrev.stable+pcPrev.tail,pcFull,'本机会话相对路径流式 DOM 等价');
assert.equal(api.fallbackMarkdown(pcMarkdown,'pc-stream',pcOptions).replace(/>\n</g,'><').trim(),pcFull.replace(/>\n</g,'><').trim(),'本机会话相对路径降级渲染 DOM 等价');
api.state.pcSessions=[];
api.state.activePcSessionId=null;

// 14. 接口图片首次失败仅预约重试，二次失败才生成破损提示
const brokenCard=element(),brokenHost=element(),brokenImg=element('img');
const nativeSetTimeout=ctx.setTimeout,retryTimers=[];
// 捕获定时器回调，验证重试地址确实追加了缓存绕过参数。
ctx.setTimeout=callback=>{retryTimers.push(callback);return retryTimers.length;};
brokenImg.getAttribute=name=>name==='src'?'/api/local-image?path=x':null;
brokenImg.setAttribute=(name,value)=>{if(name==='src')brokenImg.dataset.testSrc=value;};
brokenImg.closest=selector=>selector==='.md-img-card'?brokenCard:brokenHost;
brokenHost.querySelector=selector=>selector==='.md-img-broken-tip'?brokenHost.children.find(child=>child.className==='md-img-broken-tip'):null;
brokenHost.append=child=>brokenHost.appendChild(child);
api.markBrokenMdImage(brokenImg);
assert.equal(brokenImg.dataset.retried,'1');
assert.equal(brokenImg.dataset.broken,undefined);
assert.equal(retryTimers.length,1);
retryTimers[0]();
assert.equal(brokenImg.dataset.testSrc,'/api/local-image?path=x&_retry=1');
ctx.setTimeout=nativeSetTimeout;
api.markBrokenMdImage(brokenImg);
assert.equal(brokenImg.dataset.broken,'1');
assert.ok(brokenHost.children.some(child=>child.className==='md-img-broken-tip'));

// 15. 图文混排原位保留引用芯片，图片卡片在段尾独立成行，三种渲染路径等价
const mixedText='说明文字（见 [图1](file:///tmp/pic/m1.png)、[图2](file:///tmp/pic/m2.png)）。';
out=html(mixedText,'mixed');
const inlineRefs=[...out.matchAll(/<button type="button" class="md-img-inline-ref" data-img-slot="([^"]+)"/g)];
assert.equal(inlineRefs.length,2,'原位生成两个图片引用芯片');
assert.ok(out.indexOf('（见 ')<inlineRefs[0].index&&inlineRefs[0].index<out.indexOf('、',inlineRefs[0].index),'第一个引用紧贴前置文字与顿号');
assert.ok(out.indexOf('、',inlineRefs[0].index)<inlineRefs[1].index&&inlineRefs[1].index<out.indexOf('）。',inlineRefs[1].index),'第二个引用紧贴顿号与后置文字');
const mixedStack=out.match(/<span class="md-img-stack">([\s\S]*)<\/span><\/p>\s*$/);
assert.ok(mixedStack,'段落末尾生成独立图片栈');
assert.equal([...mixedStack[1].matchAll(/class="md-img-card is-inline-link" data-img-card-slot="([^"]+)"/g)].map(match=>match[1]).join('|'),inlineRefs.map(match=>match[1]).join('|'),'引用与卡片共用稳定槽位');
assert.equal([...mixedStack[1].matchAll(/class="md-img-card is-inline-link"/g)].length,2);
assert.doesNotMatch(out,/<div|<figure/);
const mixedMulti=mixedText+'\n\n![独立图](/tmp/pic/m3.png)\n\n[纯链接](file:///tmp/pic/m4.png)';
const mixedFull=html(mixedMulti,'mixed-stream');
let mixedPrev=null,mixedAccum='';
for(const chunk of [mixedText+'\n','\n![独立图](/tmp/pic/m3.png)\n\n','[纯链接](file:///tmp/pic/m4.png)']){
  mixedAccum+=chunk;
  const parts=api.streamParts(mixedAccum,'mixed-stream',mixedPrev);
  assert.equal(parts.stable,(mixedPrev?.stable||'')+parts.added,'图文混排流式稳定前缀');
  mixedPrev=parts;
}
assert.equal(mixedPrev.stable+mixedPrev.tail,mixedFull,'图文混排与纯图片多段流式逐字节等价');
const normalize=value=>value.replace(/>\n</g,'><').trim();
assert.equal(normalize(api.fallbackMarkdown(mixedMulti,'mixed-stream')),normalize(mixedFull),'图文混排降级渲染严格等价');
assert.equal(api.fallbackMarkdown(mixedText,'mixed').replace(/>\n</g,'><').trim(),html(mixedText,'mixed').replace(/>\n</g,'><').trim(),'单个图文混排段降级渲染严格等价');
// 相对路径混排图片必须保留当前线程或本机会话工作区参数。
const relativeMixed='文字 ![混排相对](sub/mix.png)';
const relativeCloud=html(relativeMixed,'relative-mixed');
const relativeStack=relativeCloud.match(/<span class="md-img-stack">([\s\S]*)<\/span><\/p>\s*$/);
assert.ok(relativeStack);
assert.match(relativeStack[1],/<img src="[^"]*path=sub%2Fmix\.png&amp;thread_id=thread-1(?:&amp;w=\d+)?"/);
let relativePrev=null;
for(let end=0;end<=relativeMixed.length;end+=7){
  const parts=api.streamParts(relativeMixed.slice(0,end),'relative-mixed',relativePrev);
  relativePrev=parts;
}
relativePrev=api.streamParts(relativeMixed,'relative-mixed',relativePrev);
assert.equal(relativePrev.stable+relativePrev.tail,relativeCloud,'相对路径图文混排流式逐字节等价');
assert.equal(normalize(api.fallbackMarkdown(relativeMixed,'relative-mixed')),normalize(relativeCloud),'相对路径图文混排降级渲染严格等价');
api.state.activePcSessionId='pc-1';
api.state.pcSessions=[{id:'pc-1',workspace_dir:'/data/apps/pc-ws'}];
const relativePc=html(relativeMixed,'relative-pc',{});
const relativePcStack=relativePc.match(/<span class="md-img-stack">([\s\S]*)<\/span><\/p>\s*$/);
assert.ok(relativePcStack);
assert.match(relativePcStack[1],/<img src="[^"]*path=sub%2Fmix\.png&amp;workspace=%2Fdata%2Fapps%2Fpc-ws(?:&amp;w=\d+)?"/);
let relativePcPrev=null;
for(const chunk of ['文字 ![混排','相对](sub/mix.png)']){
  const parts=api.streamParts((relativePcPrev?.text||'')+chunk,'relative-pc',relativePcPrev);
  relativePcPrev={...parts,text:(relativePcPrev?.text||'')+chunk};
}
assert.equal(relativePcPrev.stable+relativePcPrev.tail,relativePc,'本机会话相对路径图文混排流式逐字节等价');
assert.equal(normalize(api.fallbackMarkdown(relativeMixed,'relative-pc',{})),normalize(relativePc),'本机会话相对路径图文混排降级渲染严格等价');
api.state.pcSessions=[];
api.state.activePcSessionId=null;

// 16. 同一段落内多张纯图片合并为无槽位并排画廊，单张纯图片保持原样
const pureImageCases=[
  {markdown:'![图A](/tmp/pic/g1.png)\n![图B](/tmp/pic/g2.png)\n![图C](/tmp/pic/g3.png)',cards:3},
  {markdown:'[链A](file:///tmp/pic/g4.png) [链B](file:///tmp/pic/g5.png)',cards:2}
];
for(const item of pureImageCases){
  const id='pure-stack-'+item.cards,rendered=html(item.markdown,id);
  assert.equal([...rendered.matchAll(/<span class="md-img-stack">/g)].length,1,'多张纯图片只生成一个并排画廊');
  assert.equal([...rendered.matchAll(/class="md-img-card(?: |")/g)].length,item.cards,'并排画廊包含全部图片卡片');
  assert.doesNotMatch(rendered,/md-img-inline-ref|<br|data-img-card-slot/,'纯图片画廊不生成引用、换行或卡片槽位');
  let previous=null;
  for(let end=1;end<=item.markdown.length;end++){
    const parts=api.streamParts(item.markdown.slice(0,end),id,previous);
    assert.equal(parts.stable,(previous?.stable||'')+parts.added,'纯图片画廊流式稳定前缀');
    previous=parts;
  }
  assert.equal(previous.stable+previous.tail,rendered,'纯图片画廊流式渲染严格等价');
  assert.equal(normalize(api.fallbackMarkdown(item.markdown,id)),normalize(rendered),'纯图片画廊降级渲染严格等价');
}
const soloMarkdown='![单图](/tmp/pic/solo.png)',solo=html(soloMarkdown,'pure-solo');
assert.doesNotMatch(solo,/md-img-stack/,'单张纯图片不包裹并排画廊');
assert.equal([...solo.matchAll(/class="md-img-card(?: |")/g)].length,1);
let soloPrev=null;
for(let end=1;end<=soloMarkdown.length;end++){
  const parts=api.streamParts(soloMarkdown.slice(0,end),'pure-solo',soloPrev);
  assert.equal(parts.stable,(soloPrev?.stable||'')+parts.added,'单张纯图片流式稳定前缀');
  soloPrev=parts;
}
assert.equal(soloPrev.stable+soloPrev.tail,solo,'单张纯图片流式渲染严格等价');
assert.equal(normalize(api.fallbackMarkdown(soloMarkdown,'pure-solo')),normalize(solo),'单张纯图片降级渲染严格等价');

// 17. 消息内图片预览去重与引用联动：已预览图片不再重复出卡，仅保留引用胶囊
const refPattern=/<button type="button" class="md-img-inline-ref"[^>]*>/g;
const cardPattern=/class="md-img-card(?: |")/g;
const stackPattern=/<span class="md-img-stack">/g;
// 三路径等价：逐块（可选逐字符）流式推进与整体渲染逐字节等价，降级渲染经规范化严格等价。
function assertThreeWay(markdown,id,{charByChar=false}={}){
  const rendered=html(markdown,id),total=markdown.length;
  const stride=charByChar?1:Math.max(1,Math.floor(total/7));
  let previous=null,lastEnd=-1;
  for(let end=stride;end<=total&&lastEnd<total;end+=stride){
    const parts=api.streamParts(markdown.slice(0,end),id,previous);
    assert.equal(parts.stable,(previous?.stable||'')+parts.added,id+' 流式稳定前缀');
    previous=parts;lastEnd=end;
  }
  if(lastEnd<total)previous=api.streamParts(markdown,id,previous);
  assert.equal(previous.stable+previous.tail,rendered,id+' 流式渲染逐字节等价');
  assert.equal(normalize(api.fallbackMarkdown(markdown,id,{})),normalize(rendered),id+' 降级渲染严格等价');
  return rendered;
}
// (1) 截图同款场景：上方独立预览两张本地图片，下方列表文字以 file:// 链接再次引用同路径。
const dedupShot='### 效果图预览\n\n![截图一](/tmp/pic/dedup-a.png)\n\n![截图二](/tmp/pic/dedup-b.png)\n\n- 设计稿见 [dedup-a.png](file:///tmp/pic/dedup-a.png)\n- 设计稿见 [dedup-b.png](file:///tmp/pic/dedup-b.png)';
const shotRendered=assertThreeWay(dedupShot,'dedup-shot',{charByChar:true});
assert.equal([...shotRendered.matchAll(cardPattern)].length,2,'整条消息严格只保留两张已预览图片卡片');
assert.equal([...shotRendered.matchAll(/md-img-card is-inline-link/g)].length,0,'已预览图片不生成内联链接卡片');
assert.equal([...shotRendered.matchAll(stackPattern)].length,0,'已预览图片不生成并排画廊');
const shotRefs=[...shotRendered.matchAll(refPattern)].map(match=>match[0]);
assert.equal(shotRefs.length,2,'下方列表保留两个图片引用胶囊');
for(const [ref,origPath] of [[shotRefs[0],'/tmp/pic/dedup-a.png'],[shotRefs[1],'/tmp/pic/dedup-b.png']]){
  assert.ok(ref.includes('data-img-ref-src="'),'无槽位引用携带 ref-src 指回原卡片');
  assert.ok(ref.includes('data-img-orig="'+origPath+'"'),'无槽位引用携带原始路径');
  assert.ok(!ref.includes('data-img-slot'),'已预览图片引用不占用新槽位');
}
// (2) 先混排引用新图，列表与独立行再次引用同一张图：只出一张卡，所有引用共用同一槽位。
const dupSlot='说明首见 [首图](file:///tmp/pic/dup-slot.png)\n\n- 列表里再引 [首图](file:///tmp/pic/dup-slot.png)\n\n[首图](file:///tmp/pic/dup-slot.png)';
const slotRendered=assertThreeWay(dupSlot,'dup-slot-msg');
assert.equal([...slotRendered.matchAll(cardPattern)].length,1,'重复引用只产出一张卡片');
const slotCard=slotRendered.match(/class="md-img-card is-inline-link" data-img-card-slot="([^"]+)"/);
assert.ok(slotCard,'首见卡片携带稳定槽位');
const slotRefs=[...slotRendered.matchAll(refPattern)].map(match=>match[0]);
assert.equal(slotRefs.length,3,'首见与两处重复引用各生成一个引用胶囊');
for(const ref of slotRefs){
  assert.ok(ref.includes('data-img-slot="'+slotCard[1]+'"'),'引用与卡片共用同一个槽位');
  assert.ok(ref.includes('data-img-orig="/tmp/pic/dup-slot.png"'),'引用保留原始路径');
}
// (3) 同一行内重复引用同一张新图、混排已预览图与新图：只为新图各出一张卡，不重复出卡。
const dupMix='![混排旧图](/tmp/pic/dup-mix-old.png)\n\n![同行新图](/tmp/pic/dup-mix-same.png) ![同行新图](/tmp/pic/dup-mix-same.png)\n\n混一行 [混排旧图](file:///tmp/pic/dup-mix-old.png) 与 ![同行新图](/tmp/pic/dup-mix-new.png)';
const mixRendered=assertThreeWay(dupMix,'dup-mix-msg');
assert.equal([...mixRendered.matchAll(cardPattern)].length,3,'旧图预览与两张新图各出一张卡，同行重复不出第二张');
const mixSlots=[...mixRendered.matchAll(/data-img-card-slot="([^"]+)"/g)].map(match=>match[1]);
assert.equal(new Set(mixSlots).size,2,'两张新图卡片占用互不相同的槽位');
const sameLineRefs=[...mixRendered.matchAll(refPattern)].map(match=>match[0]).filter(ref=>ref.includes('dup-mix-same'));
assert.equal(sameLineRefs.length,2,'同行首见与重复引用各有一个胶囊');
for(const ref of sameLineRefs)assert.ok(ref.includes('data-img-slot="'+mixSlots[0]+'"'),'同行重复引用复用首见槽位');
const oldRefs=[...mixRendered.matchAll(refPattern)].map(match=>match[0]).filter(ref=>ref.includes('dup-mix-old'));
assert.equal(oldRefs.length,1,'已预览旧图只保留一个引用胶囊');
assert.ok(oldRefs[0].includes('data-img-ref-src="')&&!oldRefs[0].includes('data-img-slot'),'已预览旧图引用无槽位、指回原卡片');
// (4) 独立行纯图片（单图或多图）全部已在前段预览：不重复出卡、不生成空画廊，仅保留引用胶囊。
const dupPure='![独立旧图一](/tmp/pic/dup-pure-1.png)\n\n![独立旧图二](/tmp/pic/dup-pure-2.png)\n\n![独立旧图一](/tmp/pic/dup-pure-1.png)\n\n![独立旧图二](/tmp/pic/dup-pure-2.png)\n![独立旧图一](/tmp/pic/dup-pure-1.png)';
const pureRendered=assertThreeWay(dupPure,'dup-pure-msg');
assert.equal([...pureRendered.matchAll(cardPattern)].length,2,'仅前段预览产出两张卡片');
assert.equal([...pureRendered.matchAll(stackPattern)].length,0,'不重复出卡也不生成空并排画廊');
const pureRefs=[...pureRendered.matchAll(refPattern)].map(match=>match[0]);
assert.equal(pureRefs.length,3,'后段重复引用只保留三个引用胶囊');
for(const ref of pureRefs){
  assert.ok(ref.includes('data-img-ref-src="')&&!ref.includes('data-img-slot'),'无槽位纯图重复引用指回原卡片');
  assert.ok(ref.includes('data-img-orig="/tmp/pic/dup-pure'),'引用保留原始路径');
}
// (5) 外链图片重复引用：仅一张卡片，重复引用携带 ref-src 且没有原始路径属性。
const dupExt='![外链图](https://example.com/dedup.png)\n\n文字 ![外链图](https://example.com/dedup.png) 尾';
const extRendered=assertThreeWay(dupExt,'dup-ext-msg');
assert.equal([...extRendered.matchAll(cardPattern)].length,1,'外链重复引用只保留一张卡片');
const extRefs=[...extRendered.matchAll(refPattern)].map(match=>match[0]);
assert.equal(extRefs.length,1,'外链重复引用生成一个引用胶囊');
assert.ok(extRefs[0].includes('data-img-ref-src="https://example.com/dedup.png"'),'重复引用携带引用源');
assert.ok(!extRefs[0].includes('data-img-orig'),'外链没有原始路径属性');
// (6) 跨不同消息复用同一个普通 options 对象：去重表私有，两段各自正常出卡。
const sharedOptions={};
const msgA=html('![去重隔离](/tmp/pic/dedup-x.png)','dedup-msg-a',sharedOptions);
const msgB=html('![去重隔离](/tmp/pic/dedup-x.png)','dedup-msg-b',sharedOptions);
assert.equal([...msgA.matchAll(cardPattern)].length,1,'第一条消息正常出卡');
assert.equal([...msgB.matchAll(cardPattern)].length,1,'第二条消息不被上一条消息去重串味');
const sharedFallback={};
assert.equal([...api.fallbackMarkdown('![去重隔离](/tmp/pic/dedup-y.png)','dedup-fb-a',sharedFallback).matchAll(cardPattern)].length,1);
assert.equal([...api.fallbackMarkdown('![去重隔离](/tmp/pic/dedup-y.png)','dedup-fb-b',sharedFallback).matchAll(cardPattern)].length,1,'降级引擎同样不跨消息串味');
// (7) findCardForImgRef 三级匹配与 markBrokenMdImage 无槽位引用的破损同步。
// 给元素换上可记录的 classList，便于断言 is-broken 同步结果。
const trackClass=el=>{const owned=new Set();el.classList={add:c=>owned.add(c),remove:c=>owned.delete(c),toggle:noop,contains:c=>owned.has(c)};return el;};
// 构造带查询能力的假卡片：wrap 携带槽位/原始路径/引用源，img 保留缩略 src。
function fakeCard({slot='',origPath='',fullSrc='',thumbSrc=''}={}){
  const card=trackClass(element('span'));card.className='md-img-card';
  const wrap=element('button');wrap.className='md-img-wrap';
  if(origPath)wrap.dataset.imgOrig=origPath;
  if(fullSrc)wrap.dataset.fullSrc=fullSrc;
  const img=element('img');img.getAttribute=name=>name==='src'?thumbSrc:null;
  card.querySelector=sel=>sel==='.md-img-wrap'?wrap:sel==='img'?img:null;
  card.querySelectorAll=()=>[];
  if(slot)card.dataset.imgCardSlot=slot;
  card._wrap=wrap;
  return card;
}
function fakeRef(patch={}){const ref=trackClass(element('button'));ref.className='md-img-inline-ref';Object.assign(ref.dataset,patch);return ref;}
const cardSlotted=fakeCard({slot:'slot-a',origPath:'/tmp/one.png',fullSrc:'https://ex/one.png',thumbSrc:'https://ex/one.png'});
const cardOrig=fakeCard({origPath:'/tmp/two.png',fullSrc:'https://ex/two.png',thumbSrc:'https://ex/two.png'});
const cardFull=fakeCard({fullSrc:'https://ex/three.png',thumbSrc:'https://ex/three-thumb.png'});
const cardThumb=fakeCard({thumbSrc:'https://ex/four-thumb.png'});
const findScope=element('div');
findScope.querySelectorAll=selector=>{
  if(selector==='.md-img-card')return [cardSlotted,cardOrig,cardFull,cardThumb];
  if(selector==='.md-img-card[data-img-card-slot]')return [cardSlotted];
  return [];
};
// 一级：按 data-img-slot 命中。
assert.equal(api.findCardForImgRef(findScope,fakeRef({imgSlot:'slot-a'})),cardSlotted,'一级槽位匹配命中卡片');
// 一级未命中回退二级：按 data-img-orig 命中。
assert.equal(api.findCardForImgRef(findScope,fakeRef({imgSlot:'slot-missing',imgOrig:'/tmp/two.png'})),cardOrig,'二级原始路径回退命中');
// 二级未命中回退三级：先按 wrap 的 full-src，再按 img 的 src 属性。
assert.equal(api.findCardForImgRef(findScope,fakeRef({imgRefSrc:'https://ex/three.png'})),cardFull,'三级引用源按 full-src 命中');
assert.equal(api.findCardForImgRef(findScope,fakeRef({imgRefSrc:'https://ex/four-thumb.png'})),cardThumb,'三级引用源按 img src 命中');
// 三级都未命中返回 null；空引用与 null 同样安全返回 null。
assert.equal(api.findCardForImgRef(findScope,fakeRef({imgRefSrc:'https://ex/none.png'})),null,'全部未命中返回 null');
assert.equal(api.findCardForImgRef(findScope,element('button')),null,'无数据引用返回 null');
assert.equal(api.findCardForImgRef(findScope,null),null,'空引用返回 null');
// 无槽位纯图卡破损时：同消息内按原始路径或引用源匹配的胶囊同步标记 is-broken。
const brokenScope=element('div');
const noSlotCard=fakeCard({origPath:'/tmp/broken.png',fullSrc:'https://ex/broken.png',thumbSrc:'https://ex/broken.png'});
const refByOrig=fakeRef({imgOrig:'/tmp/broken.png'});
const refByFull=fakeRef({imgRefSrc:'https://ex/broken.png'});
const refOther=fakeRef({imgOrig:'/tmp/other.png'});
brokenScope.querySelectorAll=selector=>selector==='.md-img-inline-ref'||selector==='[data-img-slot]'?[refByOrig,refByFull,refOther]:[];
const noSlotImg=element('img');
noSlotImg.getAttribute=name=>name==='src'?'https://ex/broken.png':null;
noSlotImg.closest=sel=>sel==='.md-img-card'?noSlotCard:sel==='.md-img-wrap'?noSlotCard._wrap:sel.startsWith('.turn-assistant')?brokenScope:null;
api.markBrokenMdImage(noSlotImg);
assert.equal(noSlotImg.dataset.broken,'1','非 /api/ 图片直接进入破损态');
assert.ok(noSlotCard.classList.contains('is-broken'),'卡片本身标记破损');
assert.ok(refByOrig.classList.contains('is-broken'),'按原始路径匹配的无槽位引用同步破损');
assert.ok(refByFull.classList.contains('is-broken'),'按引用源匹配的无槽位引用同步破损');
assert.ok(!refOther.classList.contains('is-broken'),'无关引用不受影响');

console.log('本地图片缩略图、分层取图、文件胶囊、XSS 拦截、流式等价、工作区透传、失败重试、fallback、图文独立成行、纯图片并排画廊与消息内图片去重联动全部通过');
