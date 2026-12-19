'use strict';
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {once} = require('node:events');
const {setTimeout: wait} = require('node:timers/promises');

const staticRoot = path.resolve(__dirname, '../static');
const srcDir = path.join(staticRoot, 'src');
const {FRONTEND_MODULES} = require('../scripts/build_app_js.mjs');
// 与正式构建使用同一模块清单、包裹和拼接方式；仅不执行构建瘦身与产物发布。
const frontendSource = "(() => {\n  'use strict';\n" + FRONTEND_MODULES
  .map(name => fsSync.readFileSync(path.join(srcDir, name), 'utf8')).join('') + '})();\n';
const bin = process.env.CHROMIUM_BIN || '/tmp/chromium';
const tid = 'aabbccddeeff', mid = 12;
const holderTitle = '队列持有对话';
const holderLabel = `「${holderTitle}」子代理3`;
const legacyHolder = 'sa_legacy_holder', overlap = 'src/queue.js';
const routing = `主力槽｜排队等锁：等待 ${legacyHolder} 释放（${overlap}）`;
const thread = {id: tid, title: '子代理排队专项', running: true, last_status: 'running', preferred_engine: 'codex',
  preferred_model: 'test-model', workspace_dir: '/test/work', created_at: Date.now()/1000, updated_at: Date.now()/1000};
const queued = {id: 'sa_waiting', depth: 1, status: 'running', harness: 'codex', harness_name: 'Codex',
  model: 'test-model', permission_mode: 'auto', routing_reason: routing, duration_ms: 2400, tool_count: 0,
  lock_wait: {holders: [{label: holderLabel, thread_title: holderTitle, subagent_index: 3,
    overlap_paths: [overlap, 'static/src/90_events_init.js']}]},
  task: '核对队列等待状态', child_count: 0, allowed_paths: [overlap]};
const messages = [{id: 10, role: 'assistant', status: 'done', content: '历史阅读内容\n\n'.repeat(80) + '上轮输出。', engine: 'codex'},
  {id: 11, role: 'user', content: '请核对等待期进度。'},
  {id: mid, role: 'assistant', status: 'streaming', engine: 'codex', model: 'test-model',
    content: '当前任务正在进行。', subagent_runs: [queued]}].map(msg => ({...msg, created_at: Date.now()/1000 - 2}));
const detail = {thread, messages};
const bootstrap = {threads: [thread], thread_history_enabled: true, workspaces: [{path: '/test/work', name: '测试'}],
  engines: [{id: 'codex', name: 'Codex', models: ['test-model'], default_model: 'test-model'}], exits: [], context_windows: {}};
const viewports = [[1440,900,false], [1024,768,true], [820,1180,true], [390,844,true], [320,640,true]];
const cssType = {'.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png'};

async function until(probe, label, timeout=6000) {
  for (const end=performance.now()+timeout; performance.now()<end;) {
    const found=await probe();
    if (found) return found;
    await wait(40);
  }
  throw new Error('等待超时：'+label);
}

function frame(opcode, payload) {
  const len=payload.length;
  assert.ok(len<65536);
  return Buffer.concat([Buffer.from(len<126 ? [128|opcode,len] : [128|opcode,126,len>>8,len&255]),payload]);
}
const send = (socket, msg) => socket.write(frame(1, Buffer.from(JSON.stringify(msg))));
const closeFrame = code => frame(8, Buffer.from([code>>8,code&255]));

