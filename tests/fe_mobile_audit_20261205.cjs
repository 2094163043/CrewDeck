'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const asset = name => fs.readFileSync(path.join(__dirname, '../static', name), 'utf8');
const source = asset('app.js'), html = asset('index.html'), css = asset('app.css');
const start = '  init();';
assert.equal(source.split(start).length, 2);

// 使用实际渲染函数验证文字，涵盖已移除的渠道和只应去除相邻重复的副文。
const ctx = {window:{}, localStorage:{getItem:()=>null}, document:{documentElement:{dataset:{}},addEventListener(){},getElementById:()=>null,querySelector:()=>null}};
vm.runInNewContext(source.replace(start, 'Object.assign(globalThis,{state,authContent,modelBill});'), ctx);
ctx.state.engines = [
  {id:'codex', auth_detail:' None '}, {id:'agy', login_hint:'not logged in'},
  {id:'kimi', auth_detail:'自定义渠道 · example · example · 备用 · example'}
];
const subtexts = [...ctx.authContent().matchAll(/class="opt-sub">([^<]*)</g)].map(match => match[1]);
assert.deepEqual(subtexts, ['未登录','未登录','自定义渠道 · example · 备用 · example']);
ctx.state.customProviders = [{id:'custom_fb4a4a20',name:'example'}, {id:'custom_openai_official',name:'OpenAI 官方'}];
const bill = ctx.modelBill([...ctx.state.customProviders, {id:'custom_removed'}].map(({id}) => ({
  engine:id, model:'示例模型', pricing:{}, cost_usd:1, cost_known:true
})));
for (const name of ['example','OpenAI 官方','旧 API 渠道']) assert.ok(bill.includes('<strong>示例模型</strong><small>' + name + '</small>'));
assert.doesNotMatch(bill, /custom_/);
assert.match(html, /app\.css\?v=[0-9a-f]{8,}"/);
assert.match(html, /app\.js\?v=[0-9a-f]{8,}"/);
assert.match(source, /class="setting-choice"><div class="setting-copy"><strong>底栏监控胶囊/);
assert.match(source, /class="cli-diag-badges">/);
assert.match(source, /function openSheet\([^}]*\$\('sheetBody'\)\.scrollTop = 0/);
assert.match(source, /state\.usageTab = utab[^}]*redrawUsageView\(\);\s*\$\('sheetBody'\)\.scrollTop = 0/);
assert.match(css, /\.kpi-grid-3:not\(\.cli-diag-kpis\) > \.kpi-box:nth-child\(3\):last-child\s*\{\s*grid-column:\s*1 \/ -1/);
assert.match(css, /\.pty-quick-form \.pty-q-inp, \.wb-editor\.clean-input, #msgNavSearch\s*\{\s*font-size:\s*16px/);
assert.match(css, /@media\s*\(max-width:\s*820px\)[^\n]*#msgNav,#msgNavPanel,#msgNavPreview\s*\{\s*background:\s*var\(--surface\)/);
assert.match(css, /\.model-pop-list\s*\{\s*flex:\s*1 1 auto;\s*min-height:\s*0;/);
assert.match(css, /\.cli-diag-model\s*\{[^}]*word-break:\s*normal/);
console.log('移动端专项文案、滚动与样式契约通过');

// 复用移动端测试的浏览器启动器，数据和请求全部留在测试页面内。
function fixture() {
  const models = Array.from({length:24}, (_, i) => ({id:'model-' + i, label:'模型 ' + i}));
  Object.assign(state, {
    engines:[{id:'codex',logged_in:true,preset_models:models}, {id:'kimi',logged_in:false}],
    selectedEngine:'codex', selectedModel:'model-0',
    engineAccounts:{codex:{active:'default', items:[{id:'default',name:'默认账号'},{id:'second',name:'备用账号'}]}},
    usageCache:{analytics:{days:7},quotas:[]}
  });
  state.uiPrefs.show_unauth_engines = false;
  const longPath = '/workspace/' + 'long-directory'.repeat(18) + '/AGENTS.md';
  apiFetch = async url => {
    if (url.startsWith('/api/rules')) return {workspace:{mode:'dedicated',path:longPath,content:''},global_rules:{path:longPath}};
    if (url.endsWith('/cli-diagnostics')) return {steps:[{
      source:'main', step_no:1, turn_index:1, model:'gpt-6.2-astra',
      anomalies:['slow_tool','slow_ttft','cache_drop']
    }]};
    return {};
  };
  injectIcons();
  bindEvents();
  Object.assign(window, {openSettingsSheet, openRulesSheet, openCliDiagnosticsSheet, openSheet, closeSheet,
    showUsage() {state.usageTab='analytics'; openSheet('用量与配额',renderUsageSheetContent(),true);},
    showRunning() {
      state.activeThreadId = 'thread-' + 'x'.repeat(90);
      $('mainStage').classList.remove('is-empty');
      for (const id of ['stopBtn','contextChipBtn','speedChip']) $(id).hidden=false;
      $('sendBtn').hidden=true;
      $('modelChipLabel').textContent='Gemini 4 Pro';
      $('contextChipText').textContent='42.5k / 272k';
      $('speedChip').querySelector('span').textContent='125.8 tok/s · 已运行 12小时35分';
    }
  });
}

async function checkViewport(page, width, height) {
  const mobile = width <= 1024;
  await page.setViewport({width,height,isMobile:mobile,hasTouch:mobile});
  await page.setRequestInterception(true);
  page.on('request', req => {
    const url = new URL(req.url());
    if (req.isNavigationRequest()) return req.respond({contentType:'text/html', body:html.replace(/<script\b[^>]*>[\s\S]*?<\/script>|<link\b[^>]*>/gi,'')});
    if (url.pathname.startsWith('/static/fonts/')) return req.respond({body:fs.readFileSync(path.join(__dirname,'..',url.pathname))});
    return req.respond({status:204});
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://audit.test/');
  await page.addStyleTag({content:css});
  await page.addScriptTag({content:source.replace(start,'(' + fixture.toString() + ')();')});
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => openSettingsSheet('general'));
  const hud = await page.$eval('.hud-capsule-picks', picks => {
    const row = picks.parentElement, copy = row.querySelector('.setting-copy').getBoundingClientRect();
    return {count:picks.children.length,toggle:row.classList.contains('is-toggle'),
      full:copy.width >= row.getBoundingClientRect().width - 1, below:picks.getBoundingClientRect().top >= copy.bottom,
      wraps:picks.lastElementChild.offsetTop > picks.firstElementChild.offsetTop,
      fits:row.scrollWidth <= row.clientWidth};
  });
  assert.equal(hud.count,5); assert.ok(!hud.toggle && hud.fits);
  if (width <= 640) assert.ok(hud.full && hud.below && hud.wraps, JSON.stringify(hud));
  await page.click('#sheetCloseBtn');

  for (const running of [false,true]) {
    if (running) await page.evaluate(() => showRunning());
    await page.click('#modelChipBtn');
    await page.waitForSelector('#modelPopover footer [data-all-models]', {visible:true});
    const layout = await page.$eval('#modelPopover', pop => {
      const list=pop.querySelector('.model-pop-list'), rect=pop.getBoundingClientRect();
      const buttons=[...pop.querySelectorAll('footer button')];
      const reachable=buttons.every(btn=>{
        const b=btn.getBoundingClientRect();
        return b.top>=rect.top && b.bottom<=rect.bottom && btn.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2));
      });
      return {reachable,outer:pop.scrollHeight-pop.clientHeight,list:list.clientHeight,scrolls:list.scrollHeight>list.clientHeight};
    });
    assert.ok(layout.reachable && layout.outer<=1 && layout.list>0 && layout.scrolls, JSON.stringify({width,running,layout}));
    await page.click('#modelPopover [data-all-models]');
    await page.click('#modelPopover footer [data-settings="auth"]');
    await page.waitForSelector('#settingsPane[data-tab="auth"]');
    await page.click('#sheetCloseBtn');
  }
  if (width <= 640) {
    const bar = await page.$eval('.composer-pills', pills => {
      const label=document.querySelector('#modelChipLabel'),speed=document.querySelector('#speedChip');
      pills.scrollLeft=pills.scrollWidth;
      const b=speed.getBoundingClientRect(), actions=document.querySelector('#composerMoreBtn').getBoundingClientRect();
      return {label:label.scrollWidth<=label.clientWidth,moved:pills.scrollLeft>0,clear:b.right<=actions.left+1};
    });
    assert.ok(bar.label && bar.moved && bar.clear, JSON.stringify(bar));
  }
  await page.evaluate(() => openRulesSheet());
  const rules = await page.$eval('#rulesPane', pane => {
    const code=pane.querySelector('code');
    return [pane.scrollWidth-pane.clientWidth,code.scrollWidth-code.clientWidth,getComputedStyle(pane.querySelector('textarea')).fontSize];
  });
  assert.ok(rules[0]<=1 && rules[1]<=1);
  if (width<=640) assert.equal(rules[2],'16px');
  await page.evaluate(() => openCliDiagnosticsSheet());
  await page.waitForSelector('.cli-diag-badges');
  const diag = await page.$eval('.cli-diag', diag => {
    const rect=selector=>diag.querySelector(selector).getBoundingClientRect();
    const model=diag.querySelector('.is-steps .cli-diag-model');
    const line=document.createRange(); line.selectNodeContents(model);
    return {lines:line.getClientRects().length,src:rect('.cli-diag-src').width,cell:rect('[data-label="来源"]').width,
      badges:[...diag.querySelectorAll('.cli-diag-badge')].map(b=>b.getBoundingClientRect().top),
      cmdFits:diag.querySelector('.cli-diag-command code').scrollWidth<=diag.querySelector('.cli-diag-command code').clientWidth,
      copyFits:rect('[data-diag-copy]').right<=rect('.cli-diag-command').right,
      columns:getComputedStyle(diag.querySelector('.cli-diag-kpis')).gridTemplateColumns.split(' ').length};
  });
  assert.equal(diag.lines,1);
  if (width<=640) assert.ok(diag.src<diag.cell && new Set(diag.badges).size===1 && diag.cmdFits && diag.copyFits && diag.columns===1, JSON.stringify(diag));
  await page.evaluate(() => showUsage());
  const span = await page.$eval('.kpi-grid-3', grid=>grid.lastElementChild.getBoundingClientRect().width/grid.clientWidth);
  if (width<=680) assert.ok(span>=0.99); else assert.ok(span<0.5);
  const scroll = await page.evaluate(() => {
    const body=document.querySelector('#sheetBody'), content=body.innerHTML;
    body.scrollTop=200;
    const before=body.scrollTop;
    openSheet('用量与配额',content,true);
    const replaced=body.scrollTop;
    body.scrollTop=200;
    closeSheet(); openSheet('用量与配额',content,true);
    const reopened=body.scrollTop;
    body.scrollTop=200;
    body.querySelector('[data-usage-tab="quotas"]').click();
    return {before,replaced,reopened,tab:body.scrollTop};
  });
  assert.ok(scroll.before>0 && !scroll.replaced && !scroll.reopened && !scroll.tab,JSON.stringify(scroll));
  const style = await page.evaluate(() => {
    const byId=id=>getComputedStyle(document.getElementById(id)), surface=getComputedStyle(document.documentElement).getPropertyValue('--surface').trim();
    const sample=document.createElement('div'); sample.style.backgroundColor=surface; document.body.append(sample);
    return {bg:getComputedStyle(sample).backgroundColor,nav:['msgNav','msgNavPanel','msgNavPreview'].map(id=>byId(id).backgroundColor),
      fonts:['ptyCmdLabelInp','ptyCmdTextInp','msgNavSearch'].map(id=>byId(id).fontSize), min:byId('ptyCmdTextInp').minHeight};
  });
  if (width<=820) assert.ok(style.nav.every(color=>color===style.bg));
  if (width<=640) { assert.deepEqual(style.fonts,['16px','16px','16px']); assert.equal(style.min,'38px'); }
  assert.deepEqual(errors,[]);
}

async function browserAudit() {
  const launcher=process.env.TAILAI_BROWSER_LAUNCHER;
  if (!launcher) { console.log('设置 TAILAI_BROWSER_LAUNCHER 可运行多视口点击验收'); return; }
  const browser=await require(path.resolve(launcher))();
  try {
    for (const [width,height] of [[360,780],[390,844],[768,1024],[820,1180],[1024,768],[1440,900]]) {
      const page=await browser.newPage();
      page.setDefaultTimeout(5000);
      try { await checkViewport(page,width,height); console.log(width+'×'+height+' 专项通过'); }
      finally { await page.close(); }
    }
  } finally { await browser.close(); }
}
browserAudit().catch(error=>{console.error(error);process.exitCode=1;});
