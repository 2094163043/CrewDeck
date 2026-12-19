'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
// 直接按构建脚本的固定顺序在内存中加载 static/src，不读取也不生成 static/app.js。
// 收口子单构建 app.js 后本测试仍验证源码；其他依赖构建产物的 JS 测试需在构建后运行。
const sourceDir = path.resolve(__dirname, '../static/src');
const modules = fs.readdirSync(sourceDir).filter(name => name.endsWith('.js')).sort();
const source = "(() => {\n  'use strict';\n" + modules.map(name => fs.readFileSync(path.join(sourceDir, name), 'utf8')).join('\n') + '\n})();\n';
const key = 'tailai:usage:v1';
const card = (logged_in, updated_at) => ({engine:'agy', logged_in, updated_at,
  plan:'快照'+updated_at, windows:[{window:'5h', used_pct:updated_at}]});
const summary = q => ({cache_schema_version:2, analytics:{days:7}, quotas:[q]});
const richSummary = () => {
  const analytics = {days:7, totals:{turns:3, total_tokens:100}, daily:[]};
  return {cache_schema_version:2, analytics, usage:analytics,
    analytics_by_days:{'7':analytics, '30':{days:30, totals:{turns:30}, daily:[]}},
    exit_traffic:{proxy_bytes:123}, quotas:[card(true,10)],
    custom_providers:[{id:'provider-old', has_key:false}], gateways:[{id:'gateway-old'}],
    quota_forecasts:{agy:{updated:true}}, active_cooldowns:[]};
};
const quotasOnly = updated_at => ({days:7, quotas_only:true, refresh_queued:true,
  quotas:[card(true,updated_at)], custom_providers:[{id:'provider-new', has_key:false}],
  gateways:[{id:'gateway-new'}], quota_forecasts:{agy:{updated:true}}, active_cooldowns:[]});
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(saved = null) {
  const nodes = {}, pending = [], timers = new Map();
  let now = Date.now(), timerId = 0;
  for (const id of ['sheetBody','sheetOverlay','sheetTitle','refreshUsageBtn','toggleDrawerBtn','drawerDiff',
    'overviewDrawer','drawerShade','appShell','drawerPin','taskCount','drawerTasks','drawerProgress','quotaCount','drawerRefresh','drawerQuotas']) {
    nodes[id] = {classList:{toggle(){}},setAttribute(){},closest:()=>null,appendChild(){},querySelector(){return null;},querySelectorAll(){return [];},contains(){return false;},style:{},hidden:false,textContent:'',innerHTML:''};
  }
  nodes.sheetTitle.textContent='Usage';
  const store = new Map([[key,saved]]);
  const makeNode=()=>({style:{},hidden:false,textContent:'',innerHTML:'',children:[],classList:{toggle(){},add(){},remove(){}},
    setAttribute(){},removeAttribute(){},appendChild(){},addEventListener(){},querySelector(){return null;},querySelectorAll(){return [];}});
  const ctx = {navigator:{}, window:{}, queueMicrotask:()=>{}, document:{getElementById:id=>nodes[id],createElement:makeNode,
    head:{appendChild(){}},body:makeNode(),documentElement:{getAttribute:()=>null},visibilityState:'visible',readyState:'loading',querySelector(){return null;},querySelectorAll(){return [];},addEventListener(){}}, setTimeout:(fn,delay)=>{timers.set(++timerId,{fn,delay});return timerId;}, clearTimeout:id=>timers.delete(id),
    Date: class extends Date { static now(){return now;} },
    WebSocket:class {}, location:{protocol:'http:',host:'test.invalid'},
    localStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)},
    sheet:(_,html)=>nodes.sheetBody.innerHTML=html,
    request:(url,opts)=>url==='/api/host-metrics'?Promise.resolve({metrics:{}}):new Promise((resolve,reject)=>pending.push({url,opts,resolve,reject}))};
  vm.runInNewContext(source.replace('  init();', `apiFetch=request; openSheet=sheet; overviewBound=true; overviewProgress=()=>'';
    state.uiPrefs.drawer_open=true; Object.assign(globalThis,{openUsageSheet,state,queryAgyQuota,loadDrawerUsage,
      clearUsageSnapshot,refreshUsageView,connectEventsWs,applyUsageSummary,usageRefreshButton});`),ctx);
  const runTimers = delay => {
    for (const [id, timer] of [...timers]) {
      if (delay != null && timer.delay !== delay) continue;
      timers.delete(id);
      timer.fn();
    }
  };
  return {ctx,nodes,pending,store,runTimers,timers,advance:ms=>{now+=ms;}};
}
function done(button){assert.match(button,/✓ 刷新完成/); assert.doesNotMatch(button,/disabled|aria-busy/);}
(async()=>{
  for(const mode of ['查询先到','汇总先到','网络失败']){
    const {ctx,nodes,pending,store} = fixture();
    ctx.state.usageCache=summary(card(true,10));
    let finished=false;
    const refresh=ctx.openUsageSheet(true,'quotas',true).then(()=>{finished=true;});
    const drawer=ctx.loadDrawerUsage(true);
    const live=ctx.queryAgyQuota();
    // 新工作台默认选中总览，单卡「查询中…」按钮位于账号详情；切到该账号以验证在途禁用态。
    ctx.state.usageSelection={kind:'account',engine:'agy',accountId:'default'};
    assert.equal(pending.length,2);
    const [post,get]=pending;
    assert.equal(post.url,'/api/usage/agy/quota-query'); assert.equal(post.opts.method,'POST');
    assert.match(get.url,/force_quota=true/);
    assert.match(get.url,/quotas_only=1/);
    assert.match(get.url,/stream_multi=1/);
    const fresh={ok:true,quota:card(true,20)};
    if(mode==='查询先到'){post.resolve(fresh);await live;}
    get.resolve(summary(card(true,10))); await tick();
    // 不先等待 AGY：即使单卡仍在请求，汇总和抽屉此时也必须可再次刷新。
    assert.equal(finished,true); done(nodes.refreshUsageBtn.outerHTML);
    assert.equal(nodes.drawerRefresh.disabled,false);
    if(mode!=='查询先到'){
      assert.match(nodes.sheetBody.innerHTML,/<button\b(?=[^>]*\bid="agyQueryQuotaBtn")(?=[^>]*\bdisabled\b)[^>]*>查询中…<\/button>/);
      if(mode==='网络失败')post.reject(new Error('连接中断'));else post.resolve(fresh);
    }
    await Promise.all([refresh,drawer,live]); done(nodes.refreshUsageBtn.outerHTML);
    const result=ctx.state.usageCache.quotas[0];
    assert.deepEqual(JSON.parse(store.get(key)).quotas[0],JSON.parse(JSON.stringify(result)));
    assert.equal(result.updated_at,mode==='网络失败'?10:20);
    assert.doesNotMatch(nodes.sheetBody.innerHTML,/查询中…/);
    if(mode==='网络失败'){assert.equal(result.error,'连接中断');assert.match(nodes.sheetBody.innerHTML,/连接中断/);}
    else {assert.match(nodes.sheetBody.innerHTML,/快照20/);assert.match(nodes.drawerQuotas.innerHTML,/80%/);}
  }
  const initial=JSON.stringify(summary(card(true,10)));
  for(const value of ['{','{}','null','[]','{"analytics":[],"quotas":[]}','{"analytics":{}}',
    '{"cache_schema_version":1,"analytics":{"days":7},"quotas":[]}',
    '{"cache_schema_version":2,"analytics":[],"quotas":[]}'])assert.equal(fixture(value).ctx.state.usageCache,null);
  {
    const {ctx,nodes,pending,store}=fixture(initial);
    assert.equal(ctx.state.usageStale,true);
    const refresh=ctx.openUsageSheet(), drawer=ctx.loadDrawerUsage();
    assert.match(nodes.sheetBody.innerHTML,/5h 余 90%/);assert.doesNotMatch(nodes.sheetBody.innerHTML,/正在读取配额/);
    assert.equal(pending.length,1);assert.equal(pending[0].opts.silent,true);
    pending[0].resolve(summary(card(true,30)));await Promise.all([refresh,drawer]);
    assert.equal(ctx.state.usageStale,false);assert.equal(JSON.parse(store.get(key)).quotas[0].updated_at,30);
    await ctx.openUsageSheet();assert.equal(pending.length,1);
    ctx.state.usageStale=true;
    const retry=ctx.openUsageSheet();pending[1].reject(new Error('离线'));await retry;
    assert.match(nodes.sheetBody.innerHTML,/5h 余 70%/);assert.equal(ctx.state.usageStale,true);
  }
  {
    const {ctx,pending,store}=fixture(initial);
    const refresh=ctx.openUsageSheet(true,'quotas',true), live=ctx.queryAgyQuota();
    ctx.clearUsageSnapshot();pending[1].resolve(summary(card(true,20)));pending[0].resolve({ok:true,quota:card(true,25)});
    await Promise.all([refresh,live]);assert.equal(ctx.state.usageCache,null);assert.equal(ctx.state.usageStale,true);assert.ok(!store.has(key));
  }
  for (const manual of [true,false]) {
    const {ctx,pending}=fixture();const refresh=ctx.openUsageSheet(manual,'quotas',manual);
    pending[0].resolve(summary(card(!manual,10)));await refresh;assert.equal(pending.length,1);
  }
  {
    const {ctx,nodes,pending}=fixture(initial);
    ctx.state.usageTab='analytics';
    const refresh=ctx.refreshUsageView(true,false,false);
    assert.equal(pending.length,1);
    assert.equal(pending[0].url,'/api/usage/summary?days=7&analytics_only=1');
    assert.match(nodes.sheetBody.innerHTML,/id="refreshUsageBtn"[^>]*disabled[^>]*>刷新中/);
    pending[0].resolve(summary(card(true,20)));
    assert.equal(await refresh,true);done(nodes.refreshUsageBtn.outerHTML);
  }
  {
    const {ctx,nodes,pending}=fixture(JSON.stringify(richSummary()));
    const before=ctx.state.usageCache;
    // 慢的强刷在途时，统计按钮仍独立完成，后续配额结果也不会丢失。
    const quotas=ctx.refreshUsageView(true);
    ctx.state.usageTab='analytics';
    const stats=ctx.refreshUsageView(true,false,false);
    assert.deepEqual(pending.map(row=>row.url),[
      '/api/usage/summary?days=7&force_quota=true&quotas_only=1&stream_multi=1',
      '/api/usage/summary?days=7&analytics_only=1',
    ]);
    pending[1].resolve({days:7,analytics:{days:7,totals:{turns:4}}});
    assert.equal(await stats,true);done(nodes.refreshUsageBtn.outerHTML);
    pending[0].resolve(quotasOnly(20));
    assert.equal(await quotas,true);
    assert.equal(ctx.state.usageCache.quotas[0].updated_at,20);
    assert.equal(ctx.state.usageCache.analytics.totals.turns,4);
    assert.deepEqual(ctx.state.usageCache.exit_traffic,before.exit_traffic);
  }
  {
    const {ctx,nodes,pending}=fixture(initial);
    const warm=ctx.refreshUsageView();
    const stats=ctx.refreshUsageView(true,false,false);
    assert.equal(pending.length,1);
    pending[0].resolve(summary(card(true,20)));
    assert.deepEqual(await Promise.all([warm,stats]),[true,true]);done(nodes.refreshUsageBtn.outerHTML);
    ctx.state.usageStale=true;
    const old=ctx.refreshUsageView();
    const forced=ctx.refreshUsageView(true);
    assert.deepEqual(pending.slice(1).map(row=>row.url),[
      '/api/usage/summary?days=7&force_quota=false',
      '/api/usage/summary?days=7&force_quota=true&quotas_only=1&stream_multi=1',
    ]);
    pending[2].resolve(summary(card(true,30)));await forced;
    pending[1].resolve(summary(card(true,20)));assert.equal(await old,false);
    assert.equal(ctx.state.usageCache.quotas[0].updated_at,30);
  }
  {
    const {ctx,nodes,pending,advance}=fixture(initial);
    const first=ctx.openUsageSheet();pending[0].resolve(summary(card(true,10)));await first;
    // 新行为：缓存新鲜时读缓存不触发任何网络请求，弹窗保持打开或超过 15 秒重开都不自动重拉。
    await ctx.openUsageSheet();await ctx.loadDrawerUsage();
    assert.equal(pending.length,1);
    advance(14999);await ctx.openUsageSheet();assert.equal(pending.length,1);
    advance(1);await ctx.openUsageSheet();assert.equal(pending.length,1);
    advance(15000);await tick();
    assert.equal(pending.length,1);
    assert.doesNotMatch(nodes.sheetBody.innerHTML||'',/刷新中|✓ 刷新完成/);
    // 仅显式刷新才触发配额强刷（冷启动无快照的拉取由下方 openUsageSheet(manual) 用例覆盖）。
    const forced=ctx.openUsageSheet(true,'quotas',false);
    assert.equal(pending.length,2);
    assert.match(pending[1].url,/force_quota=true/);
    assert.match(pending[1].url,/quotas_only=1/);
    assert.match(pending[1].url,/stream_multi=1/);
    pending[1].resolve(quotasOnly(20));assert.equal(await forced,true);
    assert.equal(ctx.state.usageCache.quotas[0].updated_at,20);
  }
  for(const [panel,drawer] of [[false,false],[true,false],[false,true]]) {
    const {ctx,nodes,pending}=fixture(initial);
    nodes.sheetOverlay.hidden=!panel;
    ctx.state.uiPrefs.drawer_open=drawer;
    ctx.state.usageStale=false;
    ctx.state.usageAnalyticsStale=false;
    ctx.state.usageTab='quotas';
    ctx.connectEventsWs();
    // 新行为：usage_updated 只标脏，绝不重拉全量配额汇总，也不刷新抽屉。
    ctx.state.eventsWs.onmessage({data:'{"type":"usage_updated"}'});
    assert.equal(ctx.state.usageStale,true);
    assert.equal(ctx.state.usageAnalyticsStale,true);
    assert.equal(pending.length,0);
    assert.equal(ctx.state.usageCache.quotas[0].updated_at,10);
    assert.doesNotMatch(nodes.sheetBody.innerHTML||'',/刷新中|✓ 刷新完成/);
    if(panel){
      // 统计页可见时才按需请求 analytics_only=1，且只合并统计，不动配额卡片。
      ctx.state.usageTab='analytics';
      ctx.state.usageAnalyticsStale=false;
      ctx.state.eventsWs.onmessage({data:'{"type":"usage_updated"}'});
      assert.equal(pending.length,1);
      assert.equal(pending[0].url,'/api/usage/summary?days=7&analytics_only=1');
      assert.equal(pending[0].opts.silent,true);
      assert.doesNotMatch(pending[0].url,/force_quota|quotas_only/);
      pending[0].resolve({days:7,analytics:{days:7}});await tick();
      assert.equal(ctx.state.usageAnalyticsStale,false);
      assert.equal(ctx.state.usageCache.quotas[0].updated_at,10);
    }
  }
  {
    const {ctx,nodes,pending,store}=fixture(initial);
    ctx.state.usageStale=false;
    ctx.state.usageAnalyticsStale=false;
    ctx.connectEventsWs();
    const updated=card(true,30);
    ctx.state.eventsWs.onmessage({data:JSON.stringify({type:'usage_quota_updated',engine:'agy',card:updated})});
    // usage_quota_updated 只局部合并单卡并落盘，不重拉汇总、不触发刷新反馈。
    assert.equal(pending.length,0);
    assert.equal(ctx.state.usageCache.quotas[0].updated_at,30);
    assert.equal(ctx.state.usageCache.quotas[0].plan,'快照30');
    assert.equal(JSON.parse(store.get(key)).quotas[0].updated_at,30);
    assert.equal(ctx.state.usageStale,false);
    assert.doesNotMatch(nodes.sheetBody.innerHTML||'',/刷新中|✓ 刷新完成/);
  }
  {
    const {ctx,nodes,pending,runTimers,timers}=fixture(JSON.stringify(richSummary()));
    nodes.sheetOverlay.hidden=false;
    ctx.state.usageStale=false;
    const before=ctx.state.usageCache;
    // 顶部刷新按钮在配额页强刷全部引擎，在统计页走 analytics_only 强刷统计。
    const refresh=ctx.refreshUsageView(true,true,true);
    assert.deepEqual(pending.map(row=>row.url),[
      '/api/usage/agy/quota-query',
      '/api/usage/summary?days=7&force_quota=true&quotas_only=1&stream_multi=1',
    ]);
    assert.equal(pending[0].opts.method,'POST');
    assert.match(ctx.usageRefreshButton(),/style="width:116px;white-space:nowrap;"/);
    ctx.connectEventsWs();
    ctx.state.eventsWs.onmessage({data:'{"type":"usage_quotas_refreshed","forced":true}'});
    assert.equal([...timers.values()].some(timer=>timer.delay===180||timer.delay===400),false);
    pending[1].resolve(quotasOnly(20));
    assert.equal(await refresh,true);
    done(nodes.refreshUsageBtn.outerHTML);
    assert.match(nodes.refreshUsageBtn.outerHTML,/style="width:116px;white-space:nowrap;"/);
    assert.equal(ctx.state.usageCache.analytics,before.analytics);
    assert.deepEqual(ctx.state.usageCache.usage,before.usage);
    assert.deepEqual(ctx.state.usageCache.analytics_by_days,before.analytics_by_days);
    assert.deepEqual(ctx.state.usageCache.exit_traffic,before.exit_traffic);
    assert.equal(ctx.state.usageCache.quotas[0].updated_at,20);
    assert.equal(ctx.state.usageCache.custom_providers[0].id,'provider-new');
    assert.equal(ctx.state.usageCache.gateways[0].id,'gateway-new');
    assert.ok(ctx.state.usageCache.quota_forecasts.agy.updated);
    pending[0].resolve({ok:true,quota:card(true,30)});await tick();
    // 刚进入完成展示期时，强制广播仍须在 180ms 后发起轻量回填。
    const doneButton=nodes.refreshUsageBtn.outerHTML;
    ctx.state.eventsWs.onmessage({data:'{"type":"usage_quotas_refreshed","forced":true}'});
    assert.ok([...timers.values()].some(timer=>timer.delay===180));
    runTimers(180);
    assert.equal(pending.length,3);
    assert.equal(pending[2].url,'/api/usage/summary?days=7&force_quota=false&quotas_only=1');
    assert.equal(nodes.refreshUsageBtn.outerHTML,doneButton);
    // 回填在途时重复广播只复位节流，不额外发起相同轻请求。
    ctx.state.eventsWs.onmessage({data:'{"type":"usage_quotas_refreshed","forced":true}'});
    runTimers(180);
    assert.equal(pending.length,3);
    pending[2].resolve(quotasOnly(40));await tick();
    assert.equal(ctx.state.usageCache.quotas[0].updated_at,40);
    assert.equal(ctx.state.usageCache.analytics,before.analytics);
    assert.equal(ctx.state.usageStale,false);
    assert.equal(nodes.refreshUsageBtn.outerHTML,doneButton);
    assert.match(nodes.sheetBody.innerHTML,/5h 余 60%/);
  }
  {
    const {ctx,nodes,pending,runTimers,timers}=fixture(JSON.stringify(richSummary()));
    nodes.sheetOverlay.hidden=false;
    ctx.state.usageTab='analytics';
    ctx.state.usageStale=false;
    const before=ctx.state.usageCache;
    const refresh=ctx.refreshUsageView(true,false,false);
    assert.deepEqual(pending.map(row=>row.url),['/api/usage/summary?days=7&analytics_only=1']);
    assert.match(nodes.sheetBody.innerHTML,/id="refreshUsageBtn"[^>]*disabled[^>]*>刷新中/);
    pending[0].resolve({days:7, analytics:{days:7, totals:{turns:9}, daily:[]},
      exit_traffic:{proxy_bytes:999},
      quotas:[card(true,99)], custom_providers:[{id:'ignored',has_key:false}], gateways:[{id:'ignored'}]});
    assert.equal(await refresh,true);
    done(nodes.refreshUsageBtn.outerHTML);
    assert.equal(ctx.state.usageCache.analytics.totals.turns,9);
    assert.equal(ctx.state.usageCache.usage,ctx.state.usageCache.analytics);
    assert.equal(ctx.state.usageCache.quotas,before.quotas);
    assert.equal(ctx.state.usageCache.custom_providers,before.custom_providers);
    assert.equal(ctx.state.usageCache.gateways,before.gateways);
    assert.deepEqual(ctx.state.usageCache.exit_traffic,before.exit_traffic);
    // 非 forced 广播使用 400ms 节流，同样只拉轻量配额且不重置完成反馈。
    ctx.connectEventsWs();
    const doneButton=nodes.refreshUsageBtn.outerHTML;
    ctx.state.eventsWs.onmessage({data:'{"type":"usage_quotas_refreshed"}'});
    assert.ok([...timers.values()].some(timer=>timer.delay===400));
    runTimers(400);
    assert.equal(pending[1].url,'/api/usage/summary?days=7&force_quota=false&quotas_only=1');
    assert.equal(nodes.refreshUsageBtn.outerHTML,doneButton);
    pending[1].resolve(quotasOnly(50));await tick();
    assert.equal(ctx.state.usageCache.analytics.totals.turns,9);
    assert.equal(nodes.refreshUsageBtn.outerHTML,doneButton);
  }
  {
    const {ctx,pending}=fixture(JSON.stringify(richSummary()));
    const agy=ctx.state.usageCache.quotas[0];
    agy.account_count=2;
    agy.accounts_quotas=[
      {account_id:'agy-a',logged_in:true,windows:[]},
      {account_id:'agy-b',logged_in:true,windows:[]},
    ];
    // 关闭弹窗避免测试夹具渲染多账号复杂卡片，只验证逐账号并发查询。
    const refresh=ctx.refreshUsageView(true,true,true);
    assert.deepEqual(pending.map(row=>row.url),[
      '/api/usage/agy/quota-query','/api/usage/agy/quota-query',
      '/api/usage/summary?days=7&force_quota=true&quotas_only=1&stream_multi=1',
    ]);
    assert.deepEqual(pending.slice(0,2).map(row=>JSON.parse(row.opts.body).account),['agy-a','agy-b']);
    pending[2].resolve(quotasOnly(20));assert.equal(await refresh,true);
    pending[0].resolve({ok:true,quota:card(true,21)});
    pending[1].resolve({ok:true,quota:card(true,22)});await tick();
  }
  {
    const {ctx,pending}=fixture();
    // 冷缓存先拉配额轻快照，切到统计页后仍能正常补取统计数据。
    const quotas=ctx.refreshUsageView(true,true,true);
    assert.equal(pending[0].url,'/api/usage/summary?days=7&force_quota=true&quotas_only=1&stream_multi=1');
    pending[0].resolve({days:7,quotas_only:true,quotas:[card(true,20)]});
    assert.equal(await quotas,true);
    assert.equal(ctx.state.usageCache.analytics,undefined);
    ctx.state.usageTab='analytics';
    const stats=ctx.refreshUsageView(true,false,false);
    assert.equal(pending.at(-1).url,'/api/usage/summary?days=7&analytics_only=1');
    pending.at(-1).resolve({days:7,analytics:{days:7,totals:{turns:6}}});
    assert.equal(await stats,true);
    assert.equal(ctx.state.usageCache.analytics.totals.turns,6);
    assert.equal(ctx.state.usageCache.quotas[0].updated_at,20);
  }
  console.log('用量快照秒开及预热、静默更新、Token 独立刷新、账号隔离、页签精准刷新与流式回填通过');
})().catch(err=>{console.error(err);process.exitCode=1;});
