'use strict';
// 行内编辑附件拖放回归：隔离本地页面 + 真实 DOM DragEvent，不连接业务后端。
// 用法：timeout 150 env USE_SRC=1 CHROMIUM_BIN="$PWD/bin/chromium" SCREENSHOT_DIR=... .node24/bin/node tests/edit_attachments_drop_ui.cjs
// 复现旧版：先恢复 backups/.../test/ 中的备份脚本；当前脚本只测默认包或完整 static/src。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {setTimeout: pause} = require('node:timers/promises');
const {Script} = require('node:vm');

const root = path.resolve(__dirname, '..');
const staticDir = path.join(root, 'static');
const srcDir = path.join(staticDir, 'src');
const chromium = process.env.CHROMIUM_BIN || path.join(root, 'bin/chromium');
const shotDir = path.resolve(process.env.SCREENSHOT_DIR || path.join(root, 'backups/inline-edit-drop-20261218-0945/qa-pre'));
const reportPath = path.join(shotDir, 'edit-attachments-drop-result.json');
const useSrc = process.env.USE_SRC === '1';
const mime = {'.html':'text/html; charset=utf-8','.js':'application/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf','.webmanifest':'application/manifest+json'};
const views = [
  {label:'desktop-1440x900',width:1440,height:900,touch:false},
  {label:'ipad-landscape-1024x768',width:1024,height:768,touch:true},
  {label:'ipad-portrait-768x1024',width:768,height:1024,touch:true},
  {label:'mobile-390x844',width:390,height:844,touch:true},
];
const tid = 'a1b2c3d4e5f6';
const oldAttachment = {name:'历史附件.txt',rel_path:'relay-files/old/历史附件.txt',size:8,mime:'text/plain',is_image:false};
const userMessage = {id:11,thread_id:tid,role:'user',content:'历史消息原正文',status:'done',created_at:1796809000,attachments:[oldAttachment],can_restore_workspace:true};
const report = {startedAt:new Date().toISOString(),mode:useSrc?'sorted-static-src':'static/app.js',sourceDir:useSrc?srcDir:null,views:[],checks:[],requests:[],hits:{},errors:[],warnings:[],screenshots:[]};

function readApp() {
  if (!useSrc) return fs.readFileSync(path.join(staticDir, 'app.js'), 'utf8');
  // 与构建脚本同序读取完整源码，只在内存装配；不写 static、不依赖备份或注释标记。
  const modules = fs.readdirSync(srcDir).filter(name => name.endsWith('.js')).sort();
  assert.ok(modules.includes('70_pty_bootstrap.js') && modules.includes('84_ux_palette_undo.js'), '完整源码模块缺失');
  const parts = modules.map(name => {
    const text = fs.readFileSync(path.join(srcDir, name), 'utf8');
    new Script(text, {filename:name});
    return text;
  });
  const app = "(() => {\n  'use strict';\n" + parts.join('') + '})();\n';
  new Script(app, {filename:'isolated-static-src-app.js'});
  report.modules = modules;
  return app;
}

function threadRow() {
  return {id:tid,title:'行内附件拖放隔离会话',workspace_dir:'/mock/workspace/default',pinned:0,running:false,compacting:false,queued_count:0,unread_done:0,last_status:'done',last_started_at:1796809000,last_done_at:1796809100,created_at:1796808000,updated_at:1796809100,active_turn_id:null,preferred_engine:'agy',preferred_model:'gemini-4-carbon-high',preferred_effort:'medium',preferred_exit:'auto',permission_mode:'plan',workspace_is_git:true,parent_thread_id:null};
}

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function parseMultipart(raw, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''));
  assert.ok(match, 'multipart 请求缺少 boundary');
  const delimiter = Buffer.from('--' + (match[1] || match[2]));
  let payload = {}, files = [], cursor = raw.indexOf(delimiter);
  while (cursor >= 0) {
    cursor += delimiter.length;
    if (raw.subarray(cursor, cursor + 2).toString() === '--') break;
    if (raw.subarray(cursor, cursor + 2).toString() === '\r\n') cursor += 2;
    const end = raw.indexOf(delimiter, cursor);
    assert.ok(end >= 0, 'multipart 分块未闭合');
    let part = raw.subarray(cursor, end);
    if (part.subarray(-2).toString() === '\r\n') part = part.subarray(0, -2);
    const headerEnd = part.indexOf('\r\n\r\n');
    assert.ok(headerEnd >= 0, 'multipart 分块缺少头');
    const headers = part.subarray(0, headerEnd).toString('utf8');
    const content = part.subarray(headerEnd + 4);
    const name = /(?:^|\r\n)Content-Disposition:[^\r\n]*\bname="([^"]*)"/i.exec(headers)?.[1];
    const filename = /(?:^|\r\n)Content-Disposition:[^\r\n]*\bfilename="([^"]*)"/i.exec(headers)?.[1];
    const type = /(?:^|\r\n)Content-Type:\s*([^\r\n]+)/i.exec(headers)?.[1]?.trim() || 'application/octet-stream';
    if (name === 'payload') payload = JSON.parse(content.toString('utf8') || '{}');
    if (name === 'files') files.push({name:filename || 'attachment',type,data:content.toString('base64')});
    cursor = end;
  }
  return {payload,files};
}

