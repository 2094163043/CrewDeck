'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const root=path.resolve(__dirname,'..'),read=file=>fs.readFileSync(path.join(root,file),'utf8');
const app=read('static/app.js').replace('  init();','  Object.assign(globalThis,{renderMarkdown,streamParts,enhanceRichContent,renderDiagram});');
const sample='```mermaid\ngraph TD\nA-->B\n```\n\n$$a < b$$';
const fileSample='[文件](file:///tmp/a#L2)',directorySample='[目录](file:///data/apps/tail-ai-hub/backups/subagent-reap-20261210)';
const hostile='<script>0</script> <img onerror="0"> <svg onload="0"></svg> [坏](javascript:void(0))';
const ctx=vm.createContext({window:{},navigator:{},localStorage:{getItem:()=>null},crypto:require('node:crypto').webcrypto});
vm.runInContext(read('static/vendor/markdown-it.min.js'),ctx);vm.runInContext(app,ctx);
const marks=[];
ctx.DOMPurify={sanitize(html,policy){
  assert.notEqual(policy.SAFE_FOR_XML,false);assert.ok(!policy.ALLOWED_TAGS.includes('svg'),'清洗策略禁止 SVG');marks.push(...html.matchAll(/data-(?:mermaid-src|tex)="(tailaimd\w+)"/g));
  return html.replace(/ data-(?:mermaid-src|tex)="[^"]*(?:--&gt;|&lt;)[^"]*"/g,'').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'');
}};
for(let turn=0;turn<2;turn++){
  const html=ctx.renderMarkdown(sample+'\n\n'+hostile,'turn'+turn);assert.match(html,/data-mermaid-src="graph TD\nA--&gt;B"/);assert.match(html,/data-tex="a &lt; b"/);assert.doesNotMatch(html,/<script|<img|<svg|href="javascript:|tailaimd/);
  const fileHtml=ctx.renderMarkdown(fileSample);assert.match(fileHtml,/class="md-file-chip file-badge"/);assert.doesNotMatch(fileHtml,/📄|<svg|data-file-kind="dir"/);
  const directoryHtml=ctx.renderMarkdown(directorySample);assert.match(directoryHtml,/class="md-file-chip file-badge" data-file-kind="dir"/);assert.doesNotMatch(directoryHtml,/📄|<svg/);
}
assert.equal(new Set(marks.map(match=>match[1])).size,4);
const launch='/tmp/idle-open-test/launch.cjs';
(async()=>{
  if(!fs.existsSync(launch)){console.log('Node VM 通过；本机无 Chromium 入口');return;}
  const browser=await require(launch)();try{
    const page=await browser.newPage();await page.setRequestInterception(true);
    page.on('request',request=>{
      const url=new URL(request.url()),name=url.pathname;
      if(name==='/')return request.respond({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><main></main>'});
      if(!name.startsWith('/static/vendor/'))return request.abort();
      return request.respond({contentType:name.endsWith('.js')?'application/javascript':name.endsWith('.css')?'text/css':'application/octet-stream',body:fs.readFileSync(path.join(root,name))});
    });
    await page.goto('http://localhost/');for(const file of ['markdown-it.min.js','purify.min.js'])await page.addScriptTag({url:'/static/vendor/'+file});
    await page.addScriptTag({content:app});await page.evaluate(({sample,hostile,fileSample,directorySample})=>{
      const check=(ok,label)=>{if(!ok)throw Error(label);},box=document.querySelector('main');
      const sections=[sample,'\\[a\n\n+b\\]','- 父\n  - 子\n\n    ```js\n    **代码**\n    ```\n\n    > 引用','**「待确认」**状态 中文**「重点」**继续 **结论：**开始 （**重点**） `**代码**`','|左|右|\n|:--|--:|\n|a<br />b|c|','> [!NOTE]\n> 说明','- [x] 完成',fileSample+' [会话](conversation://abc)',directorySample,'https://example.com/docs），继续','甲\n乙  \n丙',hostile];
      box.innerHTML=renderMarkdown(sections.join('\n\n'));const one=s=>box.querySelector(s);
      check(one('.mermaid-stage')?.dataset.mermaidSrc==='graph TD\nA-->B','图表源码');
      check([...box.querySelectorAll(':scope > div.math-tex.is-block')].map(n=>n.dataset.tex).join('|')==='a < b|a\n\n+b','独立公式');
      check(one('li li .code-card code')?.textContent==='**代码**'&&one('li li blockquote'),'嵌套列表');
      check([...box.querySelectorAll('strong')].map(n=>n.textContent).join('|')==='「待确认」|「重点」|结论：|重点'&&one('code.inline-code')?.textContent==='**代码**','加粗边界');
      check(one('th').style.textAlign==='left'&&one('th:last-child').style.textAlign==='right'&&one('td br'),'表格');
      check(one('.md-alert.is-note')&&one('.md-task-item input:checked:disabled'),'提示及任务');
      for(const separator of ['\n','\n\n']){
        const list=document.createElement('div');list.innerHTML=renderMarkdown('- [x] **完成**'+separator+'- [ ] 待办\n  - [X] 子任务');
        const tasks=[...list.querySelectorAll('li.md-task-item')];check(tasks.length===3,'任务项数量');
        tasks.forEach((item,index)=>{const input=item.querySelector(':scope > input, :scope > p > input'),span=input?.nextElementSibling;
          check(input?.type==='checkbox'&&input.disabled&&input.checked===(index!==1)&&span?.tagName==='SPAN'&&span.textContent===['完成','待办','子任务'][index]&&!span.querySelector('ul'),'任务项边界');});
        check(tasks[0].querySelector('span > strong')&&tasks[1].contains(tasks[2]),'任务项格式与嵌套');
      }
      check(one('[data-copy-path]')?.dataset.copyPath==='/tmp/a:2'&&one('a[href="conversation://abc"]'),'引用芯片');
      const fileChip=one('button.md-file-chip.file-badge'),directoryChip=one('button.md-file-chip.file-badge[data-file-kind="dir"]');
      check(fileChip?.dataset.copyPath==='/tmp/a:2'&&!fileChip.hasAttribute('data-file-kind')&&!fileChip.textContent.includes('📄'),'文件芯片无彩色 Emoji 与目录标注');
      check(directoryChip?.dataset.copyPath==='/data/apps/tail-ai-hub/backups/subagent-reap-20261210'&&!directoryChip.textContent.includes('📄'),'目录芯片类型标注');
      check(!one('svg'),'Markdown 输出禁止 SVG');
      const anchor=one('a[href="https://example.com/docs"]');check(anchor?.nextSibling?.textContent==='），继续','裸链接标点');
      check(box.innerHTML.includes('甲<br>乙<br>丙'),'精确换行');check(!one('script,img,svg,[onerror],[onload],[href^="javascript:"]'),'危险节点');
      const expected=document.createElement('div'),prose=document.createElement('div');let previous,text='';
      for(const chunk of ['头\n\n','$$a <',' b\n\n','+ c$$\n\n','```mermaid\ngraph TD\n','A-->B\n```\n\n','末']){
        text+=chunk;const parts=streamParts(text,'stream',previous);check(parts.stable===(previous?.stable||'')+parts.added,'流式前缀');
        expected.innerHTML=renderMarkdown(text,'stream');prose.innerHTML=parts.stable+parts.tail;check(prose.isEqualNode(expected),'流式 DOM：'+text);previous=parts;
      }
      renderDiagram(document.createElement('div'));enhanceRichContent(box);
    },{sample,hostile,fileSample,directorySample});await page.waitForSelector('.mermaid-stage svg',{timeout:15000});await page.waitForSelector('.math-tex .katex',{timeout:15000});
    console.log('Node VM 与真实 Chromium：本地清洗、富内容、流式 DOM 通过');
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
// 真实 Chromium + 真实 DOMPurify：外链新标签页属性保留与恶意协议拦截回归。
(async()=>{
  const { withBrowserSession } = require('./helpers/browser_fixture.cjs');
  const chromium = [
    process.env.CHROMIUM_BIN,
    process.env.TAILAI_CHROMIUM,
    '/data/apps/crewdeck-hub/home/.cache/ms-playwright/chromium-1259/chrome-linux-arm64/chrome',  // privacy-audit: ignore
    '/tmp/chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].find(file => file && fs.existsSync(file));
  if (!chromium) { console.log('真实 Chromium 不存在，跳过 DOMPurify 外链属性回归'); return; }
  const page = '<!doctype html><meta charset="utf-8"><script src="/static/vendor/markdown-it.min.js"></script><script src="/static/vendor/purify.min.js"></script><script src="/runtime.js"></script><main></main>';
  await withBrowserSession({ chromium, runtime: app, page, waitFor: "typeof renderMarkdown === 'function'" }, async session => {
    const result = await session.evaluate(`(() => {
      const parse = html => { const div = document.createElement('div'); div.innerHTML = html; return div; };
      const linkHtml = renderMarkdown('- 登录链接 https://github.com/login/device\\n- [GitHub](https://github.com/login/device)');
      const linkDiv = parse(linkHtml);
      const anchors = [...linkDiv.querySelectorAll('a')].map(a => ({ href: a.getAttribute('href'), target: a.getAttribute('target'), rel: a.getAttribute('rel') }));
      const badHtml = renderMarkdown('[坏](javascript:alert(1))');
      const badDiv = parse(badHtml);
      const badHrefs = [...badDiv.querySelectorAll('[href]')].map(el => el.getAttribute('href'));
      const taskHtml = renderMarkdown('- [x] 完成\\n\\n![图](https://example.com/pic.png)');
      const taskDiv = parse(taskHtml);
      const input = taskDiv.querySelector('input[type="checkbox"]');
      const img = taskDiv.querySelector('img');
      return {
        linkHtml, anchors, badHtml, badHrefs, taskHtml,
        input: input ? { type: input.type, disabled: input.disabled, checked: input.checked } : null,
        img: img ? { loading: img.getAttribute('loading'), decoding: img.getAttribute('decoding') } : null
      };
    })()`);
    assert.equal(result.anchors.length, 2, '两个外链都应渲染为 <a>');
    for (const anchor of result.anchors) {
      assert.equal(anchor.href, 'https://github.com/login/device');
      assert.equal(anchor.target, '_blank');
      assert.equal(anchor.rel, 'noopener noreferrer');
    }
    assert.ok(!/href\s*=\s*["']?\s*javascript:/i.test(result.badHtml), 'javascript: 链接不得输出 href');
    assert.ok(result.badHrefs.every(href => !/^\s*javascript:/i.test(href || '')), 'javascript: 链接不得保留 href');
    assert.deepEqual(result.input, { type: 'checkbox', disabled: true, checked: true }, '任务列表复选框属性应保留');
    assert.deepEqual(result.img, { loading: 'lazy', decoding: 'async' }, '图片 loading/decoding 属性应保留');
    console.log('真实 Chromium + DOMPurify：外链 target/rel、恶意协议拦截、任务/图片属性通过');
  });
})().catch(error=>{console.error(error);process.exitCode=1;});
