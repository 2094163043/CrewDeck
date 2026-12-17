'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('../static/app.js'), 'utf8');
const key = 'tailai:usage:v1';
const card = (logged_in, updated_at) => ({engine:'agy', logged_in, updated_at,
  plan:'快照'+updated_at, windows:[{window:'5h', used_pct:updated_at}]});
const summary = q => ({cache_schema_version:2, analytics:{days:7}, quotas:[q]});
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(saved = null) {
  const nodes = {}, pending = [], store = new Map([[key,saved]]);
  let now = Date.now();
  for (const id of ['sheetBody','sheetOverlay','sheetTitle','refreshUsageBtn','toggleDrawerBtn','drawerDiff',
    'overviewDrawer','drawerShade','appShell','drawerPin','taskCount','drawerTasks','drawerProgress','quotaCount','drawerRefresh','drawerQuotas']) {
    nodes[id] = {classList:{toggle(){}},setAttribute(){},closest:()=>null,appendChild(){},querySelector(){return null;},querySelectorAll(){return [];},contains(){return false;},style:{},hidden:false,textContent:'',innerHTML:''};
  }
  nodes.sheetTitle.textContent='Usage';
  const makeNode=()=>({style:{},hidden:false,textContent:'',innerHTML:'',children:[],classList:{toggle(){},add(){},remove(){}},
    setAttribute(){},removeAttribute(){},appendChild(){},addEventListener(){},querySelector(){return null;},querySelectorAll(){return [];}});
  const ctx = {navigator:{}, window:{}, queueMicrotask:()=>{}, document:{getElementById:id=>nodes[id],createElement:makeNode,
    head:{appendChild(){}},body:makeNode(),documentElement:{getAttribute:()=>null},visibilityState:'visible',readyState:'loading',querySelector(){return null;},querySelectorAll(){return [];},addEventListener(){}}, setTimeout:()=>{},
    Date: class extends Date { static now(){return now;} },
    WebSocket:class {}, location:{protocol:'http:',host:'test.invalid'},
    localStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)},
    sheet:(_,html)=>nodes.sheetBody.innerHTML=html,
    request:(url,opts)=>url==='/api/host-metrics'?Promise.resolve({metrics:{}}):new Promise((resolve,reject)=>pending.push({url,opts,resolve,reject}))};
  vm.runInNewContext(source.replace('  init();', `apiFetch=request; openSheet=sheet; overviewBound=true; overviewProgress=()=>'';
    state.uiPrefs.drawer_open=true; Object.assign(globalThis,{openUsageSheet,state,queryAgyQuota,loadDrawerUsage,
      clearUsageSnapshot,refreshUsageView,connectEventsWs});`),ctx);
  return {ctx,nodes,pending,store,advance:ms=>{now+=ms;}};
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
    assert.equal(pending.length,2);
    const [post,get]=pending;
    assert.equal(post.url,'/api/usage/agy/quota-query'); assert.equal(post.opts.method,'POST');
    assert.match(get.url,/force_quota=true/);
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
    assert.match(nodes.sheetBody.innerHTML,/快照10/);assert.doesNotMatch(nodes.sheetBody.innerHTML,/正在读取配额/);
    assert.equal(pending.length,1);assert.equal(pending[0].opts.silent,true);
    pending[0].resolve(summary(card(true,30)));await Promise.all([refresh,drawer]);
    assert.equal(ctx.state.usageStale,false);assert.equal(JSON.parse(store.get(key)).quotas[0].updated_at,30);
    await ctx.openUsageSheet();assert.equal(pending.length,1);
    ctx.state.usageStale=true;
    const retry=ctx.openUsageSheet();pending[1].reject(new Error('离线'));await retry;
    assert.match(nodes.sheetBody.innerHTML,/快照30/);assert.equal(ctx.state.usageStale,true);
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
    assert.match(pending[0].url,/force_quota=false$/);
    assert.match(nodes.sheetBody.innerHTML,/id="refreshUsageBtn"[^>]*disabled[^>]*>刷新中/);
    pending[0].resolve(summary(card(true,20)));
    assert.equal(await refresh,true);done(nodes.refreshUsageBtn.outerHTML);
  }
  {
    const {ctx,nodes,pending}=fixture(initial);
    // 慢的强刷在途时，统计按钮仍独立完成，后续配额结果也不会丢失。
    const quotas=ctx.refreshUsageView(true);
    ctx.state.usageTab='analytics';
    const stats=ctx.refreshUsageView(true,false,false);
    assert.deepEqual(pending.map(row=>row.url.split('=').pop()),['true','false']);
    pending[1].resolve({...summary(card(true,10)),analytics:{days:7,totals:{turns:4}}});
    assert.equal(await stats,true);done(nodes.refreshUsageBtn.outerHTML);
    pending[0].resolve(summary(card(true,20)));
    assert.equal(await quotas,true);
    assert.equal(ctx.state.usageCache.quotas[0].updated_at,20);
    assert.equal(ctx.state.usageCache.analytics.totals.turns,4);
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
    assert.deepEqual(pending.slice(1).map(row=>row.url.split('=').pop()),['false','true']);
    pending[2].resolve(summary(card(true,30)));await forced;
    pending[1].resolve(summary(card(true,20)));assert.equal(await old,false);
    assert.equal(ctx.state.usageCache.quotas[0].updated_at,30);
  }
  {
    const {ctx,pending,advance}=fixture(initial);
    const first=ctx.openUsageSheet();pending[0].resolve(summary(card(true,10)));await first;
    advance(14999);await ctx.openUsageSheet();assert.equal(pending.length,1);
    advance(1);const warm=ctx.openUsageSheet();assert.match(pending[1].url,/force_quota=false$/);
    pending[1].resolve(summary(card(true,20)));await warm;
  }
  for(const [panel,drawer] of [[false,false],[true,false],[false,true]]) {
    const {ctx,nodes,pending}=fixture(initial);
    nodes.sheetOverlay.hidden=!panel;
    ctx.state.uiPrefs.drawer_open=drawer;
    ctx.state.usageStale=false;
    ctx.connectEventsWs();
    ctx.state.eventsWs.onmessage({data:'{"type":"usage_updated"}'});
    assert.equal(ctx.state.usageStale,true);
    assert.equal(pending.length,Number(panel||drawer));
    if(panel||drawer){
      assert.match(pending[0].url,/force_quota=false$/);assert.equal(pending[0].opts.silent,true);
      pending[0].resolve(summary(card(true,30)));await tick();
      assert.equal(ctx.state.usageStale,false);
      assert.equal(ctx.state.usageCache.quotas[0].updated_at,30);
      assert.doesNotMatch(nodes.sheetBody.innerHTML||'',/刷新中|✓ 刷新完成/);
    }
  }
  console.log('用量快照秒开及预热、静默更新、Token 独立刷新、账号隔离与 AGY 交错回写通过');
})().catch(err=>{console.error(err);process.exitCode=1;});