async function main() {
  let connections=[], browser, cdp, browserError;
  const sockets=new Set();
  const server=http.createServer(async (req,res) => {
    const url=new URL(req.url,'http://localhost'), pathname=url.pathname;
    const json = data => res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(data));
    if (pathname==='/fixture-storage') return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end('<title>主题设置</title>');
    if (pathname==='/api/bootstrap') return json(bootstrap);
    if (pathname==='/api/auth/status') return json({unlocked:true,authenticated:true,auth_enabled:false});
    if (pathname===`/api/threads/${tid}`) return json(detail);
    if (pathname===`/api/subagents/runs/${queued.id}`) return json({run:{...queued, ancestors:[queued], children:[]}});
    if (pathname.startsWith('/api/')) return json({});
    const asset=pathname==='/' ? '/index.html' : pathname.startsWith('/static/') ? pathname.slice('/static/'.length) : '';
    if (asset) {
      try {
        const file=path.join(staticRoot,asset), bytes=asset==='app.js'?Buffer.from(frontendSource):await fs.readFile(file);
        return res.writeHead(200,{'Content-Type':cssType[path.extname(file)] || 'application/octet-stream'}).end(bytes);
      } catch {}
    }
    res.writeHead(404).end();
  });
  server.on('upgrade',(req,socket) => {
    const pathname=new URL(req.url,'http://localhost').pathname;
    if (!['/ws/events',`/ws/threads/${tid}`].includes(pathname)) return socket.destroy();
    const key=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sockets.add(socket);
    socket.on('error',()=>socket.destroy()).on('close',()=>sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+key+'\r\n\r\n');
    // 测试端只发送快照、心跳和关闭帧；客户端关闭时回送关闭帧。
    socket.on('data',data=>{if ((data[0]&15)===8 && !socket.writableEnded) socket.end(closeFrame(1000));});
    if (pathname==='/ws/events') return send(socket,{type:'events_snapshot',threads:[thread],context_windows:{}});
    connections.push({socket, at:performance.now()});
    send(socket,{type:'snapshot',...detail});
  });

  const profile=await fs.mkdtemp(path.join(os.tmpdir(),'tailai-lockws-ui-'));
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    browser=spawn(bin,['--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage',
      '--disable-background-networking','--no-first-run','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
    browser.on('error',error=>{browserError=error;});
    const exited=new Promise(resolve=>browser.once('close',resolve));
    const [port,devtoolsPath]=await until(async ()=>{
      if (browserError) throw browserError;
      if (browser.exitCode!==null) throw new Error('Chromium 提前退出：'+browser.exitCode);
      const value=await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8').catch(()=>null);
      return value?.trim().split('\n');
    },'Chromium 调试端口',10000);
    cdp=new WebSocket(`ws://127.0.0.1:${port}${devtoolsPath}`);
    await once(cdp,'open');
    let id=0;
    const pending=new Map();
    cdp.addEventListener('message',({data})=>{
      const message=JSON.parse(data);
      pending.get(message.id)?.(message);
    });
    function dev(method, params={}, sessionId) {
      return new Promise((resolve,reject)=>{
        const seq=++id;
        const timer=setTimeout(()=>{pending.delete(seq);reject(new Error('调试命令超时：'+method));},8000);
        pending.set(seq, response=>{
          clearTimeout(timer);pending.delete(seq);
          if (response.error) reject(new Error(method+': '+response.error.message));
          else resolve(response.result);
        });
        cdp.send(JSON.stringify({id:seq,method,params,sessionId}));
      });
    }

    const origin=`http://127.0.0.1:${server.address().port}`;
    for (const [width,height,touch] of viewports) for (const theme of ['light','dark']) {
      connections=[];
      detail.messages.at(-1).subagent_runs=[queued];
      const label=`${width}×${height} ${theme==='light'?'浅色':'深色'}`;
      const {browserContextId}=await dev('Target.createBrowserContext');
      const {targetId}=await dev('Target.createTarget',{url:'about:blank',browserContextId});
      const {sessionId}=await dev('Target.attachToTarget',{targetId,flatten:true});
      const session=(method,params)=>dev(method,params,sessionId);
      const evaluate=async (expression)=>{
        const result=await session('Runtime.evaluate',{expression,returnByValue:true});
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        return result.result.value;
      };
      try {
        await session('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:touch?2:1,mobile:touch});
        await session('Emulation.setTouchEmulationEnabled',{enabled:touch,maxTouchPoints:5});
        await session('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
        await session('Page.navigate',{url:origin+'/fixture-storage'});
        await until(()=>evaluate("location.pathname==='/fixture-storage' && document.readyState==='complete'"),'主题设置同源页面');
        await evaluate(`localStorage.setItem('tailai_theme',${JSON.stringify(theme)});localStorage.setItem('tailai:onboarding:v1',JSON.stringify({status:'skipped'}));`);
        await session('Page.navigate',{url:origin+'/#thread='+tid});
        const card='#chatStream .subagent-card[data-subagent-id="sa_waiting"]';
        const expr=selector=>`document.querySelector(${JSON.stringify(selector)})`;
        const foot=expr(card+' .subagent-card-foot');
        await until(()=>evaluate(`${foot}?.textContent.includes('2.4 秒')`),'首次打开会话的排队卡片');
        await until(()=>evaluate("document.querySelector('#onboardingOverlay')?.hidden===true"),'首次引导未遮挡验收页面');
        assert.deepEqual(await evaluate('[innerWidth,innerHeight,document.documentElement.dataset.theme,navigator.maxTouchPoints>0]'),[width,height,theme,touch]);
        assert.equal(await evaluate(`${expr(card)}.dataset.status`),'queued');
        const queueHint=await evaluate(`(() => {const node=${expr(card+' .subagent-queue-hint')};return {text:node?.textContent,title:node?.title};})()`);
        assert.deepEqual(queueHint,{text:`等待 ${holderLabel} 释放`,title:`持锁对话：${holderTitle}\n重叠路径：${overlap}、static/src/90_events_init.js`});
        assert.doesNotMatch(queueHint.text,/sa_|src\/|static\//,'卡片等锁主文案不得泄露裸 ID 或路径');

        async function noOverflow(selectors) {
          const measured=await evaluate(`(${JSON.stringify(selectors)}).map(s=>{
            const el=document.querySelector(s);return [s,el?.scrollWidth,el?.clientWidth,document.querySelectorAll('#chatStream .subagent-card').length,document.querySelector('#chatStream')?.textContent.slice(0,80),document.querySelector('#chatStream .subagent-card')?.outerHTML.slice(0,500)];
          })`);
          for (const [selector,scroll,client,count,text,html] of measured) {
            if (!(client>0)) throw new Error(`缺失或隐藏 ${selector}；测量值 ${scroll}/${client}；主卡片数=${count}；文本=${text}；HTML=${html}`);
            assert.ok(scroll<=client,`${selector} 横向溢出：${scroll}/${client}`);
          }
        }
        async function click(selector, scroll=false) {
          const node=expr(selector);
          if (scroll) await evaluate(`${node}.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});`);
          if (scroll) await evaluate(`(() => {const node=${node},sc=document.querySelector('#chatScroll'),r=node.getBoundingClientRect(),sr=sc.getBoundingClientRect();
            if (r.top<sr.top+24||r.bottom>sr.bottom-24) sc.scrollTop+=r.top-sr.top-80;})()`);
          const point=await until(()=>evaluate(`(()=>{
            const node=${node}, b=node?.getBoundingClientRect();
            if (!b||b.width<=0||b.height<=0) return null;
            for (const fy of [0.1,0.25,0.5,0.75]) {
              const x=b.x+b.width/2, y=b.y+b.height*fy;
              if (x<0||x>=innerWidth||y<0||y>=innerHeight||!node.contains(document.elementFromPoint(x,y))) continue;
              return {x,y};
            }
            return null;
          })()`),`点击区无遮挡 ${selector}`);
          if (touch) {
            await session('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
            await session('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
          } else {
            await session('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});
            await session('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1});
          }
        }
        const surfaces=['html','body','#mainStage','#chatScroll','#chatStream',card,card+' .subagent-card-foot','.composer-island'];
        await noOverflow(surfaces);
        const font=await evaluate("parseFloat(getComputedStyle(document.querySelector('#promptInput')).fontSize)");
        assert.ok(font>=(touch?16:15),`输入框字号：${font}px`);
        const heartbeat = (socket, run, extra={}) => send(socket,{type:'turn_heartbeat',thread_id:tid,subagent_runs:[run],...extra});
        await click(card,true);
        await until(()=>evaluate("document.querySelector('.subagent-meta-status')?.dataset.status==='queued'"),'抽屉首次渲染排队状态');
        assert.equal(await evaluate("document.querySelector('.subagent-meta-status').textContent"),'排队等锁');
        const queueMeta=await evaluate(`(() => {
          const row=[...document.querySelectorAll('.subagent-meta > div')].find(node=>node.querySelector('dt')?.textContent==='排队等锁');
          const route=[...document.querySelectorAll('.subagent-meta > div')].find(node=>node.querySelector('dt')?.textContent==='路由策略');
          return {text:row?.querySelector('dd')?.textContent,title:row?.querySelector('dd')?.title,route:route?.querySelector('dd')?.textContent};
        })()`);
        assert.deepEqual(queueMeta,{text:`等待 ${holderLabel} 释放`,title:`持锁对话：${holderTitle}\n重叠路径：${overlap}、static/src/90_events_init.js`,route:'主力槽'});
        assert.doesNotMatch(queueMeta.text,/sa_|src\/|static\//,'抽屉等锁主文案不得泄露裸 ID 或路径');
        await noOverflow(['#subagentPane','#subagentBody','.subagent-meta']);
        await click('#subagentClose');
        await until(()=>evaluate("document.querySelector('#subagentPane').hidden"),'关闭抽屉');
        // 点击反馈会临时替换 opener；静态 WS 夹具需主动推送一帧，复现运行中会话的下一次心跳恢复。
        heartbeat(connections[0].socket,{...queued,duration_ms:2500});
        await until(()=>evaluate(`!!document.querySelector(${JSON.stringify(card+' .subagent-card-foot')})`),'心跳后主卡片恢复');
        await noOverflow(surfaces);

        assert.equal(connections.length,1);
        await evaluate(`(() => {
          const sc=document.querySelector('#chatScroll'),card=document.querySelector('[data-msg-id="10"]');
          sc.scrollTop=Math.max(0,sc.scrollTop+card.getBoundingClientRect().top-sc.getBoundingClientRect().top-12);
          sc.dispatchEvent(new Event('scroll'));
        })()`);
        await until(()=>evaluate("!document.querySelector('#backBottom').hidden"),'手动上滑后退出跟随');
        const readingBefore=await evaluate(`(() => {const sc=document.querySelector('#chatScroll'),card=document.querySelector('[data-msg-id="10"]');
          return {scrollTop:sc.scrollTop,anchorTop:card.getBoundingClientRect().top};})()`);
        const readingSamples=[];
        for (let i=1;i<=3;i++) {
          const seconds=(3+i*0.5).toFixed(1);
          heartbeat(connections[0].socket,{...queued,duration_ms:Number(seconds)*1000,activity_text:'排队心跳 '+i});
          await until(()=>evaluate(`${foot}?.textContent.includes(${JSON.stringify(seconds+' 秒')})`),'阅读态心跳 '+i);
          readingSamples.push(await evaluate(`(() => {const sc=document.querySelector('#chatScroll'),card=document.querySelector('[data-msg-id="10"]');
            return {scrollTop:sc.scrollTop,anchorTop:card.getBoundingClientRect().top,followButtonHidden:document.querySelector('#backBottom').hidden};})()`));
        }
        assert.ok(readingSamples.every(sample=>sample.scrollTop>=readingBefore.scrollTop-1),'子代理心跳把上滑阅读视口拉回底部');
        assert.ok(readingSamples.every(sample=>Math.abs(sample.anchorTop-readingBefore.anchorTop)<=1),'子代理心跳导致阅读锚点跳动');
        assert.ok(readingSamples.every(sample=>sample.followButtonHidden===false),'子代理心跳误恢复跟随');
        heartbeat(connections[0].socket,{...queued,duration_ms:4400});
        await until(()=>evaluate(`${foot}?.textContent.includes('4.4 秒')`),'无消息编号的心跳推进排队秒表');
        const socket=connections[0].socket, redirectAt=performance.now();
        // 新槽快照代表服务端当前进度，不能仍发送建连时的 2.4 秒旧值。
        detail.messages.at(-1).subagent_runs=[{...queued,duration_ms:4400}];
        send(socket,{type:'slot_redirect',thread_id:tid,slot:'green'});
        socket.end(closeFrame(4012));
        const second=await until(()=>connections[1],'收到跨槽通知立即重连');
        assert.ok(second.at-redirectAt<800,`跨槽通知重连耗时 ${second.at-redirectAt} ms`);
        await until(()=>evaluate(`${foot}?.textContent.includes('4.4 秒')`),'新槽快照接管详情');
        const delays=[];
        for (const [i,code] of [4012,1012].entries()) {
          const t=performance.now();
          connections[i+1].socket.end(closeFrame(code));
          const next=await until(()=>connections[i+2],`关闭码 ${code} 快速重连`);
          const elapsed=next.at-t;
          assert.ok(elapsed>=100&&elapsed<800,`关闭码 ${code} 应按 120ms 重连，实测 ${elapsed}ms`);
          delays.push(Math.round(elapsed));
        }
        const active={...queued,lock_wait:null,routing_reason:'主力槽｜等锁 2s 后执行',duration_ms:6400};
        heartbeat(connections[3].socket,active,{message_id:99999});
        await until(()=>evaluate(`${expr(card)}?.dataset.status==='running' && ${foot}?.textContent.includes('6.4 秒')`),'旧编号心跳切回运行态');
        heartbeat(connections[3].socket,{...active,duration_ms:8400},{message_id:mid});
        await until(()=>evaluate(`${foot}?.textContent.includes('8.4 秒')`),'运行中的工具计时继续跳动');
        assert.equal(connections.length,4,'旧连接关闭不得触发多余重连');
        await noOverflow(surfaces);
        console.log(`${label}：通过；字号 ${font}px，横向溢出 0px，即时重连 ${Math.round(second.at-redirectAt)}ms，4012/1012 ${delays.join('/')}ms`);
      } catch (error) {
        const diagnostics=await session('Runtime.evaluate',{expression:`({text:document.querySelector('#chatStream')?.textContent.slice(-500),cards:[...document.querySelectorAll('#chatStream .subagent-card')].map(node=>node.outerHTML.slice(0,200)),stream:document.querySelector('#chatStream')?.lastElementChild?.className,pane:document.querySelector('#subagentPane')?.hidden})`,returnByValue:true}).then(result=>result.result.value).catch(()=>null);
        throw new Error(`${label}：${error.message}\n${JSON.stringify(diagnostics)}`,{cause:error});
      } finally {
        await dev('Target.disposeBrowserContext',{browserContextId});
      }
    }
    cdp.close();
    browser.kill();
    await exited;
    console.log('Chromium 排队与跨槽重连 10/10 通过');
  } finally {
    if (cdp?.readyState===WebSocket.OPEN) cdp.close();
    if (browser?.pid && browser.exitCode===null && browser.signalCode===null) {
      const stopped=once(browser,'close');
      browser.kill();
      await stopped;
    }
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve=>server.close(resolve));
    await fs.rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
}

main().catch(error=>{console.error(error);process.exitCode=1;});
