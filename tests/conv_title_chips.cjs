'use strict';
const fs=require('node:fs'),http=require('node:http'),os=require('node:os'),path=require('node:path'),{spawn}=require('node:child_process');
const read=name=>fs.readFileSync(path.join(__dirname,'../static',name),'utf8');
async function scenario(){
  const check=(value,label)=>{if(!value)throw Error(label);};
  const tid='aabbcc001122',uuid='ABCD1234-1234-4321-ABCD-1234567890AB',pc='pc:desk:codex:local.1',unknown='deadbeef0000',remote='1234567890ab';
  state.threads=[{id:tid,title:'云端标题',preferred_engine:'codex',updated_at:1700000000,last_preview:'末条摘要',engine_sessions:{codex:{session_id:uuid}}}];
  state.pcSessions=[{id:pc,title:'本机标题',engine:'agy',source_updated_at:1700000000}];
  const calls=[],jumps=[];let unavailable=false;
  closeSheet=()=>jumps.push('sheet');closeBranch=()=>jumps.push('branch');renderThreads=()=>jumps.push(state.sideScope);
  jumpHistory=id=>jumps.push('history:'+id);
  selectThread=(id,focus)=>jumps.push(`cloud:${id}:${focus}`);selectPcSession=(id,focus)=>jumps.push(`pc:${id}:${focus}`);
  apiFetch=async(url,opts)=>{check(url==='/api/history/resolve'&&opts.silent,'静默解析');calls.push(JSON.parse(opts.body).ids);if(unavailable)throw Object.assign(Error('404'),{status:404});return {items:{[remote]:{kind:'cloud',id:remote,title:'远端标题'}}};};
  showToast=()=>{throw Error('不应弹出提示');};bindEvents();
  const root=document.createElement('article');document.querySelector('#chatStream').append(root);
  root.innerHTML=`<div class="md-prose">${tid} <code>${tid.toUpperCase()}</code> ${uuid.toLowerCase()} ${pc} ${remote} ${unknown} ${unknown} <a class="md-file-chip" href="conversation://${uuid}"><code>${uuid.slice(0,8)}</code></a><pre><code>${tid}\n${uuid}</code></pre><a href="#">${tid}</a><button>${tid}</button><span class="math-tex">${tid}</span><span class="mermaid-card">${tid}</span></div>`;
  convRoots.add(root);await flushConversationRefs();const all=()=>[...root.querySelectorAll('.conversation-chip')];
  check(all().length===6&&all().map(link=>link.textContent).join('|')==='云端标题|云端标题|云端标题|本机标题|远端标题|云端标题','正面标题与受保护节点');
  check(root.querySelector('pre code').textContent===tid+'\n'+uuid&&!root.querySelector('pre a,button a,.math-tex a,.mermaid-card a,a a'),'排除区域');
  check(root.textContent.includes(unknown+' '+unknown),'未命中保留原文');
  check([uuid.toLowerCase(),tid,'云端标题','云端对话','codex','2023','末条摘要'].every(word=>all()[2].title.toLowerCase().includes(word)),'完整悬停信息');
  check(all()[3].title.includes('本机会话')&&all()[5].getAttribute('href')==='conversation://'+tid,'本机类型与原生跳转');
  const chip=all()[1];check(!chip.closest('code'),'完整行内 ID 不保留 code 外层');
  state.threadHistoryEnabled=true;all()[5].setAttribute('href','conversation://'+tid.toUpperCase());all()[5].click();all()[3].click();
  state.threadHistoryEnabled=false;all()[0].click();
  check(jumps.join('|')===`history:${tid}|sheet|branch|pc|pc:${pc}:true|sheet|branch|cloud|cloud:${tid}:true`,'云端历史、本机与普通云端点击委托');
  convRoots.add(root);await flushConversationRefs();check(calls.length===1&&calls[0].join('|')===remote+'|'+unknown&&all().length===6,'合并去重与负缓存');
  unavailable=true;root.firstChild.append(' feedface0001 '+tid);convRoots.add(root);await flushConversationRefs();
  root.firstChild.append(' feedface0002 '+pc);convRoots.add(root);await flushConversationRefs();
  check(calls.length===2&&all().length===8&&root.textContent.includes('feedface0002'),'404 冷却期间仍命中内存');

  // 10. 反引号会话链接只允许整体升格，混合代码与路径/哈希边界绝不局部劈裂
  const inlineHost=document.createElement('div'),inlineCode=document.createElement('code');
  inlineCode.textContent=`[自定义会话名](conversation://${tid})`;inlineHost.append(inlineCode);root.firstChild.append(inlineHost);
  convRoots.add(root);await flushConversationRefs();
  const promoted=inlineHost.querySelector('.conversation-chip');
  check(promoted&&promoted.textContent==='自定义会话名'&&!promoted.closest('code')&&inlineHost.childNodes.length===1&&inlineHost.textContent==='自定义会话名','反引号会话链接整体升格且无语法残片');

  const missingHost=document.createElement('div'),missingCode=document.createElement('code');
  const missingMarkdown=`[未命中会话](conversation://${unknown})`;
  missingCode.textContent=missingMarkdown;missingHost.append(missingCode);root.firstChild.append(missingHost);
  convRoots.add(root);await flushConversationRefs();
  check(missingHost.firstChild===missingCode&&missingCode.textContent===missingMarkdown&&!missingHost.querySelector('.conversation-chip'),'未命中反引号会话链接完整保留代码');

  const codeHost=document.createElement('div'),codeSamples=[`curl http://127.0.0.1/${tid}`,`prefix  ${tid}  suffix`,'prefix  suffix'];
  for(const sample of codeSamples){const code=document.createElement('code');code.textContent=sample;codeHost.append(code);}
  const multiCode=document.createElement('code'),multiText=`prefix ${tid} suffix`;
  multiCode.append(document.createTextNode('prefix '),document.createTextNode(tid),document.createTextNode(' suffix'));codeHost.append(multiCode);root.firstChild.append(codeHost);
  convRoots.add(root);await flushConversationRefs();
  check(codeHost.children.length===4&&[...codeHost.children].every((code,index)=>code.tagName==='CODE'&&!code.querySelector('.conversation-chip')&&code.textContent===(index<3?codeSamples[index]:multiText)),'混合代码与多子节点代码保持原样');

  convRetryAt=0;unavailable=false;
  const boundaryRemote='feedface0003',callsBeforeBoundary=calls.length,boundaryHost=document.createElement('div');
  const boundaryText=`/tmp/${boundaryRemote} conversation://${boundaryRemote} conversation:// commit  ${boundaryRemote}`;
  boundaryHost.textContent=boundaryText;root.firstChild.append(boundaryHost);convRoots.add(root);await flushConversationRefs();
  check(!boundaryHost.querySelector('.conversation-chip'),'路径协议与提交哈希边界不生成芯片');
  check(boundaryHost.textContent===boundaryText,'路径协议与提交哈希边界保留原文');
  check(calls.slice(callsBeforeBoundary).every(ids=>!ids.includes(boundaryRemote)),'路径协议与提交哈希边界不请求远端');
}
const script=read('app.js').replace('  init();',`(${scenario.toString()})().then(()=>report('通过'),error=>report(error.stack));`);
const report=`<script>function report(result){fetch('/result',{method:'POST',body:result})}window.onerror=(message)=>report(String(message));</script>`;
const page=read('index.html').replace('<head>','<head>'+report);
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'convref-browser-'));let browser,timer,done=false;
const server=http.createServer((req,res)=>{
  if(req.url==='/result'){let body='';req.on('data',data=>body+=data);req.on('end',()=>{res.end();finish(body);});return;}
  if(req.url==='/'){res.setHeader('content-type','text/html; charset=utf-8');res.end(page);return;}
  if(req.url.startsWith('/static/app.js?')){res.setHeader('content-type','application/javascript');res.end(script);return;}res.writeHead(404).end();
});
function finish(result){if(done)return;done=true;clearTimeout(timer);console.log(result);process.exitCode=result==='通过'?0:1;browser?.kill();server.close();server.closeAllConnections();}
server.listen(0,'127.0.0.1',()=>{
  const binary=process.env.CHROMIUM_BIN||(['/usr/bin/chromium','/usr/bin/chromium-browser','/tmp/chromium'].find(fs.existsSync))||'chromium';
  browser=spawn(binary,['--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking','--user-data-dir='+profile,`http://127.0.0.1:${server.address().port}/`],{stdio:'ignore'});
  browser.on('error',err=>finish(err.message));browser.on('exit',code=>finish('浏览器提前退出：'+code));timer=setTimeout(()=>finish('浏览器测试超时'),15000);
});
process.on('exit',()=>fs.rmSync(profile,{recursive:true,force:true,maxRetries:3}));