function createFixture(app) {
  const row = threadRow();
  const hits = {};
  const posts = [];
  const hit = key => {hits[key] = (hits[key] || 0) + 1;};
  const bootstrap = {threads:[row],active_thread_id:row.id,workspaces:[{path:'/mock/workspace/default',name:'default'}],engines:[{id:'agy',name:'AGY',logged_in:true,models:['gemini-4-carbon-high'],default_model:'gemini-4-carbon-high'}],exits:[],context_windows:{},engine_accounts:{},gateway_bindings:{},thread_history_enabled:false,slash_capabilities:{},pc_status:{hosts:[],sessions:[],session_count:0,sessions_deferred:false},ui_prefs:{},custom_providers:[],native_orchestrator:{},model_pricing:{}};
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    const json = (value, status=200) => res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}).end(JSON.stringify(value));
    hit(req.method + ' ' + p);
    if (p === '/favicon.ico') return res.writeHead(204).end();
    if (p === '/api/auth/status') return json({unlocked:true,enabled:false});
    if (p === '/api/bootstrap') return json(bootstrap);
    if (p === '/api/threads' && req.method === 'GET') return json({threads:[row]});
    if (p === `/api/threads/${tid}` && req.method === 'GET') return json({thread:row,messages:[userMessage,{id:12,thread_id:tid,role:'assistant',engine:'agy',model:'gemini-4-carbon-high',status:'done',content:'历史回复',thinking:''}],has_more_messages:false,queued_prompts:[],version:'fixture-v1'});
    if (p === `/api/threads/${tid}/uploads/` + encodeURI(oldAttachment.rel_path)) {
      return res.writeHead(200, {'Content-Type':'text/plain','Cache-Control':'no-store'}).end('历史附件内容');
    }
    if (p === `/api/threads/${tid}/messages/11/edit` && req.method === 'POST') {
      const raw = await readRawBody(req);
      const contentType = String(req.headers['content-type'] || '');
      const parsed = /multipart\/form-data/i.test(contentType)
        ? parseMultipart(raw, contentType) : {payload:JSON.parse(raw.toString('utf8') || '{}'),files:[]};
      const body = parsed.payload;
      const entry = {at:new Date().toISOString(),body,files:parsed.files,contentType};
      posts.push(entry);
      report.requests.push(entry);
      await pause(120);
      return json({thread:{...row,last_status:'done',running:false},user_message:{...userMessage,content:body.content,attachments:[...(body.keep_attachments || []).map(rel_path => ({name:rel_path.split('/').pop(),rel_path,is_image:false})),...(body.new_attachments || []).map(item => ({name:item.name,rel_path:'relay-files/new/' + item.name,is_image:item.name.endsWith('.png')})),...parsed.files.map(item => ({name:item.name,rel_path:'relay-files/new/' + item.name,is_image:item.name.endsWith('.png')}))]},assistant_message:{id:13,thread_id:tid,role:'assistant',engine:'agy',model:'gemini-4-carbon-high',status:'done',content:'编辑成功',thinking:''},workspace_restored:false});
    }
    if (p === '/api/ui-prefs') return json({ok:true,ui_prefs:{}});
    if (p === '/api/workspaces') return json({workspaces:bootstrap.workspaces});
    if (p === '/api/engines') return json({engines:bootstrap.engines});
    if (p === '/api/inbox') return json({counts:{all:0},items:[]});
    if (p === '/api/pc/sessions') return json({hosts:[],sessions:[],session_count:0});
    if (p === '/manifest.webmanifest') {
      return fs.readFile(path.join(staticDir, 'manifest.webmanifest'), (err, data) => {
        if (err) return res.writeHead(404).end();
        res.writeHead(200, {'Content-Type':mime['.webmanifest'],'Cache-Control':'no-store'}).end(data);
      });
    }
    if (p.startsWith('/api/')) return json({});
    if (useSrc && p === '/static/app.js') {
      return res.writeHead(200, {'Content-Type':mime['.js'],'Cache-Control':'no-store'}).end(app);
    }
    // 静态资源仅来自本机项目；JS 已在内存装配，不产生临时构建包。
    const rel = p === '/' ? 'index.html' : p.replace(/^\/static\//, '');
    const file = path.resolve(staticDir, rel);
    if (!file.startsWith(staticDir + path.sep)) return res.writeHead(404).end();
    fs.readFile(file, (err, data) => {
      if (err) return res.writeHead(404).end();
      res.writeHead(200, {'Content-Type':mime[path.extname(file)] || 'application/octet-stream','Cache-Control':'no-store'}).end(data);
    });
  });
  // 吞掉应用 WebSocket 帧，禁止页面连接真实消息通道。
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) return socket.destroy();
    const accept = require('node:crypto').createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.on('error', () => {});
    socket.on('data', () => {});
  });
  return {server, hits, posts};
}

