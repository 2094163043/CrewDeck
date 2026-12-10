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
  document:{createElement:element,querySelector:()=>null,querySelectorAll:()=>[],addEventListener:noop,
    body:element('body'),head:element('head'),documentElement:element('html')}
});
vm.runInContext(read('static/vendor/markdown-it.min.js'),ctx);
// 00 片段依赖后续源文件的小工具函数，按文件名顺序拼接（等价 static/app.js），去掉末尾 init 调用。
const srcDir=path.join(root,'static/src');
const bundle=fs.readdirSync(srcDir).filter(name=>name.endsWith('.js')).sort().map(name=>fs.readFileSync(path.join(srcDir,name),'utf8')).join('\n').replace(/\n  init\(\);\s*$/,'\n');
const wrapped=`(() => {'use strict';\n${bundle}\nreturn {renderMarkdown,streamParts,fallbackMarkdown,resolveImageSource,renderImageCard,currentImageThreadId,currentImageWorkspace,markBrokenMdImage,state};})()`;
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
out=html('![本机](C:/Users/me/e.png)\n\n[本机链接](file:///C:/Users/me/f.png)');
assert.equal([...out.matchAll(/is-local-win-img/g)].length,2);
assert.match(out,/data-copy-path="C:\/Users\/me\/e\.png"/);
assert.match(out,/data-copy-path="C:\/Users\/me\/f\.png"/);
assert.match(out,/💻|本机图片/);
assert.doesNotMatch(out,/api\/local-image/);

// 5. 非图片 file:// 保持文件胶囊（含 #L 行号），不得转成图片卡片
out=html('[源码](file:///tmp/src/a.c#L2)\n\n[文本](file:///tmp/notes.txt)');
assert.match(out,/data-copy-path="\/tmp\/src\/a\.c:2"/);
assert.match(out,/📄/);
assert.match(out,/data-copy-path="\/tmp\/notes\.txt"/);
assert.doesNotMatch(out,/md-img-card/);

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
out=api.fallbackMarkdown('![绝对图](/tmp/pic/a.png)\n\n[缩略](file:///tmp/pic/d.png)\n\n[文件](file:///tmp/src/a.c#L2)\n\n![本机](C:/Users/me/e.png)\n\n[邮件](mailto:a.png)');
assert.match(out,/md-img-card/);
assert.match(out,/md-img-card is-inline-link/);
assert.match(out,/data-copy-path="\/tmp\/pic\/d\.png"/);
assert.match(out,/data-copy-path="\/tmp\/src\/a\.c:2"/);
assert.match(out,/📄/);
assert.match(out,/is-local-win-img/);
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
api.state.pcSessions=[{id:'pc-1',workspace_dir:'/workspaces/pc-ws'}];
const pcOptions={};
assert.equal(api.currentImageWorkspace(pcOptions),'/workspaces/pc-ws');
const pcAbsolute=html('![pc](/tmp/h.png)','m0',pcOptions);
assert.doesNotMatch(pcAbsolute,/thread_id=|workspace=/);
const pcMarkdown='![pc](/tmp/h.png)\n\n![rel](sub/pic.png)';
const pcFull=html(pcMarkdown,'pc-stream',pcOptions);
assert.match(pcFull,/workspace=%2Fworkspaces%2Fpc-ws/);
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
api.state.pcSessions=[{id:'pc-1',workspace_dir:'/workspaces/pc-ws'}];
const relativePc=html(relativeMixed,'relative-pc',{});
const relativePcStack=relativePc.match(/<span class="md-img-stack">([\s\S]*)<\/span><\/p>\s*$/);
assert.ok(relativePcStack);
assert.match(relativePcStack[1],/<img src="[^"]*path=sub%2Fmix\.png&amp;workspace=%2Fworkspaces%2Fpc-ws(?:&amp;w=\d+)?"/);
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

console.log('本地图片缩略图、分层取图、文件胶囊、XSS 拦截、流式等价、工作区透传、失败重试、fallback、图文独立成行与纯图片并排画廊全部通过');
