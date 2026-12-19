'use strict';
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: pause} = require('node:timers/promises');

const staticDir = path.resolve(__dirname, '../static');
const thread = {id:'aabbccddeeff', title:'子代理失败原因', preferred_engine:'codex', workspace_dir:'/test/work'};
const lockDetail = '等待工作区写锁超时，持锁子代理 sa_holder，冲突路径：src/' + 'long_component_'.repeat(8) + 'view.js';
const childDetail = 'Permission denied: /workspace/private/report.txt';
const samples = [
  ['timeout', '子任务超时', '失败 · 执行超时', false],
  ['lock', lockDetail, '失败 · 等锁超时', true],
  ['client', '原生客户端执行失败，退出码 1', '失败 · 客户端异常', true],
  ['custom', '模型接口返回异常负载', '失败', true],
  ['done', '', '已完成', false],
  ['empty', '', '失败', false],
];
function makeRun(id, error_text) {
  return {id:'sa_'+id, depth:1, status:'error', harness:'codex', model:'test-model', permission_mode:'auto',
    task:'核对子任务的执行结果', duration_ms:1200, tool_count:1, error_text};
}
const runs = samples.map(([id, error]) => makeRun(id,error));
Object.assign(runs[4], {status:'done', round_index:2});
runs[1].child_count = 1;
const child = {...makeRun('child',childDetail), parent_run_id:runs[1].id, depth:2};
const detail = {...runs[1], children:[child], ancestors:[{id:runs[1].id,depth:1}]};
const messages = [{id:12, role:'assistant', engine:'codex', status:'done', content:'本轮执行结果', subagent_runs:runs}];
const bootstrap = {threads:[thread], thread_history_enabled:true, workspaces:[{path:'/test/work',name:'测试'}],
  engines:[{id:'codex',name:'Codex',models:['test-model'],default_model:'test-model'}], exits:[], context_windows:{}};
const viewports = [[1440,900], [1024,768], [820,1180], [390,844], [320,640]];

function fixtureServer() {
  const types = {'.js':'application/javascript', '.css':'text/css', '.html':'text/html; charset=utf-8',
    '.woff2':'font/woff2', '.svg':'image/svg+xml', '.png':'image/png', '.webmanifest':'application/manifest+json'};
  const sockets = new Set();
  const server = http.createServer(async (req,res) => {
    const {pathname} = new URL(req.url,'http://localhost');
    const json = data => res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(data));
    if (pathname === '/api/bootstrap') return json(bootstrap);
    if (pathname === '/api/threads/'+thread.id) return json({thread,messages});
    if (pathname === '/api/subagents/runs/'+detail.id) return json({run:detail});
    if (pathname.startsWith('/api/')) return json({});
    const file = path.resolve(staticDir, pathname === '/' ? 'index.html' : pathname.replace(/^\/(static\/)?/,''));
    if (!file.startsWith(staticDir+path.sep)) return res.writeHead(404).end();
    try {
      const bytes = await fs.readFile(file);
      res.writeHead(200,{'Content-Type':types[path.extname(file)] || 'application/octet-stream'}).end(bytes);
    } catch { res.writeHead(404).end(); }
  });
  // 已结束的任务使用会话快照，事件和会话连接在测试期间保持空闲。
  server.on('upgrade',(req,socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
    sockets.add(socket);
    socket.on('close',()=>sockets.delete(socket)).on('error',()=>socket.destroy());
    socket.on('data',bytes=>{ if ((bytes[0]&15) === 8) socket.end(Buffer.from([136,0])); });
  });
  return {server,close() {
    for (const socket of sockets) socket.destroy();
    server.close();
    server.closeAllConnections();
  }};
}

function connect(browser) {
  let sequence = 0, partial = '';
  const pending = new Map();
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const frames = (partial+chunk).split('\0');
    partial = frames.pop();
    for (const frame of frames) {
      const msg = JSON.parse(frame);
      pending.get(msg.id)?.(msg);
    }
  });
  return (method,params={},sessionId) => new Promise((resolve,reject) => {
    const id = ++sequence;
    const timer = setTimeout(()=>{pending.delete(id); reject(Error('调试命令超时 '+method));},8000);
    pending.set(id, msg => {
      clearTimeout(timer);
      pending.delete(id);
      if (msg.error) reject(Error(method+' '+msg.error.message));
      else resolve(msg.result);
    });
    browser.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
  });
}