function connect(browser, onEvent) {
  let seq = 0;
  let partial = '';
  const pending = new Map();
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const frames = (partial + chunk).split('\0');
    partial = frames.pop();
    for (const text of frames) {
      const msg = JSON.parse(text);
      onEvent?.(msg);
      const resolve = pending.get(msg.id);
      if (resolve) resolve(msg);
    }
  });
  return (method, params={}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {pending.delete(id);reject(Error('CDP timeout ' + method));}, 10000);
    pending.set(id, msg => {
      clearTimeout(timer);
      pending.delete(id);
      if (msg.error) reject(Error(method + ': ' + msg.error.message));
      else resolve(msg.result);
    });
    browser.stdio[3].write(JSON.stringify({id,method,params,sessionId}) + '\0');
  });
}

async function until(fn, label, timeout=8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await pause(15);
  }
  throw Error('等待超时：' + label);
}

// 所有拖放均构造真实 DataTransfer 与 DragEvent，依靠冒泡抵达全局捕获和行内处理器。
function dragExpression(selector, type, files=[], text=null) {
  return `(() => {
    const target = document.querySelector(${JSON.stringify(selector)});
    if (!target) throw Error('拖放目标不存在：' + ${JSON.stringify(selector)});
    const dt = new DataTransfer();
    ${files.map((file, i) => `dt.items.add(new File([Uint8Array.from(atob(${JSON.stringify(file.data)}), c => c.charCodeAt(0))], ${JSON.stringify(file.name)}, {type:${JSON.stringify(file.type)}}));`).join('\n')}
    ${text === null ? '' : `dt.setData('text/plain', ${JSON.stringify(text)});`}
    const form = target.closest('form.inline-editor');
    const fire = node => {const event=new DragEvent(${JSON.stringify(type)}, {bubbles:true,cancelable:true,dataTransfer:dt,clientX:80,clientY:120});node.dispatchEvent(event);return event.defaultPrevented;};
    const result = [];
    result.push(fire(target));
    return {defaultPrevented:result.some(Boolean),dropEffect:dt.dropEffect,files:dt.files.length,types:Array.from(dt.types)};
  })()`;
}

