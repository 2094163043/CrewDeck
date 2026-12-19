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

const staticRoot = path.resolve(__dirname,'../static');
const screenshots = '/tmp/usage-trend-verify';
const viewports = [[1440,900],[1024,768],[768,1024],[820,1180],[390,844]];
// 北京时间 12 月 7 日的 7 天汇总快照（合计约 2.31B，峰值 585M），仅保留每日输入、缓存、输出、等效费用与轮次。
const snapshot = {
  '12-01':[14888193,12787577,481193,28.05321,96],
  '12-02':[209390845,194398566,5097386,178.323,264],
  '12-03':[371712711,352067519,3009734,160.50232,226],
  '12-04':[516083059,498423285,3291026,169.12056,244],
  '12-05':[248064927,231831454,2236615,100.45564,211],
  '12-06':[350000000,330000000,3000000,130.0,200],
  '12-07':[580000000,555000000,5000000,90.02,346],
};
// 各日按引擎拆分的比例与模型；12-04 与 12-07 用于验证单日明细只显示当天模型。
const daySplits = {
  '12-04':[['claude','claude-opus-4-6',.4],['agy','gemini-4-neon',.6]],
  '12-07':[['codex','gpt-5.4',.3],['agy','gemini-4-neon',.7]],
};
const defaultSplit = [['agy','gemini-4-neon',.8],['workbuddy','deepseek-v4.1-flash',.2]];
const pricing = {pricing_known:true,in_per_1m:2,cache_per_1m:0.2,out_per_1m:10};
const tokenKeys = ['tokens','input_tokens','cached_tokens','output_tokens'];
// 按比例拆分当天用量，最后一项取余数，保证分项之和等于当天合计。
function splitDay(day) {
  const parts = daySplits[day.date] || defaultSplit, used = {tokens:0,input_tokens:0,cached_tokens:0,output_tokens:0,cost_usd:0,turns:0};
  return parts.map(([engine,model,ratio],i)=>{
    const last = i===parts.length-1, row = {engine,model};
    for (const key of [...tokenKeys,'turns']) row[key] = last ? day[key]-used[key] : Math.round(day[key]*ratio);
    row.cost_usd = last ? Number((day.cost_usd-used.cost_usd).toFixed(5)) : Number((day.cost_usd*ratio).toFixed(5));
    for (const key in used) used[key] += row[key];
    return row;
  });
}
const share = (part,total)=>Number((100*part/(total||1)).toFixed(1));
const engineRow = (row,total)=>({engine:row.engine,turns:row.turns,avg_ms:row.engine==='agy'?6200:4800,tokens:row.tokens,input_tokens:row.input_tokens,
  cached_tokens:row.cached_tokens,output_tokens:row.output_tokens,cost_usd:row.cost_usd,share_pct:share(row.tokens,total)});
const modelRow = row=>({engine:row.engine,model:row.model,turns:row.turns,tokens:row.tokens,input_tokens:row.input_tokens,
  cached_tokens:row.cached_tokens,output_tokens:row.output_tokens,cost_usd:row.cost_usd,cost_known:true,pricing:{...pricing}});
// 把各日拆分行按指定键累加为周期汇总。
function aggregate(rows,keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row), item = groups.get(key) || {engine:row.engine,model:row.model,tokens:0,input_tokens:0,cached_tokens:0,output_tokens:0,cost_usd:0,turns:0};
    for (const field of [...tokenKeys,'cost_usd','turns']) item[field] += row[field];
    groups.set(key,item);
  }
  return [...groups.values()].sort((a,b)=>b.tokens-a.tokens);
}
function summary(days,empty) {
  const parts = [];
  const daily = Array.from({length:days},(_,i)=>{
    const date = new Date(Date.UTC(2026,11,8-days+i)).toISOString().slice(5,10);
    const [input_tokens,cached_tokens,output_tokens,cost_usd,turns] = (!empty && snapshot[date]) || [0,0,0,0,0];
    const day = {date,input_tokens,cached_tokens,output_tokens,tokens:input_tokens+output_tokens,cost_usd,turns,by_engine:[],by_model:[]};
    if (day.tokens) {
      const rows = splitDay(day);
      parts.push(...rows);
      day.by_engine = rows.map(row=>engineRow(row,day.tokens));
      day.by_model = rows.map(modelRow);
      // 每个账号名带当天日期，用于验证单日账号排行只含当天数据；claude 账号名模拟 32 位哈希。
      day.by_account = rows.map(row=>({engine:row.engine,account_id:row.engine+'-'+date,
        account_name:row.engine==='claude'?'a'.repeat(32):'账号-'+date,
        total_tokens:row.tokens,input_tokens:row.input_tokens,cached_tokens:row.cached_tokens,output_tokens:row.output_tokens,
        cost_usd:row.cost_usd,turns:row.turns,calls:row.turns,
        models:[{model:row.model,input_tokens:row.input_tokens,cached_tokens:row.cached_tokens,output_tokens:row.output_tokens,total_tokens:row.tokens}]}));
    }
    return day;
  });
  const sum = key=>daily.reduce((total,day)=>total+day[key],0);
  const totals = {total_tokens:sum('tokens'),today_tokens:daily.at(-1).tokens,input_tokens:sum('input_tokens'),output_tokens:sum('output_tokens'),
    cached_tokens:sum('cached_tokens'),cache_hit_pct:Number((100*sum('cached_tokens')/(sum('input_tokens')||1)).toFixed(1)),cost_usd:sum('cost_usd'),turns:sum('turns')};
  const by_engine = aggregate(parts,row=>row.engine).map(row=>engineRow(row,totals.total_tokens));
  const by_model = aggregate(parts,row=>row.engine+'\n'+row.model).map(modelRow);
  const by_account = daily.flatMap(day=>day.by_account).sort((a,b)=>b.total_tokens-a.total_tokens);
  const quotas = [
    {engine:'agy',logged_in:true,label:'Antigravity',accounts_quotas:[
      {account_id:'agy-main',account_name:'main@example.com',logged_in:true,is_active:true,remaining_pct:72,windows:[{label:'5小时',remaining_pct:72,reset_in:'2h'}]},
      {account_id:'agy-bak',account_name:'backup@example.com',logged_in:true,remaining_pct:94,windows:[{label:'5小时',remaining_pct:94,reset_in:'4h'}]},
    ]},
    {engine:'claude',logged_in:true,label:'Claude',accounts_quotas:[
      {account_id:'claude-main',account_name:'claude@example.com',logged_in:true,is_active:true,remaining_pct:61,windows:[{label:'5小时',remaining_pct:61,reset_in:'3h'}]},
    ]},
    {engine:'codex',logged_in:true,label:'Codex',accounts_quotas:[
      {account_id:'codex-main',account_name:'codex@example.com',logged_in:true,is_active:true,remaining_pct:88,windows:[{label:'5小时',remaining_pct:88,reset_in:'1h'}]},
    ]},
    {engine:'workbuddy',logged_in:true,label:'WorkBuddy',credits_remaining:420,credits_capacity:1000,accounts_quotas:[
      {account_id:'wb-main',account_name:'wb-main',logged_in:true,is_active:true,credits_remaining:420,credits_capacity:1000},
    ]},
  ];
  return {quotas,analytics:{days,daily,totals,by_engine,by_model,by_account}};
}
function fixtureServer() {
  const sockets = new Set();
  const types = {'.js':'text/javascript','.html':'text/html; charset=utf-8','.css':'text/css','.svg':'image/svg+xml',
    '.woff2':'font/woff2','.png':'image/png','.webmanifest':'application/manifest+json'};
  const server = http.createServer(async(req,res)=>{
    const url = new URL(req.url,'http://localhost');
    const json = data=>res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(data));
    if (url.pathname === '/api/usage/summary') {
      const days = Number(url.searchParams.get('days'))===30 ? 30 : 7;
      return json(summary(days,new URL(req.headers.referer || '/',url).searchParams.has('empty')));
    }
    if (url.pathname === '/api/bootstrap') return json({engines:[],threads:[],exits:[],workspaces:[],engine_accounts:{},context_windows:{}});
    if (url.pathname === '/api/auth/status') return json({unlocked:true,has_password:false});
    if (url.pathname.startsWith('/api/')) return json({});
    const asset = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/(static\/)?/,'');
    const file = path.resolve(staticRoot,asset);
    if (!file.startsWith(staticRoot+path.sep)) return res.writeHead(404).end();
    try {
      const bytes = await fs.readFile(file);
      res.writeHead(200,{'Content-Type':types[path.extname(file)] || 'application/octet-stream'}).end(bytes);
    } catch { res.writeHead(404).end(); }
  });
  // 首页会打开事件订阅，测试期间保持一个空闲的本地连接。
  server.on('upgrade',(req,socket)=>{
    if (req.url.split('?')[0] !== '/ws/events') return socket.destroy();
    const accept = createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
    sockets.add(socket);
    socket.on('error',()=>socket.destroy()).on('close',()=>sockets.delete(socket));
    socket.on('data',bytes=>{if ((bytes[0]&15)===8) socket.end(Buffer.from([136,0]));});
  });
  return {server,close(){for (const socket of sockets) socket.destroy(); server.closeAllConnections(); server.close();}};
}