// 所有几何数据均取自浏览器的实际排版，逐张检查主会话及抽屉中的卡片。
function auditLayout(drawerOpen) {
  const selectors = ['html','body','#chatStream','.subagent-card','.subagent-card-head','.subagent-error-hint'];
  if (drawerOpen) selectors.push('#subagentPane','#subagentBody','.subagent-meta');
  for (const selector of selectors) {
    const nodes = document.querySelectorAll(selector);
    if (!nodes.length) throw Error('缺少布局检查项 '+selector);
    for (const node of nodes) {
      if (!node.clientWidth || node.scrollWidth > node.clientWidth)
        throw Error(selector+' 横向溢出或不可见 '+node.scrollWidth+'/'+node.clientWidth);
    }
  }
  for (const card of document.querySelectorAll('.subagent-card')) {
    const outer = card.getBoundingClientRect();
    if (outer.left < -0.5 || outer.right > innerWidth+0.5) throw Error('卡片超出视口 '+card.dataset.subagentId);
    let bottom = outer.top;
    for (const selector of ['.subagent-card-head','.subagent-preview','.subagent-error-hint','.subagent-card-foot']) {
      const node = card.querySelector(selector);
      if (!node && selector === '.subagent-error-hint') continue;
      const box = node.getBoundingClientRect();
      if (!box.height || box.top < bottom-0.5 || box.bottom > outer.bottom+0.5 ||
          box.left < outer.left-0.5 || box.right > outer.right+0.5)
        throw Error(card.dataset.subagentId+' '+selector+' 重叠或越界');
      bottom = box.bottom;
      if (selector === '.subagent-error-hint') {
        const style = getComputedStyle(node);
        const height = box.height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
          - parseFloat(style.borderTopWidth) - parseFloat(style.borderBottomWidth);
        if (style.webkitLineClamp !== '2' || height > 2*parseFloat(style.lineHeight)+0.5)
          throw Error('错误摘要超过两行 '+card.dataset.subagentId);
      }
    }
    const badge = card.querySelector('.run-status'), rect = badge.getBoundingClientRect();
    if (!rect.width || rect.left < outer.left || rect.right > outer.right || badge.scrollWidth > badge.clientWidth)
      throw Error('状态徽章越界 '+card.dataset.subagentId);
  }
}

function inspectCards(selector) {
  return Array.from(document.querySelectorAll(selector), card => {
    const badge = card.querySelector('.run-status');
    return {id:card.dataset.subagentId, badge:badge.textContent, title:badge.title,
      hints:Array.from(card.querySelectorAll('.subagent-error-hint'),hint=>hint.textContent),
      tags:Array.from(card.querySelectorAll('.run-tag'),tag=>tag.textContent)};
  });
}