const files = [
  {name:'拖入图片.png',type:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='},
  {name:'拖入说明.txt',type:'text/plain',data:Buffer.from('拖入普通文件内容').toString('base64')},
  {name:'第二次普通文件.txt',type:'text/plain',data:Buffer.from('第二次拖入内容').toString('base64')},
];
const draftFile = {name:'主草稿附件.txt',type:'text/plain',data:Buffer.from('主草稿附件').toString('base64')};
const externalFile = {name:'外部主对话文件.txt',type:'text/plain',data:Buffer.from('外部主对话').toString('base64')};

async function main() {
  let server = null;
  let browser = null;
  let profile = null;
  let handler = () => {};
  let call = async () => {throw Error('CDP 尚未初始化');};
  const contexts = [];
  fs.mkdirSync(shotDir, {recursive:true});
  try {
    const app = readApp();
    const fixture = createFixture(app);
    server = fixture.server;
    await new Promise((resolve, reject) => {server.once('error', reject);server.listen(0, '127.0.0.1', resolve);});
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'inline-edit-drop-'));
    browser = spawn(chromium, ['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking','--no-first-run','--no-default-browser-check','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--remote-debugging-pipe','--user-data-dir=' + profile,'about:blank'], {stdio:['ignore','ignore','ignore','pipe','pipe'],detached:true});
    await once(browser, 'spawn');
    call = connect(browser, msg => handler(msg));
    const url = `http://127.0.0.1:${server.address().port}/?isolated=inline-edit-drop&thread=${tid}`;

    for (const view of views) {
      const {label,width,height,touch} = view;
      const viewResult = {label,width,height,checks:[],screenshots:[],errors:[],warnings:[],metrics:{}};
      const viewPostsStart = fixture.posts.length;
      const viewPosts = () => fixture.posts.slice(viewPostsStart);
      report.views.push(viewResult);
      const {browserContextId} = await call('Target.createBrowserContext');
      contexts.push(browserContextId);
      const {targetId} = await call('Target.createTarget', {url:'about:blank',browserContextId});
      const {sessionId} = await call('Target.attachToTarget', {targetId,flatten:true});
      const dev = (method, params={}) => call(method, params, sessionId);
      const errors = [];
      const badResponses = [];
      handler = msg => {
        if (msg.method === 'Runtime.exceptionThrown') {
          const d = msg.params.exceptionDetails;
          errors.push(d.exception?.description || d.text);
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
          errors.push(msg.params.args.map(a => a.value ?? a.description ?? '').join(' '));
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'warning') {
          viewResult.warnings.push(msg.params.args.map(a => a.value ?? a.description ?? '').join(' '));
          report.warnings.push({view:label,message:msg.params.args.map(a => a.value ?? a.description ?? '').join(' ')});
        } else if (msg.method === 'Network.responseReceived' && msg.params.response.status >= 400) {
          badResponses.push({url:msg.params.response.url,status:msg.params.response.status});
        } else if (msg.method === 'Network.loadingFailed') {
          badResponses.push({url:msg.params.errorText,canceled:msg.params.canceled});
        }
      };
      const ev = async expression => {
        const r = await dev('Runtime.evaluate', {expression,returnByValue:true,awaitPromise:true,userGesture:true});
        if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
      };
      const drag = (selector, type, items=[], text=null) => ev(dragExpression(selector, type, items, text));
      const click = async selector => {
        const point = await until(() => ev(`(() => {const n=document.querySelector(${JSON.stringify(selector)});if(!n||n.disabled)return null;n.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});const r=n.getBoundingClientRect();if(!r.width||!r.height)return null;const x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);return h&&(n.contains(h)||h.contains(n))?{x,y}:null;})()`), '按钮中心命中 ' + selector, 3000);
        if (touch) {
          await dev('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[point]});
          await dev('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]});
        } else {
          await dev('Input.dispatchMouseEvent', {type:'mousePressed',button:'left',clickCount:1,...point});
          await dev('Input.dispatchMouseEvent', {type:'mouseReleased',button:'left',clickCount:1,...point});
        }
        await pause(35);
      };
      const check = (name, fn) => {
        fn();
        viewResult.checks.push(name);
        if (!report.checks.includes(name)) report.checks.push(name);
      };
      const chipNames = () => ev("Array.from(document.querySelectorAll('.inline-edit-chip .inline-edit-name'),n=>n.textContent)");
      const mainSnapshot = () => ev(`({text:document.querySelector('#promptInput').value,names:Array.from(document.querySelectorAll('#attachmentList .attachment-name'),n=>n.textContent),editors:document.querySelectorAll('form.inline-editor').length,veils:document.querySelectorAll('.tail-drop-veil').length,over:document.querySelectorAll('.inline-editor.is-drag-over').length})`);
      const screenshot = async phase => {
        // 先让表单居中并等待过渡结束，避免截图落在滚动/动画中间态。
        await ev("(() => {const n=document.querySelector('form.inline-editor');if(n)n.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});})()");
        await pause(350);
        for (const [suffix, beyond] of [['viewport',false],['fullPage',true]]) {
          const file = path.join(shotDir, `${label}-${phase}-${suffix}.png`);
          const {data} = await dev('Page.captureScreenshot', {format:'png',captureBeyondViewport:beyond,fromSurface:true});
          fs.writeFileSync(file, Buffer.from(data,'base64'));
          assert.ok(fs.statSync(file).size > 1000, label + ' 截图为空 ' + file);
          const rel = path.relative(root, file);
          report.screenshots.push(rel);
          viewResult.screenshots.push(rel);
        }
      };
      const audit = async phase => {
        const a = await ev(`(() => {
          const visible = n => !!(n && n.getClientRects().length && getComputedStyle(n).display!=='none' && getComputedStyle(n).visibility!=='hidden');
          const editor = document.querySelector('form.inline-editor');
          const inViewport = r => r.right>0 && r.left<innerWidth && r.bottom>0 && r.top<innerHeight;
          const overflow = Array.from(document.querySelectorAll('body *')).filter(n => {
            if (!visible(n)) return false;
            const s=getComputedStyle(n),r=n.getBoundingClientRect();
            if(s.position==='fixed'||n.closest('.xterm')||!inViewport(r))return false;
            // 横向滚动/裁剪容器内的子节点矩形可以越出视口，但实际不可见，不属于页面撑宽。
            let clipped=false;for(let p=n.parentElement;p&&p!==document.body;p=p.parentElement){if(['auto','scroll','hidden'].includes(getComputedStyle(p).overflowX)){clipped=true;break;}}
            if(clipped)return false;
            // 文字省略号是既有截断策略，不属于页面横向撑宽。
            if(s.textOverflow==='ellipsis'&&(s.overflow==='hidden'||s.overflowX==='hidden'))return false;
            return r.left < -1 || r.right > innerWidth+1;
          }).slice(0,12).map(n => ({tag:n.tagName,id:n.id,cls:typeof n.className==='string'?n.className:'',left:Math.round(n.getBoundingClientRect().left),right:Math.round(n.getBoundingClientRect().right),position:getComputedStyle(n).position,text:(n.textContent||'').slice(0,80),html:n.outerHTML.slice(0,240)}));
          const regions = editor ? [editor,editor.querySelector('.inline-edit-attachments')].filter(Boolean).map(n=>{const r=n.getBoundingClientRect();return {cls:n.className,left:r.left,right:r.right,scrollOverflow:n.scrollWidth-n.clientWidth};}) : [];
          const controls = editor ? Array.from(editor.querySelectorAll('button')).filter(visible) : [];
          const blocked = controls.map(n => {const r=n.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);return h&&(n.contains(h)||h.contains(n))?null:{text:n.textContent.trim(),hit:h?.className||h?.tagName};}).filter(Boolean);
          const font = selector => {const n=document.querySelector(selector);return n?parseFloat(getComputedStyle(n).fontSize):null;};
          return {root:document.documentElement.scrollWidth-innerWidth,overflow,regions,blocked,promptFont:font('#promptInput'),editorFont:editor?font('form.inline-editor textarea'):null};
        })()`);
        assert.ok(a.root <= 0, `${label} ${phase} 页面横向溢出 ${a.root}px`);
        assert.deepEqual(a.overflow, [], `${label} ${phase} 可见元素横向溢出 ${JSON.stringify(a.overflow)}`);
        for (const region of a.regions) {
          assert.ok(region.left >= -1 && region.right <= width + 1, `${label} ${phase} 编辑区域越界 ${JSON.stringify(region)}`);
          assert.ok(region.scrollOverflow <= 1, `${label} ${phase} 编辑区域内部横向溢出 ${JSON.stringify(region)}`);
        }
        assert.deepEqual(a.blocked, [], `${label} ${phase} 按钮中心被遮挡 ${JSON.stringify(a.blocked)}`);
        if (touch) {
          assert.ok(a.promptFont >= 16, `${label} ${phase} 触屏主输入字号 ${a.promptFont}px < 16px`);
          if (a.editorFont !== null) assert.ok(a.editorFont >= 16, `${label} ${phase} 触屏编辑输入字号 ${a.editorFont}px < 16px`);
        }
        return a;
      };
      try {
        await dev('Page.enable');
        await dev('Runtime.enable');
        await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass:true});
        await dev('Emulation.setDeviceMetricsOverride', {width,height,deviceScaleFactor:1,mobile:touch});
        await dev('Emulation.setTouchEmulationEnabled', {enabled:touch,maxTouchPoints:touch?5:1});
        await dev('Emulation.setEmulatedMedia', {features:[{name:'prefers-color-scheme',value:'light'}]});
        await dev('Page.addScriptToEvaluateOnNewDocument', {source:"try{localStorage.setItem('tailai:onboarding:v1',JSON.stringify({status:'skipped'}));}catch(_){}"});
        await dev('Page.navigate', {url});
        await until(() => ev("document.readyState==='complete'&&!!document.querySelector('#sendBtn')"), label + ' 页面就绪');
        await until(() => ev("!!document.querySelector('[data-edit=\"0\"]')"), label + ' 历史消息编辑入口');
        await pause(150);
        viewResult.metrics.initial = await audit('initial');
        // 先在本页解码同一 PNG，保证预览证据不是损坏文件。
        const png = await ev(`(async()=>{const img=new Image();img.src='data:image/png;base64,${files[0].data}';await img.decode();return {width:img.naturalWidth,height:img.naturalHeight};})()`);
        assert.ok(png.width > 0 && png.height > 0, '测试 PNG 无法解码');
        viewResult.png = png;

        // 先建立主草稿基线：真实全局 drop 添加一个附件，之后不得被行内编辑污染。
        await ev("(() => {const n=document.querySelector('#promptInput');n.value='主草稿原有文字';n.dispatchEvent(new Event('input',{bubbles:true}));})()");
        await drag('#chatStream', 'drop', [draftFile]);
        await until(() => ev("Array.from(document.querySelectorAll('#attachmentList .attachment-name'),n=>n.textContent).includes('主草稿附件.txt')"), label + ' 主附件异步渲染');
        const baseline = await mainSnapshot();
        assert.equal(baseline.text, '主草稿原有文字');
        assert.deepEqual(baseline.names, ['主草稿附件.txt']);
        assert.equal(baseline.editors, 0);
        assert.equal(baseline.veils, 0);
        viewResult.mainBaseline = baseline;

        await click('[data-edit="0"]');
        await until(() => ev("!!document.querySelector('form.inline-editor textarea')"), label + ' 行内编辑器出现');
        assert.equal(await ev("document.querySelectorAll('form.inline-editor').length"), 1, '编辑器只能出现一次');
        assert.deepEqual(await chipNames(), [oldAttachment.name]);
        assert.equal(await ev("document.querySelector('form.inline-editor textarea').value"), '历史消息原正文');
        const fileIcon = await ev(`(() => {const n=document.querySelector('.inline-edit-file-icon');const svg=n?.querySelector('svg');const r=svg?.getBoundingClientRect();return {text:n?.textContent,svg:!!svg,ariaHidden:n?.getAttribute('aria-hidden'),width:svg?.getAttribute('width'),height:svg?.getAttribute('height'),stroke:svg?.getAttribute('stroke'),fill:svg?.getAttribute('fill'),rect:r?{width:r.width,height:r.height}:null,addTitle:document.querySelector('[data-inline-add-attachment]')?.title};})()`);
        assert.equal(fileIcon.svg, true, '普通附件必须使用 SVG 图标');
        assert.equal(fileIcon.text, '', '普通附件图标不得残留 Emoji 文本');
        assert.equal(fileIcon.ariaHidden, 'true');
        assert.equal(fileIcon.width, '12');
        assert.equal(fileIcon.height, '12');
        assert.equal(fileIcon.stroke, 'currentColor');
        assert.equal(fileIcon.fill, 'none');
        assert.ok(fileIcon.rect.width > 0 && fileIcon.rect.height > 0, '附件 SVG 必须有可见尺寸');
        assert.equal(fileIcon.addTitle, '也可将文件直接拖入编辑框');
        viewResult.fileIcon = fileIcon;

        // 从窗口外部进入：应出现全屏 veil；进入行内编辑子节点后 veil 必须让位。
        await drag('body', 'dragenter', [files[0]]);
        assert.equal(await ev("document.querySelectorAll('.tail-drop-veil').length"), 1, '外部进入应显示 veil');
        await drag('form.inline-editor textarea', 'dragenter', [files[0]]);
        assert.equal(await ev("document.querySelectorAll('.tail-drop-veil').length"), 0, '进入行内编辑器必须移除 veil');
        assert.equal(await ev("document.querySelector('form.inline-editor').classList.contains('is-drag-over')"), true);
        const overResult = await drag('form.inline-editor textarea', 'dragover', [files[0]]);
        assert.equal(overResult.defaultPrevented, true, '行内 dragover 必须阻止浏览器默认打开文件');
        // 合成 DragEvent 没有真实拖拽会话，Chrome 会在分发后把 dropEffect 复位；记录实测值，以 defaultPrevented 判定接管。
        viewResult.dragover = overResult;
        await screenshot('drag');

        // 子节点→父节点的 enter/leave 配对：离开 textarea 不应过早清除父级拖入态。
        await drag('form.inline-editor', 'dragenter', [files[0]]);
        await drag('form.inline-editor textarea', 'dragleave', [files[0]]);
        assert.equal(await ev("document.querySelector('form.inline-editor').classList.contains('is-drag-over')"), true, '嵌套离开过早清除拖入态');
        await drag('form.inline-editor', 'dragleave', [files[0]]);
        assert.equal(await ev("document.querySelector('form.inline-editor').classList.contains('is-drag-over')"), false, '离开编辑器应清理拖入态');
        assert.deepEqual(await mainSnapshot(), {...baseline,editors:1}, '拖入态污染主草稿');

        // 外部 enter 后 leave 应移除 veil；随后取消编辑器，不得留下编辑器或附件。
        await drag('body', 'dragenter', [files[0]]);
        await drag('body', 'dragleave', [files[0]]);
        assert.equal(await ev("document.querySelectorAll('.tail-drop-veil').length"), 0, '外部离开应清理 veil');
        await drag('form.inline-editor textarea', 'dragenter', [files[0]]);
        await click('form.inline-editor [data-inline-cancel]');
        assert.equal(await ev("document.querySelectorAll('form.inline-editor').length"), 0, '取消失败');
        // 不向已移除节点分发事件；直接验证真实 DOM 与主草稿均无残留。
        assert.deepEqual(await mainSnapshot(), baseline, '取消后拖放污染主草稿');
        assert.equal(await ev("document.querySelectorAll('.tail-drop-veil').length"), 0);

        // 重新打开，从历史消息入口进入；图片与普通文件一起拖入 textarea。
        await click('[data-edit="0"]');
        const dropResult = await drag('form.inline-editor textarea', 'drop', files.slice(0,2));
        assert.equal(dropResult.defaultPrevented, true);
        assert.deepEqual(await chipNames(), [oldAttachment.name,files[0].name,files[1].name]);
        assert.equal(await ev("document.querySelectorAll('.inline-edit-thumb img').length"), 1, '图片缩略图缺失');
        assert.equal(await ev("Array.from(document.querySelectorAll('.inline-edit-file-icon')).every(n=>!!n.querySelector('svg')&&!n.textContent)"), true, '新增普通附件图标不完整');
        assert.equal(await ev("document.querySelectorAll('.inline-edit-file-icon svg').length"), 2, '普通附件 SVG 数量错误');
        await until(() => ev("(() => {const n=document.querySelector('.inline-edit-thumb img');return !!(n&&n.complete&&n.naturalWidth>0);})()"), label + ' PNG 缩略图解码');
        assert.equal(await ev("document.querySelectorAll('form.inline-editor').length"), 1);
        assert.equal(await ev("document.querySelectorAll('.tail-drop-veil').length"), 0);
        assert.equal(await ev("document.querySelectorAll('.inline-editor.is-drag-over').length"), 0);
        assert.deepEqual(await mainSnapshot(), {...baseline,editors:1}, '图片/普通文件串入主草稿');
        await screenshot('added');
        viewResult.metrics.added = await audit('added');

        // 第二次拖到附件栏子节点，验证普通文件与子节点落点。
        await drag('.inline-edit-chip .inline-edit-name', 'drop', [files[2]]);
        assert.deepEqual(await chipNames(), [oldAttachment.name,files[0].name,files[1].name,files[2].name]);
        assert.deepEqual(await mainSnapshot(), {...baseline,editors:1});

        // 纯文本拖动不得伪装成附件，也不应留下拖入态或 veil。
        const textBefore = await chipNames();
        const textEnter = await drag('form.inline-editor textarea', 'dragenter', [], '只是选中的文字');
        const textOver = await drag('form.inline-editor textarea', 'dragover', [], '只是选中的文字');
        const textDrop = await drag('form.inline-editor textarea', 'drop', [], '只是选中的文字');
        assert.equal(textEnter.defaultPrevented, false, '纯文本 dragenter 不应被附件逻辑拦截');
        assert.equal(textOver.defaultPrevented, false, '纯文本 dragover 不应被附件逻辑拦截');
        assert.equal(textDrop.defaultPrevented, false, '纯文本 drop 不应被附件逻辑拦截');
        viewResult.textDrag = {enter:textEnter,over:textOver,drop:textDrop};
        assert.deepEqual(await chipNames(), textBefore, '纯文本被误加为附件');
        assert.equal(await ev("document.querySelectorAll('.inline-editor.is-drag-over').length"), 0);
        assert.equal(await ev("document.querySelectorAll('.tail-drop-veil').length"), 0);
        assert.deepEqual(await mainSnapshot(), {...baseline,editors:1});

        // 编辑器外部的真实 drop 仍应进入主对话，而行内编辑器内容保持不变。
        await drag('body', 'dragenter', [externalFile]);
        await drag('#chatStream', 'dragover', [externalFile]);
        await drag('#chatStream', 'drop', [externalFile]);
        const externalSnapshot = await mainSnapshot();
        assert.equal(externalSnapshot.text, baseline.text);
        assert.deepEqual(externalSnapshot.names, [...baseline.names,externalFile.name], '外部主对话 drop 未进入主草稿');
        assert.deepEqual(await chipNames(), textBefore, '外部主对话 drop 污染行内编辑器');
        assert.equal(externalSnapshot.veils, 0);
        assert.equal(externalSnapshot.over, 0);

        // 移除一个新增附件，再拖回同一文件，确保最终保存仍只含一份新增文件。
        await click('.inline-edit-chip [data-inline-remove="added"][data-inline-index="2"]');
        assert.deepEqual(await chipNames(), [oldAttachment.name,files[0].name,files[1].name]);
        await drag('form.inline-editor textarea', 'drop', [files[2]]);
        assert.deepEqual(await chipNames(), [oldAttachment.name,files[0].name,files[1].name,files[2].name]);
        await ev("(() => {const n=document.querySelector('form.inline-editor textarea');n.value='编辑后的正文';n.dispatchEvent(new Event('input',{bubbles:true}));})()");
        const viewPostsBefore = viewPosts().length;
        await click('form.inline-editor button[type="submit"]');
        await until(() => ev("document.querySelectorAll('form.inline-editor').length===0"), label + ' 保存后编辑器移除');
        await pause(100);
        assert.equal(viewPosts().length, viewPostsBefore + 1, '保存请求只能发一次');
        const body = viewPosts().at(-1).body;
        viewResult.saveRequest = viewPosts().at(-1);
        assert.equal(body.content, '编辑后的正文');
        assert.match(viewPosts().at(-1).contentType, /^multipart\/form-data; boundary=/);
        assert.deepEqual(body.keep_attachments, [oldAttachment.rel_path], '旧附件未保留或重复');
        assert.deepEqual(body.new_attachments, [], '新增文件不得再 Base64 嵌入 payload');
        assert.deepEqual(viewPosts().at(-1).files.map(item => item.name), [files[0].name,files[1].name,files[2].name], '新增附件顺序/数量错误');
        assert.equal(new Set(viewPosts().at(-1).files.map(item => item.name)).size, 3, '新增文件重复');
        assert.deepEqual(viewPosts().at(-1).files.map(item => item.data), files.map(file => file.data), 'FormData 原始文件内容错误');
        assert.equal(viewPosts().filter(post => post.files?.some(item => item.name === files[2].name)).length, 1, '同一新增文件重复提交');
        assert.deepEqual(await mainSnapshot(), {...externalSnapshot,editors:0}, '保存后主草稿被改写');
        assert.equal(await ev("document.querySelectorAll('.tail-drop-veil').length"), 0);
        assert.equal(await ev("document.querySelectorAll('.inline-editor.is-drag-over').length"), 0);

        viewResult.metrics.final = await audit('final');
        assert.deepEqual(errors, [], label + ' console/pageerror ' + JSON.stringify(errors));
        viewResult.errors = errors;
        viewResult.status = 'PASS';
        console.log(`PASS ${label} 检查=${viewResult.checks.length} 本视口保存请求=1 控制台错误=0 控制台警告=${viewResult.warnings.length} 截图=4 主输入字号=${viewResult.metrics.final.promptFont}px 编辑字号=${viewResult.metrics.final.editorFont}px 根溢出=${viewResult.metrics.final.root}px`);
      } catch (error) {
        viewResult.status = 'FAIL';
        viewResult.failure = error.message;
        viewResult.errors = errors;
        viewResult.badResponses = badResponses;
        viewResult.diagnostic = await ev(`({href:location.href,ready:document.readyState,title:document.title,html:document.documentElement.outerHTML.slice(0,1200),scripts:Array.from(document.scripts,s=>({src:s.src,type:s.type})),sendBtn:!!document.querySelector('#sendBtn'),bodyText:document.body.innerText.slice(0,300),attachments:document.querySelector('#attachmentList')?.outerHTML,main:window.__dropMainSnapshot||null})`).catch(diagError => ({diagnosticError:diagError.message}));
        report.hits = fixture.hits;
        await screenshot('failure').catch(() => {});
        throw Error(label + ': ' + error.message + '\nERRORS ' + JSON.stringify(errors), {cause:error});
      } finally {
        handler = () => {};
        try {await call('Target.disposeBrowserContext', {browserContextId});} catch {}
      }
    }
    report.hits = fixture.hits;
    report.status = 'PASS';
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(reportPath, JSON.stringify(report,null,2));
    console.log('ALL 4 VIEWPORTS PASS；截图目录=' + shotDir + '；报告=' + reportPath);
  } catch (error) {
    report.status = 'FAIL';
    report.failure = error.message;
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(reportPath, JSON.stringify(report,null,2));
    throw error;
  } finally {
    handler = () => {};
    // 句柄均在 try 前声明；清理逐项防异常，避免遗留浏览器/端口/临时目录。
    for (const id of contexts.reverse()) {try {await call('Target.disposeBrowserContext', {browserContextId:id});} catch {}}
    try {server?.close();server?.closeAllConnections();} catch {}
    try {
      if (browser && browser.exitCode === null && !browser.signalCode) {
        const closed = once(browser, 'close');
        try {process.kill(-browser.pid, 'SIGKILL');} catch {try {browser.kill('SIGKILL');} catch {}}
        await Promise.race([closed, pause(3000)]);
      }
    } catch {}
    if (profile) {try {fs.rmSync(profile, {recursive:true,force:true,maxRetries:3});} catch {}}
  }
}

main().catch(error => {console.error(error.stack || error);process.exitCode = 1;});