// 使用浏览器排版结果逐项校验。日期胶囊计整个背景框，普通刻度计实际文字宽度。
function auditLayout() {
  const card=document.querySelector('.usage-trend-card'), svg=card.querySelector('svg');
  const box=node=>node.getBoundingClientRect(), issues=[];
  const visible=node=>node.getClientRects().length && getComputedStyle(node).visibility==='visible' && !node.closest('[hidden],defs');
  const inside=(r,b)=>r.left>=b.left-.5 && r.right<=b.right+.5 && r.top>=b.top-.5 && r.bottom<=b.bottom+.5;
  const cardBox=box(card), svgBox=box(svg);
  const scroller=document.querySelector('.usage-mobile-drawer.is-open .usage-mobile-sheet-body') || document.querySelector('.usage-detail-pane') || document.querySelector('#sheetBody');
  for (const node of [document.documentElement,document.body,scroller,card].filter(Boolean)) {
    if (node.scrollWidth>node.clientWidth) issues.push('横向溢出 '+node.tagName+'.'+node.className);
  }
  for (const node of card.querySelectorAll('*')) {
    if (!visible(node) || node.closest('svg') && !node.matches('text,rect,circle,line,path')) continue;
    const rect=box(node);
    if (rect.width===0 && rect.height===0) continue;
    if (!inside(rect,node.closest('svg')?svgBox:cardBox)) issues.push('元素越界 '+node.outerHTML.slice(0,90));
    if (node instanceof HTMLElement && node.scrollWidth>node.clientWidth && node.clientWidth) issues.push('文字裁切 '+node.className);
  }
  for (const anchor of ['start','end']) {
    const ticks=Array.from(svg.querySelectorAll('.trend-axis-ticks text[text-anchor="'+anchor+'"]')).map(box).sort((a,b)=>a.top-b.top);
    if (ticks.some((r,i)=>i && r.top<ticks[i-1].bottom)) issues.push('纵轴刻度重叠 '+anchor);
  }
  const current=svg.querySelector('.chart-pt.is-current');
  if (current) {
    const regular=current.querySelector('.trend-node'), active=current.querySelector('.trend-node-active');
    if (active.getAttribute('r')!=='4' || getComputedStyle(regular).opacity!=='0' ||
        getComputedStyle(active).opacity!=='1') issues.push('焦点圆点异常');
  }
  // 非当前列默认隐藏空心圆点，避免多日视图出现满屏圆点。
  if (Array.from(svg.querySelectorAll('.chart-pt:not(.is-current) .trend-node')).some(node=>getComputedStyle(node).opacity!=='0')) issues.push('非当前列圆点未隐藏');
  const split=Array.from(card.querySelectorAll('.trend-split span'),node=>node.className);
  if (split.join()!=='layer-1,layer-0,layer-2') issues.push('明细顺序错误');
  // 统一概览不再使用旧图下费用色标，直接校验等效费用标签与金额。
  const costText=card.querySelector('.trend-stat-cost').textContent;
  if (!costText.includes('等效费用') || !/\$\d/.test(costText)) issues.push('等效费用概览异常');
  const leaders=Array.from(svg.querySelectorAll('.trend-date-leader'));
  if (leaders.some(node=>getComputedStyle(node).opacity!==(node.closest('.is-locked')?'0.75':'0'))) issues.push('指引线状态错误');
  if (window.innerWidth===390) {
    for (const [selector,size] of [['.trend-axis-ticks text','13.5px'],['.trend-x-label','13.5px'],['.trend-date-mark text','12.5px']]) {
      if (getComputedStyle(svg.querySelector(selector)).fontSize!==size) issues.push('手机字号错误 '+selector);
    }
  }
  // 统一概览继承无衬线字体与等宽数字，不再沿用正文等宽字体。
  const kpiStyle=getComputedStyle(card.querySelector('#chartHoverLabel.usage-unified-overview .trend-stat-top strong'));
  if (kpiStyle.fontFamily.includes('JBMonoVar') || !kpiStyle.fontVariantNumeric.includes('tabular-nums')) issues.push('KPI 字体不规范');
  if (getComputedStyle(card.querySelector('.trend-today')).textDecorationLine!=='none') issues.push('返回汇总存在下划线');
  if (getComputedStyle(card.querySelector('.mini-seg.is-active')).backgroundColor==='rgb(20, 24, 36)') issues.push('分段控件使用纯黑胶囊');
  const details=card.closest('#usageAnalyticsPane,#sheetBody').querySelector('#usageScopeDetails');
  if (details.querySelectorAll('progress').length || (details.querySelector('.rank-row') && !details.querySelector('.rank-bar-track'))) issues.push('模型进度条未统一');
  const labels=Array.from(svg.querySelectorAll('.trend-x-label,.trend-date-mark rect')).filter(visible).map(box).sort((a,b)=>a.left-b.left);
  if (labels.length<6 || labels.some((r,i)=>i && r.left<labels[i-1].right)) issues.push('日期标签缺失或重叠');
  return issues;
}
async function verify(browser,origin) {
  let next=0, partial='';
  const pending=new Map(), errors=[];
  browser.stdio[4].setEncoding('utf8').on('data',chunk=>{
    const messages=(partial+chunk).split('\0');
    partial=messages.pop();
    for (const raw of messages) {
      const msg=JSON.parse(raw);
      if (msg.method==='Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
      if (msg.method==='Runtime.consoleAPICalled' && msg.params.type==='error') errors.push(msg.params.args.map(a=>a.value??a.description).join(' '));
      if (msg.method==='Log.entryAdded' && msg.params.entry.level==='error') errors.push(msg.params.entry.text+' '+(msg.params.entry.url||''));
      if (pending.has(msg.id)) {pending.get(msg.id)(msg); pending.delete(msg.id);}
    }
  });
  async function call(method,params={},sessionId) {
    const id=++next;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{pending.delete(id);reject(Error('浏览器响应超时 '+method));},9000);
      pending.set(id,msg=>{clearTimeout(timer);if (msg.error) reject(Error(msg.error.message));else resolve(msg.result);});
      browser.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
    });
  }
  const {targetId}=await call('Target.createTarget',{url:'about:blank'});
  const {sessionId}=await call('Target.attachToTarget',{targetId,flatten:true});
  const dev=(method,params)=>call(method,params,sessionId);
  async function evaluate(expression) {
    const {result,exceptionDetails}=await dev('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }
  const activeRoot=()=>'(document.querySelector(".usage-mobile-drawer.is-open .usage-mobile-sheet-body")||document.querySelector(".usage-detail-pane")||document.querySelector("#sheetBody"))';
  const one=selector=>activeRoot()+'.querySelector('+JSON.stringify(selector)+')';
  const globalOne=selector=>'document.querySelector('+JSON.stringify(selector)+')';
  const point=i=>'.chart-pt[data-day-idx="'+i+'"]';
  async function expect(expression,label) {
    for (const deadline=Date.now()+4000;Date.now()<deadline;) {
      if (errors.length) throw Error(errors.join('\n'));
      if (await evaluate(expression)) return;
      await pause(30);
    }
    throw Error('等待超时 '+label+' '+expression);
  }
  let touch=false;
  let mobileSheet=false;
  async function position(selector, global=false) {
    const target=global?globalOne(selector):one(selector);
    return evaluate(`(()=>{const e=${target};e.scrollIntoView({block:'nearest',inline:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
  }
  async function click(selector, global=false) {
    let pos=await position(selector, global);
    if (touch) {
      await dev('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[pos]});
      await dev('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    } else {
      await dev('Input.dispatchMouseEvent',{type:'mouseMoved',...pos});
      // 鼠标移动可能触发布局或悬停位移，按下前重新读取最终坐标，避免点击落到原位置。
      pos=await position(selector, global);
      for (const type of ['mousePressed','mouseReleased']) await dev('Input.dispatchMouseEvent',{type,...pos,button:'left',clickCount:1});
    }
  }
  async function capture(name) {
    await evaluate('document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))');
    await evaluate(one('.usage-trend-card')+'.scrollIntoView({block:"nearest"})');
    const visible=await evaluate(`(()=>{const r=${one('.usage-trend-card')}.getBoundingClientRect(), b=${activeRoot()}.getBoundingClientRect();
      return r.top>=Math.max(0,b.top)-1 && r.bottom<=Math.min(innerHeight,b.bottom)+1;})()`);
    assert.ok(visible,name+' 趋势卡未完整进入弹窗可视区');
    assert.equal(await evaluate(one('.trend-preview')+'.hidden'),name!=='desktop-light-hover');
    const {data}=await dev('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
    await fs.writeFile(path.join(screenshots,name+'.png'),Buffer.from(data,'base64'));
  }
  async function range(days) {
    const sel='[data-usage-days="'+days+'"]';
    await settle(sel);
    await click(sel);
    await expect(`${activeRoot()}.querySelectorAll('.chart-pt').length===${days}`,'周期 '+days);
  }
  async function measureTrendBox() {
    return evaluate(`(()=>{
      const panel=${one('#chartHoverLabel')};
      const svg=${one('svg.usage-chart')};
      const head=${one('.trend-panel-head')};
      const sub=${one('.trend-stat-tokens-sub')};
      const selected=${one('.trend-selected')};
      const preview=${one('.trend-preview')};
      const card=${one('.usage-trend-card')};
      const scroller=${activeRoot()};
      const p=panel.getBoundingClientRect(), s=svg.getBoundingClientRect(), h=head.getBoundingClientRect();
      const sb=sub ? sub.getBoundingClientRect() : null;
      const selS=getComputedStyle(selected), preS=getComputedStyle(preview);
      return {
        panelH:p.height, panelTop:p.top + scroller.scrollTop,
        svgTop:s.top + scroller.scrollTop, svgH:s.height,
        scrollTop:scroller.scrollTop,
        headH:h.height,
        subH:sb?sb.height:0,
        subText:sub?sub.textContent.trim():'',
        cardH:card.getBoundingClientRect().height,
        selBorder:selS.borderTopWidth+'/'+selS.borderBottomWidth,
        preBorder:preS.borderTopWidth+'/'+preS.borderBottomWidth,
        selH:selected.getBoundingClientRect().height,
        preH:preview.hidden?null:preview.getBoundingClientRect().height,
        headScrollW:head.scrollWidth, headClientW:head.clientWidth,
        splitScrollW:${one('.trend-split')}.scrollWidth, splitClientW:${one('.trend-split')}.clientWidth,
        subScrollW:sub?sub.scrollWidth:0, subClientW:sub?sub.clientWidth:0,
      };
    })()`);
  }
  function assertNoJump(base, next, label) {
    assert.ok(Math.abs(next.panelH - base.panelH) <= 0.5, `${label} #chartHoverLabel 高度漂移: ${base.panelH} -> ${next.panelH}`);
    assert.ok(Math.abs(next.svgTop - base.svgTop) <= 0.5, `${label} svg.usage-chart top 漂移: ${base.svgTop} -> ${next.svgTop} (scrollTop ${base.scrollTop}->${next.scrollTop}, panelH ${base.panelH}->${next.panelH}, headH ${base.headH}->${next.headH}, subH ${base.subH}->${next.subH})`);
    assert.ok(Math.abs(next.headH - base.headH) <= 0.5, `${label} .trend-panel-head 高度漂移: ${base.headH} -> ${next.headH}`);
    assert.ok(next.subH > 0 && Math.abs(next.subH - base.subH) <= 0.5, `${label} .trend-stat-tokens-sub 高度漂移: ${base.subH} -> ${next.subH}`);
    assert.equal(next.preBorder, next.selBorder, `${label} .trend-preview 与 .trend-selected 边框不一致: ${next.preBorder} vs ${next.selBorder}`);
    if (next.preH !== null) assert.ok(Math.abs(next.preH - next.selH) <= 0.5, `${label} .trend-preview 与 .trend-selected 高度不一致: ${next.preH} vs ${next.selH}`);
    assert.ok(next.headScrollW <= next.headClientW, `${label} .trend-panel-head 溢出: ${next.headScrollW} > ${next.headClientW}`);
    assert.ok(next.splitScrollW <= next.splitClientW, `${label} .trend-split 溢出: ${next.splitScrollW} > ${next.splitClientW}`);
    assert.ok(next.subScrollW <= next.subClientW, `${label} .trend-stat-tokens-sub 溢出: ${next.subScrollW} > ${next.subClientW}`);
  }
  async function verifyHoverStability(indices, daysLabel, label) {
    await settle('.usage-trend-card');
    await evaluate(one('.usage-trend-card')+'.scrollIntoView({block:"center"})');
    await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    const base = await measureTrendBox();
    assert.match(base.subText, /^今日 .+ (较昨日|昨日 0|暂无对比数据)/, `${label} 汇总态副行文案异常: ${base.subText}`);
    for (const idx of indices) {
      await dev('Input.dispatchMouseEvent',{type:'mouseMoved',...await position(point(idx)+' .trend-hit')});
      await expect(one('.usage-chart.is-hovering')+' && !'+one('.trend-preview')+'.hidden', `${label} 悬停第 ${idx} 天`);
      await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      const hovered = await measureTrendBox();
      assertNoJump(base, hovered, `${label} 悬停[${idx}]`);
      if (idx === 0) assert.match(hovered.subText, new RegExp(`^占${daysLabel}天 .+ 周期首日$`), `${label} 首日文案异常: ${hovered.subText}`);
      else assert.match(hovered.subText, new RegExp(`^占${daysLabel}天 .+ (较前日|前日 0)`), `${label} 单日文案异常: ${hovered.subText}`);
    }
    await dev('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:1});
    await expect('!'+one('.usage-chart.is-hovering')+' && '+one('.trend-preview')+'.hidden', `${label} 移出恢复`);
    await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    assertNoJump(base, await measureTrendBox(), `${label} 移出后`);
    // 点击锁定单日 -> 校验高度 -> 再返回汇总
    const lockIdx = indices[Math.min(1, indices.length - 1)];
    await click(point(lockIdx)+' .trend-hit');
    await expect(one(point(lockIdx))+'.getAttribute("aria-pressed")==="true"', `${label} 点击锁定`);
    await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    assertNoJump(base, await measureTrendBox(), `${label} 锁定[${lockIdx}]`);
    // 锁定状态下悬停另一天
    const altIdx = indices.find(i => i !== lockIdx);
    if (altIdx !== undefined) {
      await dev('Input.dispatchMouseEvent',{type:'mouseMoved',...await position(point(altIdx)+' .trend-hit')});
      await expect(one('.usage-chart.is-hovering')+' && !'+one('.trend-preview')+'.hidden', `${label} 锁定态预览第 ${altIdx} 天`);
      await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
      assertNoJump(base, await measureTrendBox(), `${label} 锁定态悬停[${altIdx}]`);
      await dev('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:1});
      await expect('!'+one('.usage-chart.is-hovering')+' && '+one('.trend-preview')+'.hidden', `${label} 锁定态移出`);
    }
    await click('[data-usage-clear-day]');
    await expect(one('.trend-selected')+'.textContent==="'+daysLabel+'天汇总"', `${label} 返回汇总`);
    await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    assertNoJump(base, await measureTrendBox(), `${label} 返回汇总后`);
  }
  async function openSheet(empty=false) {
    await dev('Page.navigate',{url:origin+(empty?'/?empty=1':'/')});
    await expect(`document.readyState==='complete' && ${globalOne('#topUsageBtn')}`,'首页');
    const topVisible=await evaluate(`(()=>{const b=${globalOne('#topUsageBtn')};const r=b.getBoundingClientRect(),s=getComputedStyle(b);return s.display!=='none'&&s.visibility!=='hidden'&&r.width>0&&r.height>0&&!b.closest('[hidden]');})()`);
    if(topVisible){await settle('#topUsageBtn',true);await click('#topUsageBtn',true);}
    else await evaluate(globalOne('#topUsageBtn')+'.click()');
    await expect(globalOne('[data-usage-workbench]')+' && '+globalOne('[data-usage-select="overview"]'),'用量工作台');
    if (mobileSheet) {
      await settle('[data-usage-select="overview"]',true);
      await click('[data-usage-select="overview"]',true);
      await expect(globalOne('.usage-mobile-drawer.is-open .usage-trend-card'),'手机端总览抽屉');
    } else {
      await expect(one('.usage-trend-card'),'桌面端趋势卡');
    }
    // 消耗排行只保留按模型/按账号，默认选中按模型。
    await expect(`!${activeRoot()}.querySelector('[data-usage-rank-tab="service"]') && `+one('[data-usage-rank-tab="model"]')+'.classList.contains("is-active")','默认模型排行激活');
    await expect(`!${activeRoot()}.querySelector('.usage-head-scope')`,'已移除全部服务标签');
    await expect(one('.chart-pt'),'日期列');
    await evaluate('document.fonts.ready.then(()=>true)');
  }
  // 手机端弹窗贴底且有入场动画，额度数据到达后还会长高；等元素位置稳定后再点，避免触点落空。
  async function settle(selector, global=false) {
    const target=global?globalOne(selector):one(selector);
    const stable=await evaluate(`(async()=>{let last='';for(let i=0;i<60;i++){
      const finite=document.getAnimations().filter(a=>a.playState==='running' && a.effect?.getComputedTiming().endTime!==Infinity);
      await Promise.all(finite.map(a=>a.finished.catch(()=>{})));
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const r=${target}?.getBoundingClientRect(), key=r?[r.x,r.y,r.width,r.height].join():'';
      if (key && key===last) return true;
      last=key;
    }return false;})()`);
    assert.ok(stable,selector+' 位置未稳定');
  }
  // 明细页独立截图，避免套用趋势卡完整入屏的断言而把排行与计费表挤出视野。
  async function captureDetails(name) {
    await evaluate('document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))');
    const {data}=await dev('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
    await fs.writeFile(path.join(screenshots,name+'.png'),Buffer.from(data,'base64'));
  }
  async function expandBillDetails() {
    const summarySelector = '#usageScopeDetails .usage-bill-details summary';
    await settle(summarySelector);
    await evaluate(one(summarySelector)+'.scrollIntoView({block:"center",inline:"nearest"})');
    // 滚动后等待弹窗排版稳定，并确认指针中心点命中摘要，避免真实点击落到遮挡层。
    await settle(summarySelector);
    assert.ok(await evaluate(`(()=>{const e=${one(summarySelector)},r=e.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return Boolean(hit&&(hit===e||e.contains(hit)));})()`),'计费明细摘要未滚入可点击区域');
    await click(summarySelector);
    await expect(one('#usageScopeDetails .usage-bill-details')+'.open','展开模型计费明细');
  }
  async function auditModelCacheDetails(label) {
    assert.equal(await evaluate(`${activeRoot()}.querySelectorAll("#usageScopeDetails .rank-row").length`),rankRowsForCache,'模型行数稳定');
    assert.ok(await evaluate(`Array.from(${activeRoot()}.querySelectorAll('#usageScopeDetails .rank-row')).every(row=>{
      const pills=row.querySelectorAll('.model-cache-pill');
      return pills.length===1 && /^缓存 \\d+\\.\\d%$/.test(pills[0].textContent.trim());
    })`),label+' 每个模型行均显示有效缓存率胶囊');
    assert.doesNotMatch(await evaluate(one('#usageScopeDetails')+'.textContent'),/NaN/,label+' 缓存率不含 NaN');
    assert.equal(await evaluate(`Array.from(${activeRoot()}.querySelectorAll('#usageScopeDetails .usage-bill-details thead th')).filter(th=>th.textContent.trim()==='缓存率').length`),1,label+' 计费表含缓存率列');
    assert.ok(await evaluate(`(()=>{const rows=Array.from(${activeRoot()}.querySelectorAll('#usageScopeDetails .usage-bill-details tbody tr'));
      return rows.length>0 && rows.every(row=>Array.from(row.querySelectorAll('td')).some(cell=>/^\\d+\\.\\d%$/.test(cell.textContent.trim())));})()`),label+' 各模型计费行均含百分比');
    assert.ok(await evaluate(`${activeRoot()}.scrollWidth<=${activeRoot()}.clientWidth`),label+' 展开明细不撑爆弹窗横向滚动');
    assert.deepEqual(await evaluate('('+auditLayout+')()'),[],label+' 展开明细无横向溢出或文字裁切');
  }
  for (const domain of ['Runtime','Log','Page','Network']) await dev(domain+'.enable');
  await dev('Network.setBypassServiceWorker',{bypass:true});
  await dev('Page.addScriptToEvaluateOnNewDocument',{source:"try{localStorage.setItem('tailai:onboarding:v1',JSON.stringify({status:'skipped',at:1}))}catch(e){}"});
  for (const [width,height] of viewports) {
    touch=width<=1024;
    mobileSheet=width<=860;
    await dev('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:touch});
    await dev('Emulation.setTouchEmulationEnabled',{enabled:touch});
    await dev('Storage.clearDataForOrigin',{origin,storageTypes:'all'});
    await openSheet();
    for (const theme of ['light','dark']) {
      if (theme==='dark') {
        await evaluate(globalOne('#themeBtn')+'.click()');
        if (await evaluate(globalOne('#sheetOverlay')+'.hidden')) await openSheet();
      }
      await expect('document.documentElement.dataset.theme==='+JSON.stringify(theme),theme);
      await dev('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:1});
      // 默认不选中任何日期，趋势卡与下方明细均展示 7 天汇总。
      await expect(one('.trend-preview')+'.hidden && '+one('.trend-selected')+'.textContent==="7天汇总"','默认周期汇总');
      assert.ok(await evaluate(one('.trend-selected')+'.classList.contains("is-summary")'),'汇总胶囊样式');
      // 未选日期时直接展示周期汇总指标，不再隐藏指标只留占位提示。
      assert.equal(await evaluate(one('.trend-metrics')+'.hidden'),false);
      assert.equal(await evaluate(one('.usage-trend-hint')+'===null'),true);
      const summaryMetrics=await evaluate(one('.trend-metrics')+'.textContent');
      assert.ok(summaryMetrics.includes('Tokens') && summaryMetrics.includes('等效费用') && summaryMetrics.includes('对话轮次'),'未选日期展示统一三格概览');
      assert.ok(summaryMetrics.includes('缓存命中率') && summaryMetrics.includes('今日') && /较昨日/.test(summaryMetrics),'统一概览含缓存命中率与今日环比');
      assert.equal(await evaluate(`${activeRoot()}.querySelectorAll("#chartHoverLabel.usage-unified-overview").length`),1,'图下仅保留一个统一概览');
      assert.equal(await evaluate(`${activeRoot()}.querySelectorAll(".usage-trend-card .trend-stat").length`),3,'统一概览固定三格联动指标');
      assert.equal(await evaluate(`${activeRoot()}.querySelectorAll(".usage-summary-kpis").length`),0,'顶部不再重复渲染摘要 KPI');
      assert.equal(await evaluate(`${activeRoot()}.querySelectorAll("#usageScopeDetails .chart-card .chart-card").length`),0,'计费明细不再重复嵌套卡片');
      assert.ok(summaryMetrics.includes('2310.04M') || summaryMetrics.includes('2.31B') || /\d+\.\d{2}[MB]/.test(summaryMetrics),'汇总指标含周期数字');
      assert.equal(await evaluate(`${activeRoot()}.querySelectorAll("[data-usage-rank-tab]").length`),3,'保留按模型/按服务/按账号三个页签');
      assert.equal(await evaluate(one('[data-usage-rank-tab="model"]')+'.textContent'),'按模型');
      assert.equal(await evaluate(one('[data-usage-rank-tab="engine"]')+'.textContent'),'按服务');
      assert.equal(await evaluate(one('[data-usage-rank-tab="account"]')+'.textContent'),'按账号');
      assert.equal(await evaluate(one('[data-usage-clear-day]')+'.hidden'),true);
      assert.equal(await evaluate(one('.chart-pt.is-locked')+'===null'),true);
      const swatches=await evaluate(`Array.from(${activeRoot()}.querySelectorAll('.usage-legend span'),s=>getComputedStyle(s,'::before').backgroundColor)`);
      assert.deepEqual(swatches,theme==='light'?['rgb(205, 216, 251)','rgb(79, 99, 235)','rgb(16, 185, 129)','rgb(217, 119, 6)']:
        ['rgb(52, 52, 52)','rgb(215, 215, 215)','rgb(63, 185, 122)','rgb(224, 165, 74)']);
      assert.equal(await evaluate(one('.trend-peak-meta')+'.textContent'),'峰值 585.00M Tokens · $178.32');
      // 超过十亿的合计须换用 B 单位，不能出现 2310.xxM 这类四位整数的 M 值。
      assert.match(await evaluate(one('#chartHoverLabel.usage-unified-overview')+'.textContent'),/\d+\.\d{2}B/);
      assert.doesNotMatch(await evaluate(activeRoot()+'.textContent'),/(^|[^\d.])\d{4}\.\d+M/);
      const scopeText=()=>evaluate(one('#usageScopeDetails')+'.textContent');
      const summaryScope=await scopeText();
      assert.ok(summaryScope.includes('7天汇总') && /gpt[-\s]5\.4/i.test(summaryScope) && /claude[-\s]opus[-\s]4[.\-]6/i.test(summaryScope),'汇总明细含全部模型');
      assert.deepEqual(await evaluate('('+auditLayout+')()'),[]);
      const shot7={1440:'desktop-'+theme+'-7d',1024:theme==='light'&&'ipad-land-light',820:theme==='dark'&&'ipad-port-dark',390:theme==='light'&&'mobile-light-7d'}[width];
      if (shot7) await capture(shot7);
      // 核心防跳动回归：默认汇总 -> 多柱悬停预览 -> 移出恢复 -> 点击锁定 -> 锁定态悬停 -> 返回汇总。
      await verifyHoverStability([0, 1, 3, 5, 6], 7, `${width}×${height} ${theme} 7d`);
      // 悬浮只预览，不改变已选范围。
      await dev('Input.dispatchMouseEvent',{type:'mouseMoved',...await position(point(5)+' .trend-hit')});
      await expect(one('.usage-chart.is-hovering')+' && '+one('.trend-preview')+'.textContent==="预览 12-06"','悬浮');
      assert.match(await evaluate(one('#chartHoverLabel.usage-unified-overview .trend-stat-tokens strong')+'.textContent'),/353/, '悬浮概览 Tokens 联动到预览日');
      assert.equal(await evaluate(one('.trend-selected')+'.textContent'),'7天汇总','悬浮概览不改变已选范围');
      await expect('getComputedStyle('+one('.trend-bar:not(.is-current)')+').opacity==="0.42"','非当前列淡化');
      if (width===1440 && theme==='light') await capture('desktop-light-hover');
      await dev('Input.dispatchMouseEvent',{type:'mouseMoved',...await position('.chart-head strong')});
      await expect('!'+one('.usage-chart.is-hovering')+' && '+one('.trend-preview')+'.hidden && '+one('.trend-selected')+'.textContent==="7天汇总"','移出恢复');
      // 点击锁定单日后，下方明细切换到当天，头部范围标记仍保持全引擎。
      await click(point(3)+' .trend-hit');
      await expect(one('.trend-selected')+'.textContent==="已选 12-04"','点击锁定');
      assert.equal(await evaluate(one('.trend-totals')+'.textContent'),'');
      assert.equal(await evaluate(one('[data-usage-clear-day]')+'.textContent'),'返回汇总');
      assert.equal(await evaluate(one('[data-usage-clear-day]')+'.hidden'),false);
      assert.equal(await evaluate(one('#usageScopeDetails .usage-scope-badge')+'.textContent'),'12-04');
      const dayScope=await scopeText();
      assert.ok(/claude[-\s]opus[-\s]4[.\-]6/i.test(dayScope) && !/gpt[-\s]5\.4/i.test(dayScope),'单日明细仅含当天模型');
      // 选中单日后「按账号」只展示当天账号，且 32 位纯 hex 账号名兜底为已删除账号。
      await evaluate(one('[data-usage-rank-tab="account"]')+'.click()');
      await expect(one('[data-usage-rank-tab="account"]')+'.classList.contains("is-active")','切换按账号');
      const dayAccountScope=await scopeText();
      assert.ok(dayAccountScope.includes('账号-12-04'),'单日账号排行包含当天账号');
      assert.ok(!dayAccountScope.includes('账号-12-03'),'单日账号排行不含其他日期账号');
      assert.ok(dayAccountScope.includes('已删除账号') && !dayAccountScope.includes('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),'32 位 hex 账号名兜底为已删除账号');
      await evaluate(one('[data-usage-rank-tab="model"]')+'.click()');
      await expect(one('[data-usage-rank-tab="model"]')+'.classList.contains("is-active")','切回按模型');
      assert.deepEqual(await evaluate('('+auditLayout+')()'),[]);
      if (width===1440 && theme==='light') await capture('desktop-light-day-selected');
      if (width===390 && theme==='light') await capture('mobile-light-day-selected');
      // 再点同一天取消选择，回到周期汇总。
      await click(point(3)+' .trend-hit');
      await expect(one('.trend-selected')+'.textContent==="7天汇总"','再次点击取消');
      assert.equal(await evaluate(one('[data-usage-clear-day]')+'.hidden'),true);
      const restoredScope=await scopeText();
      assert.ok(restoredScope.includes('7天汇总') && /gpt[-\s]5\.4/i.test(restoredScope),'取消后明细恢复汇总');
      await evaluate(one(point(2))+'.focus({preventScroll:true})');
      for (const type of ['keyDown','keyUp']) await dev('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
      await expect(one('.trend-selected')+'.textContent==="已选 12-03"','键盘锁定');
      await click('[data-usage-clear-day]');
      await expect(one('.trend-selected')+'.textContent==="7天汇总"','查看汇总');
      await range(30);
      await expect(one('.trend-selected')+'.textContent==="30天汇总"','30 天汇总');
      assert.deepEqual(await evaluate('('+auditLayout+')()'),[]);
      await verifyHoverStability([0, 23, 24, 28, 29], 30, `${width}×${height} ${theme} 30d`);
      // 逐日锁定后立即按实际字体测量全部刻度，另实点一个未被抽样的中间日。
      const collisions=await evaluate(`(()=>{const failures=[];for(const p of ${activeRoot()}.querySelectorAll('.chart-pt')){
        p.dispatchEvent(new KeyboardEvent('keydown',{key:' ',bubbles:true}));
        const issues=(${auditLayout})();if(issues.length||p.getAttribute('aria-pressed')!=='true') failures.push([p.dataset.dayIdx,issues]);
      }return failures;})()`);
      assert.deepEqual(collisions,[]);
      // 中间日若已被锁定，再点会取消，所以先回到汇总再点。
      if (await evaluate(one(point(14))+'.getAttribute("aria-pressed")==="true"')) {
        await click('[data-usage-clear-day]');
        await expect(one('.trend-selected')+'.textContent==="30天汇总"','30 天先回汇总');
      }
      await click(point(14)+' .trend-hit');
      await expect(one(point(14))+'.getAttribute("aria-pressed")==="true"','30 天中间日');
      assert.equal(await evaluate('getComputedStyle('+one('.chart-pt:not(.is-current) .trend-node')+').opacity'),'0');
      if (width===1440 && theme==='light') await capture('desktop-light-30d');
      if (width===390 && theme==='dark') await capture('mobile-dark-30d');
      await click('[data-usage-clear-day]');
      await expect(one('.trend-selected')+'.textContent==="30天汇总"','30 天返回汇总');
      await range(7);
      await expect(one('.trend-selected')+'.textContent==="7天汇总"','切回 7 天汇总');
      // 真实有数据的统计页验证滚动后的弹窗重开归零。
      const body=activeRoot();
      await evaluate(`${body}.scrollTop=200`);
      if (mobileSheet && await evaluate(`Boolean(${globalOne('.usage-mobile-drawer.is-open')})`)) {
        await click('.usage-mobile-drawer.is-open .usage-mobile-close[aria-label="返回目录"]',true);
        await expect(`!${globalOne('.usage-mobile-drawer.is-open')}`,'收起手机总览抽屉');
      }
      await click('#sheetCloseBtn',true);
      await expect(globalOne('#sheetOverlay')+'.hidden','关闭用量弹窗');
      const reopenVisible=await evaluate(`(()=>{const b=${globalOne('#topUsageBtn')};const r=b.getBoundingClientRect(),s=getComputedStyle(b);return s.display!=='none'&&s.visibility!=='hidden'&&r.width>0&&r.height>0&&!b.closest('[hidden]');})()`);
      if (reopenVisible) { await settle('#topUsageBtn',true); await click('#topUsageBtn',true); }
      else await evaluate(globalOne('#topUsageBtn')+'.click()');
      await expect(`!${globalOne('#sheetOverlay')}.hidden && Boolean(${globalOne('[data-usage-workbench]')})`,'重开用量弹窗');
      if (mobileSheet) {
        await settle('[data-usage-select="overview"]',true);
        await click('[data-usage-select="overview"]',true);
        await expect(globalOne('.usage-mobile-drawer.is-open .usage-trend-card'),'重开手机总览抽屉');
      } else {
        await expect(one('.chart-pt'),'重开统计页');
      }
      assert.equal(await evaluate(body+'.scrollTop'),0);
      await dev('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:1});
      assert.deepEqual(errors,[]);
      console.log(width+'×'+height+' '+theme+' 通过');
    }
  }
  // 额外保存浅色桌面明细页，供人工检查模型分布与 Top 8 进度条。
  touch=false;
  mobileSheet=false;
  await dev('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await dev('Emulation.setTouchEmulationEnabled',{enabled:false});
  await dev('Storage.clearDataForOrigin',{origin,storageTypes:'all'});
  await openSheet();
  if (await evaluate('document.documentElement.dataset.theme!=="light"')) await evaluate(globalOne('#themeBtn')+'.click()');
  await expect(one('.trend-selected')+'.textContent==="7天汇总"','明细页默认汇总');
  await evaluate(one('#usageScopeDetails')+'.scrollIntoView({block:"start"})');
  await evaluate('document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))');
  const rankRowsForCache=await evaluate(`${activeRoot()}.querySelectorAll("#usageScopeDetails .rank-row").length`);
  const rankTracks=await evaluate(`${activeRoot()}.querySelectorAll("#usageScopeDetails .rank-bar-track").length`);
  assert.ok(rankRowsForCache>=4,'模型分布至少 4 行');
  assert.equal(rankTracks,rankRowsForCache,'每个模型行均有对应进度条');
  assert.equal(await evaluate(`${activeRoot()}.querySelectorAll("#usageScopeDetails progress").length`),0);
  await expandBillDetails();
  await auditModelCacheDetails('桌面浅色明细');
  // 页面触底后排行无法继续顶到弹窗顶部，校验其完整落入可视区，与展开计费表同屏入镜。
  await evaluate(one('.model-rank')+'.scrollIntoView({block:"start"})');
  await evaluate('new Promise(r=>requestAnimationFrame(r))');
  assert.ok(await evaluate(`(()=>{const b=${activeRoot()}.getBoundingClientRect(),r=${one('.model-rank')}.getBoundingClientRect();
    return r.top>=Math.max(0,b.top)-1 && r.bottom<=Math.min(innerHeight,b.bottom)+1;})()`),'桌面明细排行完整位于弹窗可视区');
  assert.ok(await evaluate(`(()=>{const b=${activeRoot()}.getBoundingClientRect();
    return [${one('.usage-bill-details summary')},${one('.usage-bill-details tbody tr')}].every(e=>{const r=e.getBoundingClientRect();
      return r.top>=Math.max(0,b.top)-1 && r.bottom<=Math.min(innerHeight,b.bottom)+1;});})()`),'桌面展开计费表与排行同屏可见');
  await captureDetails('desktop-light-details');
  // 手机端浅色明细单独复核，排行胶囊不得横向裁切，展开表格不得撑破弹窗。
  touch=true;
  mobileSheet=true;
  await dev('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await dev('Emulation.setTouchEmulationEnabled',{enabled:true});
  await dev('Storage.clearDataForOrigin',{origin,storageTypes:'all'});
  await openSheet();
  if (await evaluate('document.documentElement.dataset.theme!=="light"')) await evaluate(globalOne('#themeBtn')+'.click();');
  await expect('document.documentElement.dataset.theme==="light"','手机明细浅色主题');
  await evaluate(one('#usageScopeDetails')+'.scrollIntoView({block:"start"})');
  await evaluate(one('.model-rank')+'.scrollIntoView({block:"start"})');
  await expandBillDetails();
  await auditModelCacheDetails('手机浅色明细');
  await evaluate(one('.model-rank')+'.scrollIntoView({block:"start"})');
  assert.ok(await evaluate(`(()=>{const b=${activeRoot()}.getBoundingClientRect(),top=Math.max(0,b.top),bottom=Math.min(innerHeight,b.bottom);
    const pills=Array.from(${activeRoot()}.querySelectorAll('#usageScopeDetails .rank-row .model-cache-pill'));
    return pills.length>0 && pills.every(pill=>{const r=pill.getBoundingClientRect(),s=getComputedStyle(pill);
      return s.display!=='none' && s.visibility!=='hidden' && r.width>0 && r.height>0 && r.left>=-.5 && r.right<=innerWidth+.5 && pill.scrollWidth<=pill.clientWidth;
    }) && pills.some(pill=>{const r=pill.getBoundingClientRect();return r.top>=top-1 && r.bottom<=bottom+1;});})()`),'手机缓存率胶囊可见且不裁切');
  await captureDetails('mobile-light-details');
  await dev('Storage.clearDataForOrigin',{origin,storageTypes:'all'});
  await openSheet(true);
  await expect(one('.trend-peak-meta')+'.textContent==="暂无消耗"','全零样本');
  for (const days of [7,30]) {
    if (days===30) await range(days);
    await expect(one('.trend-selected')+'.textContent==='+JSON.stringify(days+'天汇总'),'全零默认汇总 '+days);
    assert.equal(await evaluate(`${activeRoot()}.querySelectorAll(".trend-grid").length`),4);
    assert.equal(await evaluate(`${activeRoot()}.querySelectorAll(".trend-bar rect").length`),0);
    assert.ok(await evaluate(one('.trend-line.is-zero')+' && !/NaN|Infinity/.test('+one('.usage-chart')+'.outerHTML)'));
    assert.deepEqual(await evaluate('('+auditLayout+')()'),[]);
  }
  assert.deepEqual(errors,[]);
  console.log('全零边界通过，12 张截图保存在 '+screenshots);
}
async function main() {
  const {server,close}=fixtureServer();
  await fs.mkdir(screenshots,{recursive:true});
  const profile=await fs.mkdtemp(path.join(os.tmpdir(),'usage-trend-chromium-'));
  let browser;
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    browser=spawn(process.env.CHROMIUM_BIN || '/tmp/chromium',['--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage',
      '--disable-background-networking','--remote-debugging-pipe','--user-data-dir='+profile,'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
    await once(browser,'spawn');
    await verify(browser,'http://127.0.0.1:'+server.address().port);
  } finally {
    if (browser?.pid && browser.exitCode===null && !browser.signalCode) {
      const stopped=once(browser,'close');
      browser.kill('SIGKILL');
      await stopped;
    }
    close();
    await fs.rm(profile,{recursive:true,force:true,maxRetries:3});
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
