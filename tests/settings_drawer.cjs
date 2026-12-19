'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../static/app.js'), 'utf8');
const appCss = fs.readFileSync(require.resolve('../static/app.css'), 'utf8');
const cssRule = (selector, declarationPattern) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const rules = Array.from(appCss.matchAll(new RegExp(escaped + '\\s*\\{([^}]*)\\}', 'g')), match => match[1]);
  return (declarationPattern ? rules.find(rule => declarationPattern.test(rule)) : rules[0]) || '';
};
const solidSmallRule = cssRule('.solid-btn.is-sm');
for (const declaration of ['height: 28px;', 'padding: 0 10px;', 'font-size: 11.8px;', 'border-radius: 8px;']) {
  assert.ok(solidSmallRule.includes(declaration), `全局 .solid-btn.is-sm 缺少 ${declaration}`);
}
assert.ok(appCss.indexOf('.solid-btn.is-sm {') < appCss.indexOf('#settingsSaveBar button {'), '全局小号按钮规则应位于保存栏高优先级规则之前');
assert.match(cssRule('#settingsSaveBar button'), /height:\s*36px;/);
const bannerRule = cssRule('body .ext-hub-banner', /padding:\s*12px 14px;/);
assert.match(bannerRule, /padding:\s*12px 14px;/);
assert.match(bannerRule, /gap:\s*10px 12px;/);
const bannerCopyRule = cssRule('body .ext-hub-banner-copy');
for (const declaration of ['flex: 1 1 240px;', 'gap: 3px;', 'font-size: 12.5px;', 'line-height: 1.5;']) {
  assert.ok(bannerCopyRule.includes(declaration), `扩展中心横幅文案缺少 ${declaration}`);
}
assert.match(cssRule('body .ext-hub-banner-copy strong'), /font-size:\s*14px;/);
assert.match(cssRule('body .ext-hub-banner-copy strong'), /line-height:\s*1\.4;/);
const bannerActionsRule = cssRule('body .ext-hub-banner-actions');
assert.match(bannerActionsRule, /gap:\s*6px;/);
assert.match(bannerActionsRule, /flex:\s*0 1 auto;/);
const bannerButtonRule = cssRule('body .ext-hub-banner-actions > button');
for (const declaration of ['height: 28px;', 'min-height: 28px;', 'padding: 0 10px;', 'font-size: 12px;', 'border-radius: 8px;', 'line-height: 1;']) {
  assert.ok(bannerButtonRule.includes(declaration), `扩展中心横幅按钮缺少 ${declaration}`);
}
const bannerPrimaryRule = cssRule('body .ext-hub-banner-actions .solid-btn');
assert.match(bannerPrimaryRule, /background:\s*var\(--accent-soft\);/);
assert.match(bannerPrimaryRule, /color:\s*var\(--accent\);/);
assert.match(cssRule('body .ext-hub-banner-actions .solid-btn:hover'), /background:\s*var\(--accent\);/);
assert.match(cssRule('body .ext-hub-banner-actions .solid-btn:hover'), /color:\s*#fff;/);
assert.match(cssRule('body .ext-hub-banner-actions .solid-btn::before'), /box-shadow:\s*none;/);
assert.match(cssRule('body .ext-hub-banner-actions .solid-btn::after'), /display:\s*none;/);
assert.match(cssRule('body .ext-hub-banner-actions .soft-btn'), /background:\s*var\(--surface\);/);
assert.match(cssRule('body .ext-hub-banner-actions .soft-btn:hover'), /background:\s*var\(--hover\);/);
assert.match(appCss, /@media \(max-width: 640px\) \{\s*body \.ext-hub-banner \{[^}]*\}\s*body \.ext-hub-banner-actions > button \{ min-height: 32px; height: auto; padding: 5px 10px; flex: 1 1 110px; \}/);
assert.match(appCss, /@media \(max-width: 390px\) \{[\s\S]*?\.ext-hub-banner-actions\) > \* \{ flex: 1 1 100%; \}/);
const androidEntry = /TailAIAndroid|TailAI\.apk|settingsApk|apkContent|\/api\/app\/info/i;
assert.doesNotMatch(source, androidEntry);
for (const file of ['index.html', 'app.css']) {
  assert.doesNotMatch(fs.readFileSync(require.resolve('../static/' + file), 'utf8'), androidEntry);
}
const element = () => ({dataset:{},hidden:true,style:{},offsetWidth:320,classList:{toggle(){},remove(){}},setAttribute(){},querySelector(){return null;},getBoundingClientRect(){return {left:90,bottom:614};}});
const nodes = Object.fromEntries(['sheetOverlay','sheetPanel','sheetBody','sheetTitle','modelPopover','modelChipBtn','topPcCombo'].map(key=>[key,element()]));
let anchorTop=580;
const ctx={navigator:{},window:{},innerWidth:920,innerHeight:720,setTimeout(){return 0;},clearTimeout(){},localStorage:{_m:{},getItem(k){return Object.hasOwn(this._m,k)?this._m[k]:null;},setItem(k,v){this._m[k]=String(v);}},requestAnimationFrame(){},document:{readyState:'loading',documentElement:{dataset:{theme:'light',chatWidth:'full'},setAttribute(k,v){if(k==='data-chat-width')this.dataset.chatWidth=v;else if(k==='data-theme')this.dataset.theme=v;}},addEventListener(){},getElementById:key=>nodes[key],querySelector:selector=>selector==='#imChannelsBlock'?null:({scrollTop:0,getBoundingClientRect:()=>selector==='.floating-header'?{bottom:50}:{top:anchorTop},closest:()=>null,contains:()=>false,querySelector:()=>null,querySelectorAll:()=>[]})}};
const pending=[];ctx.request=url=>new Promise(resolve=>pending.push({url,resolve}));
vm.runInNewContext(source.replace('  init();','  apiFetch=request; Object.assign(globalThis,{state,syncPcStatusUI,changeUsageDays,openSettingsSheet,openModelSheet,groupEngineModels,overviewQuotaRows,overviewProgress,applyChatWidth});'),ctx);
const droid={id:'droid',name:'Factory Droid',logged_in:true,preset_models:[{id:'claude-fable-5',label:'Fable'},{id:'claude-sonnet-5',label:'Sonnet'}]};
const buddy={id:'workbuddy',name:'WorkBuddy',logged_in:true,preset_models:[{id:'wb',label:'主模型',tag:'参考倍率 1.5×'}]};
ctx.state.engines=[droid,buddy,{id:'claude',name:'Claude',logged_in:false}];
ctx.state.selectedEngine='droid';ctx.state.uiPrefs.recent_models=[{engine:'droid',model:'claude-sonnet-5',effort:'high'},{engine:'claude',model:'未登录的最近模型'}];
assert.deepEqual(Array.from(ctx.groupEngineModels('droid',droid.preset_models),group=>group.rate),['4×','0.8×']);
function menu(engine){ctx.openModelSheet(engine);return nodes.modelPopover.innerHTML;}
const html=menu('droid');assert.match(html,/model-rate-badge mono">4×/);assert.match(html,/model-rate-badge mono">0\.8×/);assert.match(html,/最近常用/);assert.doesNotMatch(html,/未登录的最近模型|data-model-tab="claude"/);assert.match(html,/已隐藏 1 个未登录项/);assert.equal((html.match(/<footer\b/g)||[]).length,1);
assert.equal(nodes.modelPopover.style.top,'auto');assert.equal(nodes.modelPopover.style.maxHeight,'514px');
anchorTop=175;nodes.modelChipBtn.getBoundingClientRect=()=>({left:80,bottom:240});
assert.match(menu('workbuddy'),/model-rate-badge mono">参考 1\.5×/);assert.equal(nodes.modelPopover.style.top,'248px');
assert.match(menu('claude'),/data-model-tab="claude"/);ctx.state.uiPrefs.show_unauth_engines=true;assert.match(menu('droid'),/data-model-tab="claude"/);
const stale=/外观与阅读|铺满主区|推理折叠块|出正文|防裸连|实时验真|中转站/;
function pane(tab){
  ctx.openSettingsSheet(tab);
  const content=nodes.sheetBody.innerHTML, [nav,body]=content.split('</nav>');
  const tabs=Array.from(nav.matchAll(/data-settings-tab="([^"]+)"[^>]*>.*?<span>([^<]+)<\/span><\/button>/g),m=>[m[1],m[2]]);
  assert.deepEqual(tabs,[['general','通用与外观'],['channels','推送与通道'],['auth','模型与账号'],['cowork','扩展与自动化'],['network','网络与本机'],['system','安全与管理']]);
  assert.equal((nav.match(/data-settings-tab=/g)||[]).length,6);
  assert.doesNotMatch(nav,/settings-nav-foot|data-open-pty="1"|↗|settings-ext|data-open-usage|data-settings-tab="(?:custom|usage)"/);
  const authTab=['auth','custom'].includes(tab);
  if(authTab){
    assert.match(body,/data-setting="show_local_gateways"/);
    if(ctx.state.uiPrefs.show_local_gateways){
      assert.match(body,/管理官方账号登录、API Key 接入与本机网关[\s\S]*API Key 凭据池与本机网关/);
      assert.match(body,/id="gatewayDiscoverCard"/);
      assert.match(body,/保存的 Key 与本机网关须挂载到 Codex、Claude Code、Factory Droid 或 Pi 后使用。/);
    }else{
      assert.match(body,/管理官方账号登录与 API Key 接入[\s\S]*<summary>API Key 凭据池<\/summary>/);
      assert.doesNotMatch(body,/管理官方账号登录、API Key 接入与本机网关|API Key 凭据池与本机网关|id="gatewayDiscoverCard"|保存的 Key 与本机网关/);
      assert.match(body,/保存的 API Key 须挂载到 Codex、Claude Code、Factory Droid 或 Pi 后使用。/);
    }
  }
  assert.doesNotMatch(content,stale);
  // 标题总结与通用化配置折叠区允许原生下拉，其余设置区仍拒绝意外引入的 select。
  const contentWithoutTitleSelects=content
    .replace(/<select\b[^>]*id="autoTitle(?:Engine|Model)Sel"[\s\S]*?<\/select>/g,'')
    .replace(/<details\b[^>]*id="(?:translateConfigFold|customExitsFold|modelMetadataFold|localGatewaysFold|workbenchCustomFold|remoteQuotaDetails|clientSyncFold|pushExternalChannels|imDefaultsFold|imWechatAdvancedFold|imFeishuAdvancedFold|imTelegramAdvancedFold)"[^>]*>[\s\S]*?<\/details>/g,'');
  assert.doesNotMatch(contentWithoutTitleSelects,/<select\b/i);
  assert.equal(body.includes('data-setting="show_unauth_engines"'),authTab);
  if(tab==='cowork'){
    // 去重收口：仅保留 cli / cron 两张独立卡，其余入口收敛进顶部扩展中心汇总横幅。
    assert.equal((body.match(/class="cowork-entry-card"/g)||[]).length,2);
    assert.deepEqual(Array.from(body.matchAll(/data-cowork-open="([^"]+)"/g),m=>m[1]),['cli','cron']);
    assert.doesNotMatch(body,/data-cowork-open="(?:mcp|skills|plugins)"/);
    assert.match(body,/class="ext-hub-banner"[\s\S]*扩展中心（Skill · 市场 · MCP · 插件）[\s\S]*管理助手、技能、MCP 与插件[\s\S]*探索技能与 MCP 市场[\s\S]*data-open-ext-hub="skills"[^>]*>打开扩展中心</);
    assert.match(body,/data-open-ext-hub="skill-market"[^>]*>探索技能市场</);
    assert.match(body,/data-open-ext-hub="mcp-market"[^>]*>MCP 市场</);
    assert.match(body,/CLI 发现与内置 Agent[\s\S]*可视化 Cron 速填/);
  }
  return body;
}
ctx.state.usageCache={analytics:{days:ctx.state.usageDays}};
// 渠道表单默认收起，自定义页签改为展示「+ 新增 API 渠道」入口按钮。
const indexHtml=fs.readFileSync(require.resolve('../static/index.html'),'utf8');
assert.match(indexHtml,/<aside id="overviewDrawer"[\s\S]*data-drawer-tool="preview"[^>]*>[\s\S]*实时预览[\s\S]*data-drawer-tool="board"[^>]*>[\s\S]*并行看板/);
for(const [tab,marker] of Object.entries({general:'通用与外观',channels:'IM 聊天通道',auth:'刷新状态',cowork:'扩展中心（Skill · 市场 · MCP · 插件）',custom:'新增 API 渠道',network:'检测连通性',system:'登录与访问控制'})){
  const body=pane(tab);assert.ok(body.includes(marker));
  if(tab==='system'){
    assert.doesNotMatch(body,/宿主机终端|data-open-pty/);
    // 未配置管理台外链时隐藏入口卡片，配置后重绘才出现。
    assert.equal(ctx.state.adminPanelUrl,'');
    assert.doesNotMatch(body,/class="setting-link-card"/);
    ctx.state.adminPanelUrl='https://panel.example.test/';
    const adminBody=pane('system');
    assert.match(adminBody,/<section class="setting-card setting-link-card">[\s\S]*管理工作台[\s\S]*href="https:\/\/panel\.example\.test\/"/);
    ctx.state.adminPanelUrl='';
    assert.doesNotMatch(body,androidEntry);
  }
  if(tab==='channels'){
    assert.match(body,/id="pushSettingsBlock"/);
    assert.match(body,/id="imChannelsBlock"/);
    assert.deepEqual(Array.from(body.matchAll(/class="setting-switch" role="switch"[^>]*data-setting="([^"]+)"/g),m=>m[1]),['task_popup_notify','browser_notify']);
  }
  if(tab==='general'){
    assert.doesNotMatch(body,/id="pushSettingsBlock"|id="imChannelsBlock"/);
    assert.match(body,/class="setting-seg"/);assert.match(body,/>铺满<[^]*>宽屏<[^]*>适中</);
    assert.deepEqual(Array.from(body.matchAll(/class="setting-switch" role="switch"[^>]*data-setting="([^"]+)"/g),m=>m[1]),['enter']);
    assert.doesNotMatch(body,/data-setting="task_popup_notify"|data-setting="browser_notify"/);
  }
  if(tab==='network'){
    assert.match(body,/id="exitNetworkCard"/);
    assert.match(body,/出口线路实况与默认分流规则/);
    assert.match(body,/物理线路/);
    assert.match(body,/默认分流规则/);
    assert.match(body,/自建与国内渠道 \/ 思考翻译 → 甲骨文新加坡直出/);
    assert.doesNotMatch(body,/data-set-exit="auto"/);
    assert.match(body,/id="customExitsFold"/);
  }
}
ctx.state.uiPrefs.show_local_gateways=true;
const enabledAuth=pane('auth');
assert.match(enabledAuth,/管理官方账号登录、API Key 接入与本机网关[\s\S]*API Key 凭据池与本机网关/);
assert.match(enabledAuth,/id="gatewayDiscoverCard"/);
ctx.state.uiPrefs.show_local_gateways=false;
for(const [online,mode,marker] of [[false,'A','电脑离线'],[true,'A','pcUnlockBForm'],[true,'B','pcSheetLockABtn']]){
  ctx.state.pcHosts=[{online,ws_connected:online,mode,host_label:'测试电脑'}];
  const networkBody=pane('network');
  assert.ok(networkBody.includes(marker));
  assert.match(networkBody,/<ul class="setting-feature-list">/);
}
ctx.applyChatWidth('wide');assert.equal(ctx.document.documentElement.dataset.chatWidth,'wide');assert.equal(ctx.localStorage.getItem('tailai_chat_width'),'wide');
ctx.applyChatWidth('invalid');assert.equal(ctx.document.documentElement.dataset.chatWidth,'full');
const rows=ctx.overviewQuotaRows({quotas:[{engine:'private',logged_in:false,windows:[{label:'私有额度',used_pct:10}]},{engine:'agy',logged_in:true,windows:[{label:'Gemini 5h',used_pct:4},{label:'Claude/GPT 周',used_pct:85}]}]});
assert.equal(rows.length,2);assert.match(rows[0],/Gemini[\s\S]*96%/);assert.match(rows[1],/Claude\/GPT[\s\S]*hot[\s\S]*15%/);assert.doesNotMatch(rows.join(''),/私有额度/);
const progress=ctx.overviewProgress({duration_ms:65000,tool_events:[{name:'TodoWrite',detail:{todos:[{content:'检查',status:'completed'},{content:'测试',status:'in_progress'}]}}]});
assert.match(progress,/任务进度 1\/2/);assert.match(progress,/50%/);assert.match(progress,/✓ 检查/);assert.match(progress,/工具调用 1 ›[\s\S]*01:05/);assert.match(ctx.overviewProgress(),/上下文/);
for(const [scope,session,id,mode,connected,hidden] of [
  ['cloud',null,null,'A',true,true], ['pc',null,null,'A',true,false],
  ['cloud',{},null,'A',true,false], ['cloud',null,'pc-session','A',true,false],
  ['cloud',null,null,'B',true,false], ['cloud',null,null,'B',false,true],
]){
  Object.assign(ctx.state,{sideScope:scope,activePcSession:session,activePcSessionId:id,pcHosts:[{mode,ws_connected:connected}]});
  ctx.syncPcStatusUI();
  assert.equal(nodes.topPcCombo.hidden,hidden);
}
async function standaloneUsage(){
  const classes=new Set();
  nodes.sheetPanel.classList.toggle=(key,on)=>on?classes.add(key):classes.delete(key);
  ctx.state.usageCache=null;
  ctx.state.usageTab='analytics';
  ctx.openSettingsSheet('usage');
  assert.equal(nodes.sheetTitle.textContent,'用量与配额');
  assert.equal(nodes.sheetOverlay.hidden,false);
  assert.ok(classes.has('is-wide'));
  assert.ok(!classes.has('is-settings'));
  assert.doesNotMatch(nodes.sheetBody.innerHTML,/settings-nav|id="settingsPane"/);
  assert.equal(ctx.state.usageTab,'quotas');
  const request=pending.find(r=>r.url.startsWith('/api/usage/summary?days=7'));
  assert.ok(request);
  request.resolve({analytics:{days:7}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(nodes.sheetBody.innerHTML,/data-usage-tab="quotas"/);
  const change=ctx.changeUsageDays(30);
  pending.at(-1).resolve({analytics:{days:30}});
  await change;
  assert.equal(ctx.state.usageCache.analytics.days,30);
  assert.match(nodes.sheetBody.innerHTML,/data-usage-tab="quotas"/);
}
standaloneUsage().then(()=>console.log('设置导航、本机状态、独立用量刷新与选模测试通过')).catch(err=>{console.error(err);process.exitCode=1;});
