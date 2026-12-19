'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
function createVmElement(tag = 'div') {
  const attrs = {}, dataset = {}, children = [], listeners = new Map();
  const classes = () => new Set(String(element.className || '').split(/\s+/).filter(Boolean));
  const element = {
    tagName: tag.toUpperCase(), id: '', className: '', textContent: '', style: {}, dataset, children,
    parentNode: null, hidden: false, scrollTop: 0, open: false, innerHTML: '',
    classList: {
      add: (...names) => { const values = classes(); names.forEach(name => values.add(name)); element.className = [...values].join(' '); },
      remove: (...names) => { const values = classes(); names.forEach(name => values.delete(name)); element.className = [...values].join(' '); },
      contains: name => classes().has(name),
      toggle: (name, on) => { const values = classes(), next = on === undefined ? !values.has(name) : Boolean(on); next ? values.add(name) : values.delete(name); element.className = [...values].join(' '); return next; },
    },
    setAttribute(name, value) { attrs[name] = String(value); if (name === 'id') element.id = String(value); if (name === 'class') element.className = String(value); if (name.startsWith('data-')) dataset[name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = String(value); },
    getAttribute: name => Object.hasOwn(attrs, name) ? attrs[name] : null,
    removeAttribute(name) { delete attrs[name]; },
    appendChild(child) { child.parentNode?.removeChild?.(child); child.parentNode = element; children.push(child); return child; },
    append(...nodes) { nodes.forEach(child => element.appendChild(child)); },
    removeChild(child) { const index = children.indexOf(child); if (index >= 0) children.splice(index, 1); child.parentNode = null; return child; },
    remove() { element.parentNode?.removeChild?.(element); },
    contains(node) { for (let current = node; current; current = current.parentNode) if (current === element) return true; return false; },
    matches(selector) {
      return String(selector).split(',').some(part => {
        const value = part.trim();
        if (value.startsWith('.')) return element.classList.contains(value.slice(1));
        if (value.startsWith('#')) return element.id === value.slice(1);
        const attr = value.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
        if (attr) return Object.hasOwn(attrs, attr[1]) && (attr[2] === undefined || attrs[attr[1]] === attr[2]);
        const dot = value.indexOf('.');
        return dot >= 0 ? element.tagName === value.slice(0, dot).toUpperCase() && element.classList.contains(value.slice(dot + 1)) : element.tagName === value.toUpperCase();
      });
    },
    querySelectorAll(selector) { const found = []; const visit = node => { for (const child of node.children) { if (child.matches(selector)) found.push(child); visit(child); } }; visit(element); return found; },
    querySelector: selector => element.querySelectorAll(selector)[0] || null,
    addEventListener(type, listener) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(listener); },
    removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
    focus() {},
  };
  return element;
}
const source = fs.readFileSync(require.resolve('../static/app.js'), 'utf8');
const detailsEl = {innerHTML:''};
const nodes = {sheetBody:createVmElement(), sheetOverlay:createVmElement(), sheetTitle:createVmElement(), usageScopeDetails:detailsEl};
nodes.sheetTitle.textContent = 'Usage';
const vmHead = createVmElement('head'), vmBody = createVmElement('body'), vmRoot = createVmElement('html');
vmRoot.append(vmHead, vmBody);
vmBody.append(nodes.sheetOverlay);
nodes.sheetOverlay.append(nodes.sheetBody);
const vmDocument = {
  getElementById: id => nodes[id] || vmRoot.querySelector('#' + id),
  createElement: tag => createVmElement(tag),
  querySelector: selector => vmRoot.querySelector(selector),
  querySelectorAll: selector => vmRoot.querySelectorAll(selector),
  addEventListener() {}, removeEventListener() {},
  head: vmHead, body: vmBody, documentElement: vmRoot, activeElement: null, hidden: false,
};
const requests = [];
const models = Array.from({length:10}, (_, index)=>({model:`模型${index}`, engine:index%2?'pi':'agy', tokens:100-index, cost_usd:index}));
const daily = [{date:'12-01',tokens:100,input_tokens:80,cached_tokens:20,output_tokens:20,cost_usd:1,turns:2,
    by_engine:[{engine:'agy',turns:2,avg_ms:200,tokens:100,share_pct:100,cost_usd:1}],
    by_model:[{model:'模型0',engine:'agy',tokens:100,cost_usd:1,turns:2}]},
  {date:'12-02',tokens:50,input_tokens:30,cached_tokens:10,output_tokens:20,cost_usd:3,turns:1,
    by_engine:[{engine:'pi',turns:1,avg_ms:100,tokens:50,share_pct:100,cost_usd:3}],
    by_model:[{model:'模型1',engine:'pi',tokens:50,cost_usd:3,turns:1}]}];
const summary = days => {
  const analytics = {days, daily, totals:{total_tokens:days*10,today_tokens:50,input_tokens:110,cached_tokens:30,output_tokens:40,cost_usd:4,turns:3}, by_engine:['pi','agy'].map(engine=>({engine,turns:1,avg_ms:100,share_pct:50})), by_model:models};
  return {analytics, usage:analytics};
};
const vmWindow = {addEventListener() {}, removeEventListener() {}, innerWidth: 1440, innerHeight: 900, document: vmDocument,
  matchMedia: () => ({matches:false, addListener() {}, removeListener() {}}),
  requestIdleCallback: (callback, options) => setTimeout(() => callback({didTimeout:true, timeRemaining:() => 0}), Math.min(Number(options?.timeout) || 0, 0)),
  cancelIdleCallback: handle => clearTimeout(handle)};
