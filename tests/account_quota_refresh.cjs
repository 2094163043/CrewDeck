'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

(async () => {
  const pending = [], messages = [], saved = [];
  const button = {dataset:{loadAcctQuotas:'workbuddy', quotaLabel:'↻ 刷新各号'}, classList:{toggle(){}},
    setAttribute(k,v){this[k]=v;}, removeAttribute(k){delete this[k];}};
  const ctx = {navigator:{}, window:{}, queueMicrotask:()=>{}, localStorage:{getItem:()=>null, setItem:(k,v)=>saved.push(v)},
    document:{querySelectorAll:()=>[button], getElementById:()=>null, documentElement:{getAttribute:()=>null}}, messages, pending};
  const src = fs.readFileSync(require.resolve('../static/app.js'),'utf8');
  vm.runInNewContext(src.replace('  init();', `
    apiFetch = url => new Promise((resolve,reject)=>pending.push({url,resolve,reject}));
    showToast = msg => messages.push(msg);
    Object.assign(globalThis,{state, loadEngineAccountQuotas,accountQuotaButton,renderMultiAccountQuotaSublist,
      renderAccountRows,renderQuotaCard,applyUsageSummary,renderCreditExpiries});`),ctx);
  const engine = 'workbuddy', name='签到奖励';
  const group = {active:'default', items:[{id:'default',name:'主号'},{id:'other',name:'备用'}]};
  ctx.state.engineAccounts = {[engine]:group};
  ctx.state.usageCache = {analytics:{},quotas:[{engine}]};
  const expiry = new Date(Date.now()+9*86400000).toISOString();
  const active = {engine,account_id:'default',account_label:'主号',is_active:true,logged_in:true,display_mode:'credits',
    credits_total:'657.61',credits_capacity:'2,200',credit_expiries:[{expires_at_iso:expiry,remain:100,package:name}]};
  const failed = {engine,account_id:'other',account_label:'备用',logged_in:true,stale:true,error:'探测超时'};
  const quiet = ctx.loadEngineAccountQuotas(engine);
  const refresh = ctx.loadEngineAccountQuotas(engine,true);
  assert.equal(button.disabled,true);
  assert.equal(button['aria-busy'],'true');
  assert.match(ctx.accountQuotaButton(engine,'查看全部'),/is-busy.+disabled.+刷新中…/);
  assert.equal(await ctx.loadEngineAccountQuotas(engine,true),false);
  assert.equal(pending.length,2);
  pending[1].resolve({accounts:[active,failed]});
  assert.equal(await refresh,true);
  pending[0].resolve({accounts:[]});
  assert.equal(await quiet,false);
  assert.equal(button.disabled,false);
  assert.match(messages.pop(),/备用：探测超时/);
  assert.equal(JSON.parse(saved.pop()).quotas[0].credits_total,'657.61');
  ctx.applyUsageSummary({analytics:{},quotas:[{engine}]},0,0);
  const card = ctx.state.usageCache.quotas[0];
  assert.equal(card.accounts_quotas.length,2);
  for (const html of [ctx.renderQuotaCard(card),ctx.renderMultiAccountQuotaSublist(card),ctx.renderAccountRows(engine,group,'official')]) {
    assert.match(html,/最近到期 · 100 积分/);
    assert.match(html,/本地时间.+天后/);
    assert.match(html,/签到奖励/);
    assert.doesNotMatch(html,/NaN/);
  }
  const batches = [1,2,3].map((n)=>({expires_at_iso:new Date(Date.now()+n*86400000).toISOString(),remain:n*10,package:'积分包'+n}));
  assert.doesNotMatch(ctx.renderCreditExpiries({credit_expiries:[batches[0]]}),/<details/);
  const html = ctx.renderCreditExpiries({credit_expiries:batches.reverse()});
  const [first,more] = html.split('<details class="credit-expiries-more">');
  assert.match(first,/最近到期 · 10 积分[\s\S]+积分包1/);
  assert.doesNotMatch(first,/积分包[23]/);
  assert.match(more,/<summary>其余 2 笔到期明细（共 50 积分）<\/summary>[\s\S]+积分包2[\s\S]+积分包3/);
  assert.equal((html.match(/本地时间/g)||[]).length,3);
  assert.match(ctx.renderAccountRows(engine,group,'official'),/可用积分 657.61 \/ 总额 2200/);
  for(const ok of [true,false]){
    const request=ctx.loadEngineAccountQuotas(engine,true);
    if(ok)pending.at(-1).resolve({accounts:[active]});
    else pending.at(-1).reject(new Error('网络错误'));
    assert.equal(await request,ok);
    assert.match(messages.pop(),ok?/已刷新/:/网络错误/);
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