async function verify(browser, origin) {
  const call = connect(browser);
  const {targetId} = await call('Target.createTarget',{url:'about:blank'});
  const {sessionId} = await call('Target.attachToTarget',{targetId,flatten:true});
  const dev = (method,params) => call(method,params,sessionId);
  async function evaluate(expression) {
    const {result,exceptionDetails} = await dev('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }
  async function until(expression,label) {
    for (const untilTime=Date.now()+6000; Date.now()<untilTime; await pause(40)) {
      const value = await evaluate(expression);
      if (value) return value;
    }
    throw Error('等待超时 '+label);
  }
  await dev('Page.enable');
  await dev('Page.addScriptToEvaluateOnNewDocument',{
    source:"localStorage.setItem('tailai_theme',new URLSearchParams(location.search).get('theme'))"
  });
  for (const [width,height] of viewports) for (const theme of ['light','dark']) {
    const touch = width !== 1440, label = width+'×'+height+' '+theme;
    try {
      await dev('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:touch?2:1,mobile:touch});
      await dev('Emulation.setTouchEmulationEnabled',{enabled:touch,maxTouchPoints:5});
      await dev('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
      const search = '?view='+width+'&theme='+theme;
      await dev('Page.navigate',{url:origin+'/'+search+'#thread='+thread.id});
      await until(`location.search===${JSON.stringify(search)} && document.querySelectorAll('#chatStream .subagent-card').length===6`,'六张子代理卡片');
      await evaluate('document.fonts.ready.then(()=>true)');
      assert.deepEqual(await evaluate('[innerWidth,innerHeight,document.documentElement.dataset.theme,navigator.maxTouchPoints>0]'),
        [width,height,theme,touch]);
      const cards = await evaluate('('+inspectCards+')("#chatStream .subagent-card")');
      assert.deepEqual(cards,samples.map(([id,error,badge,showHint])=>({
        id:'sa_'+id,badge,title:error,hints:showHint?[error]:[],tags:id==='done'?['第 2 轮']:[]
      })));
      await evaluate('('+auditLayout+')(false)');

      // 在可点击位置发送真实鼠标或触摸输入，确保卡片没有被底栏等元素遮挡。
      const point = await until(`(() => {
        const card=document.querySelector('#chatStream [data-subagent-id="sa_lock"]');
        card.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
        const rect=card.getBoundingClientRect(), x=rect.x+rect.width/2, y=rect.y+rect.height/2;
        return card.contains(document.elementFromPoint(x,y)) && {x,y};
      })()`,'等锁卡片点击区');
      if (touch) {
        await dev('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
        await dev('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      } else {
        for (const type of ['mousePressed','mouseReleased'])
          await dev('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
      }
      await until("document.querySelector('#subagentPane:not([hidden]) .subagent-meta-status')!==null",'详情抽屉');
      await evaluate("Promise.all(document.querySelector('#subagentPane').getAnimations().map(a=>a.finished)).then(()=>true)");
      const drawer = await evaluate(`(() => {
        const body=document.querySelector('#subagentBody'), meta=body.firstElementChild;
        const reason=meta.querySelector('.is-full.is-error-meta'), last=body.lastElementChild;
        const box=reason.getBoundingClientRect(), viewport=body.getBoundingClientRect();
        return [meta.matches('.subagent-meta'),meta.querySelector('.subagent-meta-status').textContent,
          reason.querySelector('dt').textContent,reason.querySelector('dd').textContent,
          box.top>=viewport.top && box.bottom<=viewport.bottom,
          body.querySelector('.subagent-list').previousElementSibling.textContent,
          last.matches('.msg-error') && last.textContent.includes(${JSON.stringify(lockDetail)})];
      })()`);
      assert.deepEqual(drawer,[true,'失败 · 等锁超时','失败原因',lockDetail,true,'下属子代理',true]);
      assert.deepEqual(await evaluate('('+inspectCards+')("#subagentPane .subagent-card")'),[
        {id:child.id,badge:'失败 · 权限不足',title:childDetail,hints:[childDetail],tags:[]}
      ]);
      await evaluate('('+auditLayout+')(true)');
      console.log(label+' 通过');
    } catch (error) { throw Error(label+' '+error.message,{cause:error}); }
  }
}

async function main() {
  const fixture = fixtureServer();
  const profile = await fs.mkdtemp(path.join(os.tmpdir(),'subagent-failure-ui-'));
  let browser;
  try {
    fixture.server.listen(0,'127.0.0.1');
    await once(fixture.server,'listening');
    browser = spawn(process.env.CHROMIUM_BIN || '/tmp/chromium',['--headless','--no-sandbox','--disable-gpu',
      '--disable-dev-shm-usage','--disable-background-networking','--remote-debugging-pipe','--user-data-dir='+profile,
      'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
    await once(browser,'spawn');
    await verify(browser,'http://127.0.0.1:'+fixture.server.address().port);
  } finally {
    fixture.close();
    if (browser?.pid && browser.exitCode === null && !browser.signalCode) {
      const stopped = once(browser,'close');
      browser.kill('SIGKILL');
      await stopped;
    }
    await fs.rm(profile,{recursive:true,force:true,maxRetries:3});
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