const ctx = {navigator:{},window:vmWindow,console,queueMicrotask,AbortController,AbortSignal,
  setTimeout, clearTimeout, setInterval, clearInterval,
  localStorage:{getItem:()=>null,setItem(){},removeItem(){}}, document:vmDocument,
  request:async url=>{requests.push(url);const parsed=new URL(url,'http://test');return summary(Number(parsed.searchParams.get('days'))||7);}};
vm.runInNewContext(source.replace('  init();', `apiFetch=request; rememberModelChoice=syncControlsUI=closeSheet=showToast=()=>{};
  globalThis.installBudgetMocks=()=>{openSheet=title=>opened.push(title);refreshUsageView=async()=>true;refreshOverview=()=>globalThis.overviewUpdated=true;apiFetch=(...args)=>request(...args);};
  Object.assign(globalThis,{state,renderTrendSvg,renderTrendBar,updateTrendSelection,trendDates,niceScale,fmtTrendAxisTokens,fmtTrendAxisUsd,trendMonotoneCurve,usageDelta,modelCacheHitPct,renderModelCachePill,renderUsageRankingContent,handleUsageChoice,changeUsageDays,handleTrendEvent,modelBill,buildTurnTimeline,renderTurnTimeline,renderCard,renderCardForecastStrip,renderUsageSheetContent,renderProviderBudgetCard,renderProviderBudgets,renderBudgetInputs,readBudgetInputs,formatBudgetSinceShort,formatBudgetSinceFull,formatBudgetSinceInput,syncBudgetSinceUi,overviewQuotaRows,renderErrorCard,editProviderBudget,redrawUsageView,saveProviderBudgetForm,openUsageBudget,fmtTokens,resolveUsageScope});`),ctx);
const {state} = ctx;
const click = dataset=>assert.equal(ctx.handleUsageChoice({closest:()=>({dataset})}),true);
function testTrendLock() {
  const badge={}, preview={}, clearBtn={hidden:true}, totalsHint={}, headScope={textContent:'全引擎'}, metrics={};
  const nodes={'.trend-selected':badge,'.trend-preview':preview,'[data-usage-clear-day]':clearBtn,'.trend-totals':totalsHint,'.usage-head-scope':headScope,'.trend-metrics':metrics};
  const points=daily.map((day,index)=>{
    const classes=new Set(['chart-pt']);
    return {dataset:{trendIndex:index}, contains:()=>false, setAttribute(name,value){this[name]=value;},
      classList:{toggle:(name,on)=>on?classes.add(name):classes.delete(name),contains:name=>classes.has(name)}};
  });
  const svgClasses=new Set();
  const svg={contains:()=>false,classList:{toggle:(name,on)=>on?svgClasses.add(name):svgClasses.delete(name)}};
  const card={querySelector:selector=>selector==='#chartHoverLabel'?{querySelector:s=>nodes[s]}:(selector==='.usage-chart'?svg:(selector==='.usage-head-scope'?headScope:null)), querySelectorAll:()=>points};
  let clearMode=false;
  const target={closest:selector=>({'.usage-trend-card':card,'.usage-chart':svg,'.chart-pt':points[0],'[data-usage-clear-day]':clearMode?clearBtn:null})[selector]||null};
  const event=(type,extra={})=>ctx.handleTrendEvent({type,target,preventDefault(){},...extra});
  detailsEl.innerHTML='';
  // 初始默认未选中：悬停只预览，不改变选择状态
  assert.equal(state.usageSelectedDate,'');
  event('mouseover');
  assert.equal(state.usageSelectedDate,'');
  assert.equal(preview.textContent,'预览 12-01');
  assert.match(metrics.innerHTML,/\$1\.00/);
  assert.ok(svgClasses.has('is-hovering'));
  event('mouseout');
  assert.ok(!svgClasses.has('is-hovering'));
  assert.equal(preview.hidden,true);
  assert.match(metrics.innerHTML,/\$4\.00/);
  assert.equal(badge.textContent,'7天汇总');
  assert.equal(headScope.textContent,'全引擎');
  assert.equal(totalsHint.textContent,'点击日期柱查看单日');
  // 点击锁定 12-01，下方分布与模型排行原地联动
  event('click');
  assert.equal(state.usageSelectedDate,'12-01');
  assert.equal(badge.textContent,'已选 12-01');
  assert.equal(headScope.textContent,'全引擎');
  assert.equal(clearBtn.hidden,false);
  assert.equal(totalsHint.textContent,'');
  assert.equal(points[0]['aria-pressed'],'true');
  assert.equal(points[1]['aria-pressed'],'false');
  assert.match(detailsEl.innerHTML,/12-01/);
  assert.match(detailsEl.innerHTML,/模型0/);
  assert.doesNotMatch(detailsEl.innerHTML,/模型1/);
  // 再次点击同一日期取消选择，回到周期汇总
  event('click');
  assert.equal(state.usageSelectedDate,'');
  assert.equal(badge.textContent,'7天汇总');
  assert.equal(headScope.textContent,'全引擎');
  assert.equal(clearBtn.hidden,true);
  assert.equal(totalsHint.textContent,'点击日期柱查看单日');
  assert.equal(points[0]['aria-pressed'],'false');
  assert.match(detailsEl.innerHTML,/7天汇总/);
  assert.match(detailsEl.innerHTML,/模型9/);
  assert.match(detailsEl.innerHTML,/模型8/);
  // 键盘 Space 锁定、Escape 清空
  event('keydown',{key:' '});
  assert.equal(state.usageSelectedDate,'12-01');
  event('keydown',{key:'Escape'});
  assert.equal(state.usageSelectedDate,'');
  assert.equal(badge.textContent,'7天汇总');
  // 点击“查看汇总”按钮清空
  event('keydown',{key:' '});
  assert.equal(state.usageSelectedDate,'12-01');
  clearMode=true;
  event('click');
  clearMode=false;
  assert.equal(state.usageSelectedDate,'');
  assert.equal(badge.textContent,'7天汇总');
  assert.equal(headScope.textContent,'全引擎');
  assert.equal(clearBtn.hidden,true);
  // 30 天窗口缺失日期节点时仍可防御性更新
  const original=state.usageCache;
  state.usageCache={analytics:{daily:Array.from({length:30},(_,i)=>({...daily[0],date:String(i)}))}};
  const partialPoint={...points[0],querySelector:()=>null};
  const partialCard={querySelector:selector=>selector==='#chartHoverLabel'?{querySelector:s=>nodes[s]}:null,querySelectorAll:()=>[partialPoint]};
  assert.doesNotThrow(()=>ctx.updateTrendSelection(partialCard,{index:1,lock:true}));
  state.usageCache=original;
  state.usageSelectedDate='';
}
function testScalesAndCurve() {
  for (const [peak,ticks] of [[519.37e6,[0,2e8,4e8,6e8]],[178.32,[0,60,120,180]],[.9,[0,.3,.6,.9]],
    ...[0,-1,NaN,Infinity].map(value=>[value,[0]])]) {
    const scale=ctx.niceScale(peak);
    assert.deepEqual(Array.from(scale.ticks),ticks);
    assert.equal(scale.max,ticks.at(-1));
  }
  assert.deepEqual(Array.from(ctx.niceScale(7,4).ticks),[0,2,4,6,8]);
  for (const n of [Number.MIN_VALUE,1e-10,Number.MAX_VALUE]) {
    const {max,ticks}=ctx.niceScale(n);
    assert.ok(max>=n && ticks.every(Number.isFinite));
  }
  assert.deepEqual([0,2e8,1500].map(ctx.fmtTrendAxisTokens),['0','200M','1.5K']);
  assert.deepEqual([0,60,1.5].map(ctx.fmtTrendAxisUsd),['$0','$60','$1.5']);
  const values=[230,154,154,153,120,18,-5,20,150,154];
  const curve=ctx.trendMonotoneCurve(values.map((y,i)=>[i*10,y]));
  const cubics=curve.split(' C').slice(1);
  assert.equal(cubics.length,values.length-1);
  let previous=154;
  cubics.forEach((c,i)=>{
    const [a,b,end]=c.split(' ').map(pair=>Number(pair.split(',')[1]));
    const start=Math.max(18,Math.min(154,values[i]));
    assert.equal(end,Math.max(18,Math.min(154,values[i+1])));
    assert.ok([a,b].every(y=>y>=Math.min(start,end) && y<=Math.max(start,end)));
    for (let j=1;j<=50;j++) {
      const t=j/50,u=1-t, y=u**3*start+3*u*u*t*a+3*u*t*t*b+t**3*end;
      assert.ok((y-previous)*Math.sign(end-start)>=-1e-9);
      assert.ok(y>=Math.min(start,end)-1e-9 && y<=Math.max(start,end)+1e-9);
      previous=y;
    }
  });
}
function testTrendSvg() {
  testScalesAndCurve();
  // 日期采样与 Token 缩写
  assert.equal(ctx.trendDates(30,-1).size,6);
  assert.ok([...ctx.trendDates(30,-1).keys()].every(index=>index>=0));
  assert.equal(ctx.fmtTokens(2313020000),'2.31B');
  assert.equal(ctx.fmtTokens(1494150000),'1.49B');
  const seven=Array.from({length:7},(_,i)=>({...daily[i%2],date:`12-0${i+1}`}));
  const svg=ctx.renderTrendSvg(seven);
  assert.match(svg,/viewBox="0 0 720 188"/);
  assert.equal((svg.match(/class="trend-grid\b/g)||[]).length,4);
  assert.equal((svg.match(/<clipPath id="usage-bar-clip-/g)||[]).length,7);
  assert.equal((svg.match(/class="trend-bar\b/g)||[]).length,7);
  assert.match(svg,/class="trend-line" d="M[^"]*C/);
  assert.match(svg,/class="trend-line-halo\b/);
  assert.doesNotMatch(svg,/trend-token-|trend-area|linearGradient|NaN|Infinity/);
  assert.equal((svg.match(/class="trend-x-label"/g)||[]).length,7);
  const zero=ctx.renderTrendSvg([{date:'12-03'},{date:'12-04'}]);
  assert.match(zero,/暂无消耗/);
  assert.doesNotMatch(zero,/NaN|Infinity|<clipPath|峰值|trend-line-halo/);
  assert.equal((zero.match(/class="trend-grid\b/g)||[]).length,4);
  const baseline=zero.match(/class="trend-line is-zero" d="([^"]+)"/)[1];
  assert.ok([...baseline.matchAll(/,([\d.]+)/g)].every(([,y])=>Number(y)===154));
  assert.match(ctx.renderTrendSvg([]),/暂无趋势数据/);
  const clamped=ctx.renderTrendSvg([{date:'12-04',tokens:4,input_tokens:4,cached_tokens:8,output_tokens:-1}]);
  assert.doesNotMatch(clamped,/NaN|Infinity|class="trend-line/);
  const rects=chart=>Array.from(chart.matchAll(/<rect class="layer-(\d)"[^>]+height="([^"]+)"/g),m=>[Number(m[1]),Number(m[2])]);
  assert.deepEqual(rects(clamped).map(([layer])=>layer),[1]);
  assert.equal(ctx.renderTrendBar([0,0,0],10,10,0,360,34,4.5,false),'<g class="trend-bar" data-trend-index="0"></g>');
  const short=rects(ctx.renderTrendBar([1,1,98],7,136,0,360,34,4.5,false));
  assert.ok(short.every(([,height])=>height>=1.5));
  assert.ok(Math.abs(short.reduce((sum,[,height])=>sum+height,0)-7)<1e-9);
  assert.match(clamped,/usage-chart is-single/);
  assert.match(clamped,/class="trend-node-active"[^>]+r="4"/);
  assert.match(clamped,/class="trend-node" cx="361"/);
  const thin=ctx.renderTrendSvg([{tokens:10000,input_tokens:9999,cached_tokens:9998,output_tokens:1},{tokens:1}]);
  const layers=rects(thin);
  assert.deepEqual(layers.map(([layer])=>layer),[1,0,2,0]);
  assert.deepEqual(layers.slice(1).map(([,h])=>h),[1.5,1.5,2.5]);
  assert.ok(Math.abs(layers.slice(0,3).reduce((sum,[,h])=>sum+h,0)-136*10000/12000)<1e-8);
  const thirty=Array.from({length:30},(_,i)=>({...daily[i%2],date:`11-${String(i+1).padStart(2,'0')}`}));
  state.usageSelectedDate='11-03';
  const long=ctx.renderTrendSvg(thirty);
  assert.match(long,/usage-chart is-dense/);
  assert.equal((long.match(/class="trend-x-label"/g)||[]).length,6);
  assert.match(long,/class="chart-pt is-current is-locked" data-trend-index="2"/);
  assert.match(long,/width="48" height="18" rx="9"\/><text>11-03/);
  for (let selected=0;selected<thirty.length;selected++) {
    const positions=Array.from(ctx.trendDates(thirty.length,selected)).sort(([a],[b])=>a-b);
    assert.ok([0,6,12,17,23,29,selected].every(i=>positions.some(([day])=>day===i)));
    assert.ok(positions.every(([,x],i)=>x>=27 && x<=693 && (i===0 || x-positions[i-1][1]>=54-1e-6)));
  }
  state.usageSelectedDate='';
}
async function analytics() {
  Object.assign(state,{usageTab:'analytics',usageCache:summary(7),usageMetric:'tokens',usageSelectedDate:'',usageEngineFilter:''});
  testTrendSvg();
  for(const metric of ['cost','turns','tokens']) {
    click({usageMetric:metric});
    assert.equal(state.usageMetric,metric);
    assert.match(nodes.sheetBody.innerHTML,/aria-label="Tokens、费用与对话轮次趋势"/);
    assert.match(nodes.sheetBody.innerHTML,/7天汇总/);
    assert.doesNotMatch(nodes.sheetBody.innerHTML,/已选 12-02/);
    const header=nodes.sheetBody.innerHTML.match(/class="chart-head-left">([\s\S]*?)<\/div>/)[1];
    assert.equal(header,'<strong>每日用量趋势</strong>');
    assert.match(nodes.sheetBody.innerHTML,/消耗排行<\/span><span class="usage-badge usage-scope-badge">7天汇总<\/span>/);
    assert.equal((nodes.sheetBody.innerHTML.match(/较昨日 -50\.0%/g)||[]).length,1);
    assert.doesNotMatch(nodes.sheetBody.innerHTML,/data-usage-metric=/);
    assert.doesNotMatch(nodes.sheetBody.innerHTML,/class="kpi-(?:val|sub) mono"/);
    assert.match(nodes.sheetBody.innerHTML,/class="usage-delta-pill\b/);
    assert.match(nodes.sheetBody.innerHTML,/class="rank-bar-track\b/);
    assert.match(nodes.sheetBody.innerHTML,/class="rank-bar-fill\b/);
    assert.doesNotMatch(nodes.sheetBody.innerHTML,/<progress\b/);
  }
  testTrendLock();
  // 单模型缓存率优先采用后端字段，缺失时按新增输入与缓存 Token 计算并钳位。
  assert.equal(ctx.modelCacheHitPct({input_tokens:1000,cached_tokens:957}),95.7);
  assert.equal(ctx.modelCacheHitPct({input_tokens:100,cached_tokens:150}),100);
  assert.equal(ctx.modelCacheHitPct({input_tokens:0,cached_tokens:50}),null);
  assert.equal(ctx.modelCacheHitPct({cache_hit_pct:67.94,input_tokens:100,cached_tokens:10}),67.9);
  // 排行胶囊按高低档位与无输入状态渲染。
  const rankingCases=[
    [{model:'模型1',input_tokens:1000,cached_tokens:957},'is-high','缓存 95.7%'],
    [{model:'模型2',input_tokens:1000,cached_tokens:750},'is-mid','缓存 75.0%'],
    [{model:'模型3',input_tokens:1000,cached_tokens:599},'is-low','缓存 59.9%'],
    [{model:'模型4',input_tokens:0,cached_tokens:50},'is-na','缓存 —'],
  ];
  const rankingHtml=ctx.renderUsageRankingContent({days:7,by_model:rankingCases.map(([row])=>({...row,tokens:1000,cost_usd:1}))},[]).bodyHtml;
  const rankingRows=Array.from(rankingHtml.matchAll(/<div class="rank-row[^"]*">([\s\S]*?)(?=<div class="rank-row|<\/section>|$)/g),match=>match[1]);
  assert.equal(rankingRows.length,rankingCases.length);
  rankingRows.forEach((row,index)=>{
    const [,style,label]=rankingCases[index];
    assert.match(row,new RegExp('class="model-cache-pill '+style+'"'));
    assert.ok(row.includes('>'+label+'</span>'));
  });
  assert.match(ctx.renderModelCachePill({input_tokens:1000,cached_tokens:957}),/class="model-cache-pill is-high" title="[^"]+"[^>]*>缓存 95\.7%<\/span>/);
  assert.match(ctx.renderModelCachePill({input_tokens:0}),/class="model-cache-pill is-na" title="[^"]+"[^>]*>缓存 —<\/span>/);
  const stale={engine:'codex',model:'gpt-5.4',input_tokens:2e6,cached_tokens:1e6,output_tokens:1e6,cost_usd:27,cost_known:true,
    pricing:{pricing_known:true,in_per_1m:8,cache_per_1m:.8,out_per_1m:18}};
  const staleBill=ctx.modelBill([stale]);
  assert.match(staleBill,/<th>缓存率<\/th>/);
  assert.match(staleBill,/<td class="bill-cache is-low"[^>]*><span class="bill-dot"[^>]*><\/span>50\.0%<\/td>/);
  // Token 用短格式展示，精确值保留在悬浮提示里。
  assert.match(staleBill,/title="新增输入 1,000,000 · 缓存 1,000,000 · 输出 1,000,000"/);
  assert.match(staleBill,/>8 \/ 0\.8 \/ 18<\/td><td class="bill-cost">≈ \$27\.00<\/td>/);
  assert.match(staleBill,/<td class="bill-model"><strong>gpt-5\.4<\/strong><small>[^<]+<\/small><\/td>/);
  assert.doesNotMatch(staleBill,/<tfoot>/,'单模型不显示合计行');
  assert.match(ctx.modelBill([{...stale,model:'unregistered-model'}]),/8 \/ 0.8 \/ 18<\/td>/);
  const emptyInputRow=ctx.modelBill([{...stale,model:'no-input-model',input_tokens:0,cached_tokens:50}]).match(/<tr><td class="bill-model"><strong>no-input-model<\/strong>[\s\S]*?<\/tr>/)?.[0];
  assert.ok(emptyInputRow,'无输入模型应保留独立计费行');
  assert.match(emptyInputRow,/<td class="bill-cache is-na"[^>]*><span class="bill-dot"[^>]*><\/span>—<\/td>/);
  // 多模型追加合计行，费用与轮次按行求和；全零模型弱化显示；空列表给出空状态。
  const multiBill=ctx.modelBill([{...stale,turns:2},{...stale,model:'zero-model',input_tokens:0,cached_tokens:0,output_tokens:0,cost_usd:0,turns:3}]);
  const foot=multiBill.match(/<tfoot>[\s\S]*<\/tfoot>/)?.[0]||'';
  assert.match(foot,/<strong>合计<\/strong><small>2 个模型<\/small>/);
  assert.match(foot,/<td class="bill-turns"[^>]*>5<\/td>/);
  assert.match(foot,/≈ \$27\.00/);
  assert.match(multiBill,/<tr class="is-empty"><td class="bill-model"><strong>zero-model<\/strong>/);
  assert.match(ctx.modelBill([]),/暂无模型计费记录/);
  for(const [values,expected] of [[[2,3],'+50.0%'],[[4,1],'-75.0%'],[[2,2],'持平'],[[0,2],'昨日 0'],[[3],'暂无对比数据']])
    assert.ok(ctx.usageDelta(values.map(tokens=>({tokens})),'tokens').includes(expected));
  const ranks=rows=>Array.from(ctx.renderUsageRankingContent({days:7,by_model:rows},[]).bodyHtml.matchAll(/<strong>\d+\. 模型(\d+)<\/strong>/g),match=>Number(match[1]));
  assert.deepEqual(ranks(models),[9,8,7,6,5,4,3,2]);
  assert.deepEqual(ranks(models.map(row=>({...row,cost_usd:0}))),[0,1,2,3,4,5,6,7]);
  // 新版排行不再提供引擎筛选，模型与账单保持同源全量展示。
  assert.doesNotMatch(nodes.sheetBody.innerHTML,/data-usage-engine-filter/);
  assert.match(nodes.sheetBody.innerHTML,/模型8/);
  assert.match(nodes.sheetBody.innerHTML,/模型9/);
  state.usageSelectedDate='12-01';
  for(const days of [30,7]) {
    await ctx.changeUsageDays(days);
    assert.equal(state.usageSelectedDate,'12-01');
    assert.equal(requests.at(-1),`/api/usage/summary?days=${days}&analytics_only=1`);
    assert.equal(state.usageCache.analytics,state.usageCache.usage,'usage/analytics 双字段必须同步');
    assert.match(nodes.sheetBody.innerHTML,/已选 12-01/);
    assert.match(nodes.sheetBody.innerHTML,/<span>Tokens<\/span><strong>100<\/strong>/);
  }
}
function timeline() {
  const msg={id:'tmp1',role:'assistant',engine:'pi',status:'done',duration_ms:900,content:'正文'};
  const sm={first_body_ms:600,phases:{thinking:{duration_ms:200},tools:{steps:[{title:'tailai-subagent --harness codex',duration_ms:300}]},answer:{duration_ms:250}}};
  const rows=ctx.buildTurnTimeline(sm,msg);
  assert.deepEqual(Array.from(rows,row=>row.name),['连接','思考','工具执行','正文生成','完成']);
  assert.deepEqual(Array.from(rows,row=>row.ms),[100,200,300,250,50]);
  assert.match(rows[0].detail,/连接延迟 — · 首字 600 ms/);
  for(const [metrics,expected] of [[{ttft_ms:70},70],[{ttft_ms:0},0],[{first_body_ms:400},0],[{first_body_ms:null},0]])
    assert.equal(ctx.buildTurnTimeline({...sm,...metrics},msg)[0].ms,expected);
  assert.match(ctx.renderTurnTimeline(sm,msg),/<details class="timeline-subagent"><summary>子代理 · codex<\/summary>[^<]*300 ms<\/details>/);
  for(const [status,label] of [['streaming','进行中'],['failed','失败'],['interrupted','中断']]){
    const fallback=ctx.buildTurnTimeline({}, {status});
    assert.equal(fallback[0].status,label);assert.equal(fallback[4].status,label);
    assert.ok(fallback.every(row=>row.ms===0&&row.percent===0));
  }
  const empty={...msg,status:'streaming',content:'',duration_ms:0};
  assert.doesNotMatch(ctx.renderCard(empty,0,''),/is-exec-timeline/);
  assert.doesNotMatch(ctx.renderCard({...empty,duration_ms:1},0,''),/is-exec-timeline/);
  const done={...empty,status:'done',duration_ms:1};
  assert.doesNotMatch(ctx.renderCard(done,0,''),/is-exec-timeline/);
  state.traceOpenOverrides.set(`${state.activePcSessionId||state.activeThreadId}_${done.id}:report`,true);
  assert.match(ctx.renderCard(done,0,''),/turn-report[\s\S]*is-exec-timeline/);
}
function forecast() {
  state.usageTab='quotas';
  state.usageCache={
    quotas:[
      {engine:'agy',logged_in:true,windows:[{window:'5h',label:'Gemini Models 5h',used_pct:10},{window:'weekly',label:'Gemini Models weekly',used_pct:25}]},
      {engine:'workbuddy',logged_in:true,display_mode:'credits',credits_total:13,windows:[]}
    ],
    analytics:{days:7,by_engine:[{engine:'agy',today_tokens:50000000,today_cost_usd:20,tokens:125000000,cost_usd:50,turns:10}]}
  };
  const sheet=ctx.renderUsageSheetContent();
  assert.doesNotMatch(sheet,/多引擎状态矩阵|engine-matrix/);
  // 额度页已改为内联容量预测，直接校验单卡预测条。
  assert.match(sheet,/quota-forecast-inline/);
  assert.match(sheet,/预测上限 <strong>≈ 500\.00M<\/strong> \(\$200\.00\)/);
  const forecastStrip=ctx.renderCardForecastStrip(state.usageCache.quotas[0],state.usageCache);
  assert.match(forecastStrip,/5h 限额/);
  assert.match(forecastStrip,/周限额/);
}
function budgetMeters() {
  const provider={id:'custom_openai_official',name:'OpenAI 官方 API'};
  const budget={daily_limit_usd:5,total_limit_usd:50,daily_remaining_usd:0,total_remaining_usd:45,
    daily_used_pct:99.9999999,total_used_pct:10,exhausted:true,reason:'daily'};
  const render=overrides=>ctx.renderProviderBudgetCard({...provider,budget:{...budget,...overrides}});
  const exhausted=render();
  assert.match(exhausted,/class="quota-bar-track is-exhausted"[^>]+aria-label="每日限额剩余比例"[^>]+aria-valuenow="0" aria-valuetext="已耗尽"/);
  assert.match(exhausted,/class="quota-bar-track"[^>]+aria-label="累计限额剩余比例"[^>]+aria-valuenow="90"/);
  assert.equal((render({daily_remaining_usd:0,total_remaining_usd:0,total_used_pct:100}).match(/quota-bar-track is-exhausted/g)||[]).length,2);
  const remaining=render({daily_remaining_usd:.002,daily_used_pct:99.96,exhausted:false,reason:''});
  assert.doesNotMatch(remaining,/is-exhausted|budget-stop/);
  assert.match(remaining,/&lt;0\.1%/);
  const costs = render({today_cost_usd:19.750474, total_cost_usd:1203.500001});
  assert.match(costs, /title="精确金额：\$19\.750474">\$19\.75</);
  assert.match(costs, /title="精确金额：\$1,203\.500001">\$1,203\.50</);
  assert.match(render({today_cost_usd:.00250123, total_cost_usd:0}), /title="精确金额：\$0\.002501">\$0\.0025<[\s\S]*>\$0\.00</);
  // 起算点只影响累计限额条，卡片上方累计已用仍取历史总花费。
  const year = new Date().getUTCFullYear();
  const since = Date.UTC(year, 11, 6, 15, 5, 37) / 1000;
  const full = `${year}-12-06 23:05:37`;
  assert.equal(ctx.formatBudgetSinceShort(since), '12-06 23:05');
  assert.equal(ctx.formatBudgetSinceFull(since), full);
  assert.equal(ctx.formatBudgetSinceInput(since), `${year}-12-06T23:05`);
  assert.equal(ctx.formatBudgetSinceShort(Date.UTC(year - 1, 11, 6, 15, 5) / 1000), `${year - 1}-12-06 23:05`);
  const sinceCard = render({total_limit_since:since, total_budget_cost_usd:12.34, total_cost_usd:1203.500001});
  assert.match(sinceCard, /累计消耗<\/span><strong class="mono"><span title="精确金额：\$1,203\.500001">\$1,203\.50<\/span>/);
  assert.match(sinceCard, new RegExp(`<span class="budget-meter-title">累计限额 <span title="精确金额：\\$50">\\$50<\/span><span class="budget-since-tag" title="累计限额起算时间（东八区）：${full}">自 12-06 23:05 起<\/span><\/span><span class="mono">已用 <span title="精确金额：\\$12\\.34">\\$12\\.34<\/span> · 余 <span title="精确金额：\\$45">\\$45\\.00<\/span> · 90%<\/span>`));
  assert.match(render({total_limit_since:since, total_budget_cost_usd:undefined, total_cost_usd:12.34}), /已用 <span title="精确金额：\$12\.34">\$12\.34<\/span>/);
  for (const absent of [undefined, null, 0, -1]) {
    const html = render({total_limit_since:absent});
    assert.match(html, /<div class="budget-meter-caption"><span>累计限额 <span title="精确金额：\$50">\$50<\/span><\/span><span class="mono">余 .*? · 90%<\/span>/);
    assert.doesNotMatch(html, /budget-since-tag/);
  }
  assert.doesNotMatch(remaining, /budget-editor|budget-panel/);
  for (const [cost, display] of [[.00250123,'$0.0025'],[.01,'$0.01'],[19.750474,'$19.75'],[0,'$0.00']]) {
    const [row] = ctx.overviewQuotaRows({custom_providers:[{...provider,budget:{today_cost_usd:cost}}]});
    assert.ok(row.includes(`今日费用</em><b class="mono">${display}</b>`), row);
  }
}
function budgetForm(values, overrides = {}) {
  const elements = {};
  for (const [tag] of ctx.renderBudgetInputs(values).matchAll(/<input\b[^>]*>/g)) {
    const name = tag.match(/name="([^"]+)"/)?.[1];
    if (name) elements[name] = {value:tag.match(/value="([^"]*)"/)?.[1] || ''};
  }
  Object.assign(elements, overrides);
  return {elements, querySelector:()=>null, querySelectorAll:()=>[]};
}
function budgetSinceInputs() {
  const year = new Date().getUTCFullYear();
  const ts = Date.UTC(year, 11, 6, 15, 5, 37) / 1000;
  const full = `${year}-12-06 23:05:37`;
  const first = budgetForm({});
  assert.match(ctx.renderBudgetInputs({}), /data-budget-since-group hidden>/);
  assert.equal(first.elements.total_limit_since_mode.value, 'now');
  assert.equal(ctx.readBudgetInputs(first).total_limit_usd, null);
  assert.deepEqual({...ctx.readBudgetInputs({elements:{daily_limit_usd:{value:' 5 '},total_limit_usd:{value:' '}}})}, {daily_limit_usd:'5',total_limit_usd:null});
  const zero = budgetForm({total_limit_usd:'50',total_limit_since:ts});
  zero.elements.total_limit_usd.value = '0';
  zero.elements.total_limit_since_at.value = '';
  assert.deepEqual({...ctx.readBudgetInputs(zero)}, {daily_limit_usd:null,total_limit_usd:'0'});
  const all = budgetForm({total_limit_usd:50});
  assert.match(ctx.renderBudgetInputs({total_limit_usd:50}), /data-budget-since-group>/);
  assert.equal(all.elements.total_limit_since_mode.value, 'all');
  assert.equal(ctx.readBudgetInputs(all).total_limit_since, null);
  const custom = budgetForm({total_limit_usd:'50',total_limit_since:ts});
  const existingHtml = ctx.renderBudgetInputs({total_limit_usd:'50',total_limit_since:ts});
  assert.match(existingHtml, /class="mini-seg is-active" aria-pressed="true" data-budget-since-mode="custom"/);
  assert.ok(existingHtml.includes(`保留当前起算点（东八区 ${full}）`));
  assert.equal(custom.elements.total_limit_since_at.value, `${year}-12-06T23:05`);
  assert.deepEqual({...ctx.readBudgetInputs(custom)}, {daily_limit_usd:null,total_limit_usd:'50',total_limit_since:ts});
  custom.elements.total_limit_since_at.value = `${year}-12-07T01:02`;
  assert.equal(ctx.readBudgetInputs(custom).total_limit_since, `${year}-12-07T01:02:00+08:00`);
  custom.elements.total_limit_since_at.value = `${year}-12-07T01:02:03`;
  assert.equal(ctx.readBudgetInputs(custom).total_limit_since, `${year}-12-07T01:02:03+08:00`);
  custom.elements.total_limit_since_mode.value = 'now';
  assert.equal(ctx.readBudgetInputs(custom).total_limit_since, 'now');
  custom.elements.total_limit_since_mode.value = 'all';
  assert.equal(ctx.readBudgetInputs(custom).total_limit_since, null);
  custom.elements.total_limit_since_mode.value = 'custom';
  custom.elements.total_limit_since_at.value = '';
  assert.throws(()=>ctx.readBudgetInputs(custom), /请选择累计限额起算时间/);
}
async function budgetEditor() {
  budgetSinceInputs();
  const providers = ['a','b'].map(id => ({id, name:id, has_key:true, budget:{daily_limit_usd:10}}));
  state.usageCache = {custom_providers:providers};
  state.usageTab = 'quotas';
  const body = nodes.sheetBody, section = {isConnected:true};
  const input = {value:'37.50',focus(){ctx.document.activeElement=this;},closest:()=>({scrollIntoView(){}})};
  const button = {disabled:false,focus(){}}, status = {};
  const form = {dataset:{budgetSave:'b'}, elements:{daily_limit_usd:input,total_limit_usd:{value:''}},
    contains:node=>node===input, closest:()=>section, querySelector:s=>s==='[role=status]' ? status : button};
  let panel = form;
  body.querySelector = s => ({'.budget-section':section,'.budget-amount':input,'.budget-panel':panel}[s]);
  body.querySelectorAll = () => [];
  assert.equal(ctx.editProviderBudget('a'), true);
  assert.match(section.outerHTML, /<\/article><\/div><form class="budget-panel" data-budget-save="a">/);
  assert.match(section.outerHTML, /is-active" aria-pressed="true" data-budget-field="daily_limit_usd" data-budget-preset="10"/);
  for (const field of ['daily_limit_usd','total_limit_usd'])
    assert.equal((section.outerHTML.match(new RegExp(`data-budget-field="${field}" data-budget-preset=`, 'g'))||[]).length,5);
  ctx.editProviderBudget('b');
  assert.match(section.outerHTML, /data-budget-save="b"/);
  assert.doesNotMatch(section.outerHTML, /data-budget-save="a"/);
  ctx.editProviderBudget('');
  assert.doesNotMatch(section.outerHTML, /class="budget-panel"/);
  ctx.opened = [];
  ctx.installBudgetMocks();
  const errorCard = ctx.renderErrorCard({engine:'b',error_text:'可在用量与配额中调整限额'}, false);
  const link = errorCard.match(/data-open-usage="1" data-budget-focus="([^"]+)"/);
  assert.equal(link[1],'b');
  await ctx.openUsageBudget(link[1]);
  assert.equal(ctx.opened.at(-1), '用量与配额');
  assert.equal(ctx.document.activeElement, input);
  Object.defineProperty(body,'innerHTML',{set(){
    ctx.document.activeElement=null;
    panel={dataset:{budgetSave:'b'},replaceWith(old){panel=old;}};
  }});
  ctx.redrawUsageView();
  assert.equal(panel, form);
  assert.equal(ctx.document.activeElement, input);
  assert.equal(input.value, '37.50');
  ctx.request = async (url, opts) => {
    assert.equal(url, '/api/custom-providers/b/budget');
    assert.deepEqual(JSON.parse(opts.body), {daily_limit_usd:'37.50',total_limit_usd:null});
    return {custom_providers:[providers[0],{...providers[1],budget:{daily_limit_usd:37.5}}]};
  };
  await ctx.saveProviderBudgetForm(form);
  assert.match(section.outerHTML, />\$37\.50<[\s\S]*限额已保存/);
  assert.equal(ctx.overviewUpdated,true);
}
(async()=>{await analytics();timeline();forecast();budgetMeters();await budgetEditor();console.log('用量分析、执行时间线、限额预测与预算卡专项回归通过');})().catch(error=>{console.error(error);process.exitCode=1;});
