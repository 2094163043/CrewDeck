'use strict';

const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const files = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: wait} = require('node:timers/promises');

const project = path.resolve(__dirname, '..');
const binary = process.env.CHROMIUM_BIN ||
  ['/tmp/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(fs.existsSync);
const python = process.env.TAILAI_TEST_PYTHON || path.join(project, '.venv/bin/python');
const viewports = [
  [1440, 900, 'light', false],
  [1440, 900, 'dark', false],
  [1024, 768, 'light', true],
  [820, 1180, 'light', true],
  [390, 844, 'light', true],
  [320, 640, 'light', true],
];

// 保留真实路由、绑定文件、SQLite 和 WebSocket，仅固定外部模型清单和探测。
const isolate = String.raw`
import json
import os
from pathlib import Path
from uuid import uuid4
import uvicorn
from modules import config
config.DEFAULT_WORKSPACES[:] = [dict(name='隔离工作区', path=str(config.WORKSPACES_ROOT / 'default'))]
from modules import custom_providers as cp, gateway_bridge as gb, engine_accounts as ea
from modules import http_routes, cli_runners as cli
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter

root = Path(os.environ['HUB_APP_ROOT']).resolve()
assert config.DB_PATH == root / 'data/hub.db'
assert ea.ROOT == root / 'home/.engine-accounts'
for d in (config.DATA_DIR, config.HOME_DIR, config.LOG_DIR, config.WORKSPACES_ROOT):
    d.mkdir(parents=True, exist_ok=True)
for ws in config.DEFAULT_WORKSPACES:
    directory = Path(ws['path']).resolve()
    assert directory.is_relative_to(root)
    directory.mkdir(parents=True, exist_ok=True)

npu = ['gpt-6.2-sol', 'gpt-6.2-astra'] + [f'npu-model-{i:02}' for i in range(3, 27)]
official = ['gpt-4.1-mini'] + [f'gpt-demo-{i:02}' for i in range(2, 46)]
async def remote_models(base_url, *args, **kwargs):
    if base_url == cp.OFFICIAL_BASE:
        return official
    if 'npu.example.test' in base_url:
        return npu
    if 'example.test' in base_url:
        return ['claude-demo-main', 'claude-demo-spare']
    raise AssertionError('意外的模型目录请求')

async def discover(db, force):
    return {'magpie': {'ok': False}, 'sub2api': {'ok': False}, 'gateway_bindings': gb.bindings(db)}

cp.fetch_remote_models = http_routes.fetch_remote_models = remote_models
gb.discover_gateways = discover
db = HubDatabase(config.DB_PATH)
router = LocalExitProxyRouter(port=0)
runner = cli.ThreadRunManager(db, router)
async def engine_status(force=False):
    return [dict(spec, installed=True, logged_in=key in ('codex', 'claude'))
            | gb.engine_status(db, key) for key, spec in config.ENGINE_SPECS.items()]
async def exits(**kwargs):
    return []
async def quotas(self, **kwargs):
    return []
runner.inspect_engines_status = engine_status
router.list_exits_with_status = exits
http_routes.QuotaInspector.get_all_quotas = quotas

import asyncio
asyncio.run(cp.configure_official(db, router, uuid4().hex, 'oracle_sg'))
provider = cp.upsert_custom_provider(db, 'NPU365', 'https://npu.example.test/v1', uuid4().hex,
                                    'openai-responses', 'oracle_sg', npu, default_model=npu[0], provider_id='npu')
npu_id = gb.bind_cli(db, dict(engine='codex', provider_id=provider['id'], activate=True))
official_id = gb.bind_cli(db, dict(engine='codex', provider_id=cp.OFFICIAL_ID))
db.set_setting('ui_prefs', {'last_engine': 'codex', 'default_subagent': 'codex'})
legacy = db.create_thread('已挂载的旧渠道', preferred_engine=provider['id'], preferred_model='gpt-6.2-sol')
db.add_message(legacy['id'], 'assistant', '旧渠道的历史回复。', engine=provider['id'], model='gpt-6.2-sol')
loose = cp.upsert_custom_provider(db, '未挂载的旧渠道', 'https://loose.example.test/v1', uuid4().hex,
                                 'openai', 'oracle_sg', ['legacy-model'], provider_id='loose')
unbound = db.create_thread('未挂载的旧会话', preferred_engine=loose['id'], preferred_model='legacy-model')
print('FIXTURE ' + json.dumps(dict(npu=npu_id, official=official_id, legacy=legacy['id'], unbound=unbound['id'])), flush=True)
app = http_routes.build_api_app(db, router, runner)
uvicorn.run(app, host='127.0.0.1', port=0, lifespan='off', timeout_graceful_shutdown=2)
`;

async function until(check, label, milliseconds = 8000) {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await wait(45);
  }
  throw new Error('等待超时 · ' + label);
}

function startProcess(command, args, options) {
  const child = spawn(command, args, {...options, stdio:['ignore','pipe','pipe']});
  const process = {child, output:'', error:null, exited:false};
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', data => { process.output = (process.output + data).slice(-40000); });
  }
  child.on('error', error => { process.error = error; });
  child.on('exit', () => { process.exited = true; });
  return process;
}

async function stopProcess(process) {
  if (!process || process.exited || process.error) return;
  const closed = once(process.child, 'close');
  process.child.kill();
  await Promise.race([closed, wait(3000, null, {ref:false})]);
  if (!process.exited) process.child.kill('SIGKILL');
}

async function browserConnection(endpoint) {
  const socket = new WebSocket(endpoint);
  await Promise.race([once(socket, 'open'), wait(8000, null, {ref:false}).then(() => {throw new Error('Chromium 调试连接超时');})]);
  let id = 0;
  const requests = new Map(), listeners = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id) requests.get(message.id)?.(message);
    else listeners.get(message.sessionId)?.(message);
  });
  function call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const seq = ++id;
      const timeout = setTimeout(() => {
        requests.delete(seq);
        reject(new Error('Chromium 调试命令超时 · ' + method));
      }, 8000);
      requests.set(seq, response => {
        requests.delete(seq);
        clearTimeout(timeout);
        if (response.error) reject(new Error(method + ' · ' + response.error.message));
        else resolve(response.result);
      });
      socket.send(JSON.stringify({id:seq, method, params, sessionId}));
    });
  }
  return {socket, call, listeners};
}

async function auditViewport(cdp, origin, fixture, viewport, index) {
  const [width, height, theme, touch] = viewport;
  const heading = `${width}×${height} ${theme === 'light' ? '浅色' : '深色'}`;
  const {browserContextId} = await cdp.call('Target.createBrowserContext');
  const {targetId} = await cdp.call('Target.createTarget', {browserContextId, url:'about:blank'});
  const {sessionId} = await cdp.call('Target.attachToTarget', {targetId, flatten:true});
  const dev = (method, params) => cdp.call(method, params, sessionId);
  const errors = [], requests = [];
  let taps = 0, checks = 0, minimumFont = Infinity;
  let stage = '加载首页';
  cdp.listeners.set(sessionId, ({method, params}) => {
    if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') errors.push(params.args.map(arg => arg.value || arg.description).join(' '));
    if (method === 'Log.entryAdded' && params.entry.level === 'error') errors.push(params.entry.text);
    if (method === 'Network.requestWillBeSent' && params.request.method === 'POST')
      requests.push({path:new URL(params.request.url).pathname, body:params.request.postData});
  });
  async function evaluate(expression) {
    const response = await dev('Runtime.evaluate', {expression, awaitPromise:true, returnByValue:true});
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result.value;
  }
  const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const mobileUi = width <= 640;
  const modelEntry = mobileUi ? '#mobileTopModelBtn' : '#modelChipBtn';
  const textOf = selector => evaluate(`${q(selector)}?.textContent || ''`);
  const count = selector => evaluate(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
  const visible = selector => evaluate(`Boolean(${q(selector)}?.getClientRects().length)`);
  const pressed = selector => evaluate(`${q(selector)}?.getAttribute('aria-pressed') === 'true'`);
  async function click(selector, edge = false) {
    const point = await until(() => evaluate(`(() => {
      const el = ${q(selector)};
      if (!el?.getClientRects().length || el.disabled) return null;
      el.scrollIntoView({block:'nearest',inline:'nearest'});
      const r = el.getBoundingClientRect(), x = ${edge?'r.right - 8':'r.x + r.width / 2'}, y = r.y + r.height / 2;
      const hit = document.elementFromPoint(x,y);
      return el === hit || el.contains(hit) ? {x,y} : null;
    })()`), '按钮可点且无遮挡 ' + selector);
    if (touch) {
      await dev('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[point]});
      await dev('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]});
    } else {
      await dev('Input.dispatchMouseEvent', {type:'mousePressed', ...point, button:'left', clickCount:1});
      await dev('Input.dispatchMouseEvent', {type:'mouseReleased', ...point, button:'left', clickCount:1});
    }
    taps++;
  }
  async function input(selector, value) {
    await click(selector);
    await dev('Input.insertText', {text:value});
    assert.equal(await evaluate(`${q(selector)}.value`), value, selector);
  }
  async function layout(label, roots, buttonGroups, inputs = []) {
    const result = await evaluate(`(() => {
      const take = selectors => [...new Set(selectors.flatMap(s => [...document.querySelectorAll(s)]))].filter(el=>el.getClientRects().length);
      const overflow = [document.documentElement, ...take(${JSON.stringify(roots)})]
        .filter(el => el.scrollWidth > el.clientWidth).map(el=>[el.id || el.className,el.scrollWidth,el.clientWidth]);
      const overlap = [];
      for (const group of take(${JSON.stringify(buttonGroups)})) {
        const buttons = [...group.querySelectorAll('button')].filter(el => el.getClientRects().length);
        const rects = buttons.map(el => el.getBoundingClientRect());
        for (let i=0;i<rects.length;i++) for(let j=i+1;j<rects.length;j++){
          const a=rects[i],b=rects[j];
          if(Math.min(a.right,b.right)-Math.max(a.left,b.left)>0.5 && Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>0.5)
            overlap.push([buttons[i].textContent.trim(),buttons[j].textContent.trim()]);
        }
      }
      const fonts = take(${JSON.stringify(inputs)})
        .filter(el => !el.matches('input[type="radio"],input[type="checkbox"],input[type="hidden"]'))
        .map(el => parseFloat(getComputedStyle(el).fontSize));
      return {overflow,overlap,fonts};
    })()`);
    assert.deepEqual(result.overflow, [], label + ' 横向溢出');
    assert.deepEqual(result.overlap, [], label + ' 按钮重叠');
    if (touch && inputs.length) {
      assert.ok(result.fonts.length, label + ' 未测到输入框');
      // 苹果触屏要求 ≥16px 防聚焦放大；非苹果触屏沿用样式表的 13.5px 紧凑字号。
      const floor = await evaluate("document.documentElement.classList.contains('is-apple-touch') ? 16 : 13.5");
      assert.ok(result.fonts.every(size => size >= floor), label + ' 触屏字号 ' + result.fonts);
      minimumFont = Math.min(minimumFont, ...result.fonts);
    }
    checks++;
  }

  try {
    for (const domain of ['Page','Runtime','Log','Network']) await dev(domain+'.enable');
    await dev('Emulation.setDeviceMetricsOverride', {width,height,mobile:touch,deviceScaleFactor:1});
    await dev('Emulation.setTouchEmulationEnabled', {enabled:touch, maxTouchPoints:1});
    await dev('Page.addScriptToEvaluateOnNewDocument', {source:`localStorage.setItem('tailai_theme',${JSON.stringify(theme)});localStorage.setItem('tailai:onboarding:v1',JSON.stringify({status:'skipped',local_onboarding_done:true}));localStorage.setItem('crewdeck_settings_legacy_v1','1');`});
    await dev('Page.navigate', {url:origin+'/#thread='+fixture.legacy});
    await until(() => evaluate("document.querySelector('#chatStream')?.textContent.includes('旧渠道的历史回复')"), '旧会话加载');
    assert.equal(await evaluate('innerWidth'), width);
    assert.equal(await evaluate('innerHeight'), height);
    assert.equal(await evaluate('document.documentElement.dataset.theme'), theme);
    assert.match(await textOf('#chatStream'), /NPU365/);
    assert.match(await textOf('#modelChipLabel'), /Codex · NPU365/);

    stage = '主账号与模型目录';
    await click(modelEntry);
    const main = '#modelPopover';
    const npu = '[data-model-account="'+fixture.npu+'"]';
    const official = '[data-model-account="'+fixture.official+'"]';
    const modelCount = () => count(main+' .model-opt-row');
    // 账号条默认收起，先展开再校验主账号与模型目录。
    await click(main+' [data-account-picker-toggle="model-account"]');
    await until(async () => await count(main+' '+npu) > 0,'主账号按钮排展开');
    assert.match(await textOf(main+' '+npu), /NPU365 · Key/);
    assert.match(await textOf(main+' '+official), /OpenAI 官方 API · Key/);
    // 未登录的默认账号已被后端剔除，选模浮层不再出现「默认账号」项。
    assert.equal(await count(main+' [data-model-account="default"]'),0,'未登录默认账号不应出现');
    assert.equal(await modelCount(),26);
    assert.equal(await count(main+' [data-model-tab^="custom_"]'),0);
    await layout(stage,[main,main+' .model-tabs',main+' .cli-account-choices',main+' .model-pop-list'],
      [main+' .cli-account-choices', main+' .model-tabs',main+' footer'],[main+' #modelFilterInp','#promptInput']);
    await click(main+' '+official);
    // 切号后账号选择器自动收起，改由锁定账号条确认当前渠道。
    await until(async () => await modelCount()===45,'官方账号 45 个模型');
    assert.match(await textOf(main+' .cli-account-bar'),/已锁定 · OpenAI 官方 API · Key/);
    assert.equal(await evaluate(`${q(main+' [data-account-picker-toggle="model-account"]')}.getAttribute('aria-expanded')`),'false','主账号切号后应收起');
    assert.match(await textOf('#modelChipLabel'),/Codex · OpenAI 官方 API/);
    if(width<=640)assert.equal(await evaluate(`(() => {
      const label=document.querySelector('#mobileTopModelLabel');
      return Boolean(label) && getComputedStyle(label).textOverflow === 'ellipsis';
    })()`),true,'手机顶栏模型短名应支持单行省略');
    assert.equal(await visible(main),true,'账号切换后浮层持续打开');
    await click(main+' [data-account-picker-toggle="model-account"]');
    await until(async () => await count(main+' '+npu) > 0,'二次切换前展开主账号按钮排');
    await click(main+' '+npu);
    await until(async () => await modelCount()===26,'NPU365 账号 26 个模型');
    assert.match(await textOf(main+' .cli-account-bar'),/已锁定 · NPU365 · Key/);

    stage = '执行模式与独立账号';
    // 手机端模式入口固定在左下角组合控件内，不再藏在更多工具中。
    if(width<=640){
      assert.equal(await visible('#mobileTopModelBtn'),true,'手机顶栏模型入口应可见');
      assert.equal(await visible('#mobileComposerPlusBtn'),true,'手机底栏 + 入口应可见');
      assert.equal(await visible('#modelModeCombo #modeChipBtn'),false,'手机旧外置模型/模式胶囊应隐藏');
      if (!await visible(main)) await click(modelEntry);
      await until(() => visible(main),'手机打开主选模');
      await layout('手机输入底栏',['.composer-bar',main],['.composer-bar'],['#promptInput']);
      assert.equal(await evaluate(`(() => {
        const pop=document.querySelector('#modelPopover');
        const r=pop.getBoundingClientRect();
        return pop.classList.contains('is-mobile-sheet') && r.left>=-1 && r.right<=innerWidth+1 && r.top>=-1 && r.bottom<=innerHeight+1;
      })()`),true,'手机选模浮层应为视口内底部抽屉');
    } else if (!await evaluate("document.querySelector('#modelPopover')?.classList.contains('is-mobile-sheet')")) {
      await click('#modeChipBtn');
    }
    const mode = '#modelPopover';
    await click(mode+' [data-mode="delegate"]');
    if (await evaluate(`document.querySelector('${mode}')?.dataset.popoverTab !== 'subagent'`) && await visible(mode+' button[data-popover-tab="subagent"]')) {
      await click(mode+' button[data-popover-tab="subagent"]');
    }
    await until(async () => await evaluate(`document.querySelector('${mode}')?.dataset.popoverTab==='subagent'`), '切入主审子做展开子代理页签');
    await click(mode+' [data-harness="codex"]');
    await until(async () => await count(mode+' [data-model]') === 26, '等待子代理切到 Codex 并加载 26 个模型');
    // 未登录默认账号已剔除，子代理账号列表只保留已绑定的 NPU365 与官方 Key；当前默认落在 NPU365。
    assert.equal(await count(mode+' [data-subagent-account="default"]'),0,'未登录默认账号不应出现');
    assert.equal(await count(mode+' [data-model]'),26,'NPU365 账号的原生预设模型数');
    assert.match(await textOf('#modelChipLabel'),/Codex · NPU365/);
    await layout('原生子代理目录',[mode,mode+' .cli-account-bar',mode+' .mode-models'],
      [mode+' .cli-account-bar',mode+' .mode-models',mode+' .mode-efforts'],['#promptInput']);
    await click(mode+' [data-account-picker-toggle="subagent-account"]');
    await until(async () => await count(mode+' [data-subagent-account="'+fixture.official+'"]') > 0,'展开子代理账号按钮排');
    await click(mode+' [data-subagent-account="'+fixture.official+'"]');
    await until(async () => await count(mode+' [data-model]')===45,'子代理官方账号 45 个模型');
    assert.match(await textOf(mode+' .cli-account-bar'),/已锁定 · OpenAI 官方 API · Key/);
    await click(mode+' [data-account-picker-toggle="subagent-account"]');
    await until(async () => await count(mode+' [data-subagent-account="'+fixture.npu+'"]') > 0,'二次切换前展开子代理账号按钮排');
    await click(mode+' [data-subagent-account="'+fixture.npu+'"]');
    await until(async () => await count(mode+' [data-model]')===26,'子代理 NPU365 账号 26 个模型');
    assert.match(await textOf(mode+' .cli-account-bar'),/已锁定 · NPU365 · Key/);
    const model = await evaluate(`[...document.querySelectorAll('${mode} [data-model]')].find(el=>el.textContent.includes('gpt-6.2-sol')).dataset.model`);
    await click(mode+' [data-model="'+model+'"]');
    const high = await evaluate(`[...document.querySelectorAll('${mode} [data-level]')].find(el=>el.textContent==='High').dataset.level`);
    await click(mode+' [data-level="'+high+'"]');
    // 角色页签沿用紧凑摘要口径：锁定账号显示「锁:」，思考深度仅保留在左侧胶囊。
    assert.match(await textOf(mode+' [data-popover-tab="subagent"] small'),/Codex · 锁:NPU365 · gpt-6\.2-sol/);
    assert.match(await textOf('#modeChipText'),/Codex · 锁:NPU365 · gpt-6\.2-sol · High/);
    assert.equal(await count(mode+' [data-harness^="custom_"]'),0);
    await layout(stage,[mode,mode+' .model-role-tabs',mode+' .mode-models'],
      [mode+' .cli-account-choices',mode+' .model-tabs',mode+' .mode-efforts',mode+' footer'],[mode+' [data-filter]']);
    const stored = await until(async () => {
      const prefs = await evaluate("fetch('/api/ui-prefs').then(r=>r.json()).then(data=>data.ui_prefs)");
      return prefs.default_subagent_account === fixture.npu && prefs.default_subagent_effort === 'high' ? prefs : null;
    }, '子代理偏好持久化');
    assert.equal(stored.subagent_models.codex.account,fixture.npu);
    assert.equal(stored.subagent_models.codex.model,'gpt-6.2-sol');
    assert.equal(requests.filter(request => request.path==='/api/engine-accounts/codex/switch').length,2);
    if(width>640 && !await evaluate("document.querySelector('#modelPopover')?.classList.contains('is-mobile-sheet')")) await click('#modeChipBtn');
    else {
      await dev('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27,nativeVirtualKeyCode:27});
      await dev('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27,nativeVirtualKeyCode:27});
      await until(async () => !(await visible(main)), '底部抽屉关闭选模浮层');
    }

    stage = 'CLI 账号管理';
    if (!await visible('#sideSettingsBtn') || !await evaluate("document.querySelector('#sidebar').getBoundingClientRect().right > 0"))
      await click('#toggleSidebarBtn');
    await click('#sideSettingsBtn');
    await click('#sheetBody [data-settings-tab="auth"]');
    await click('#settingsPane [data-manage-accounts="codex"]');
    await click('#accountPanel [data-account-mode="key"]');
    await until(async () => {
      if (await evaluate("document.querySelector('#accountPanel')?.dataset?.mode === 'key'")) return true;
      await click('#accountPanel [data-account-mode="key"]');
      return false;
    }, '等待切换至 API Key / 网关接入分段');
    assert.equal(await count('#accountGatewayForm input[name="provider_id"][value="custom_openai_official"]'),1);
    assert.equal(await count('#accountGatewayForm input[name="provider_id"][value="custom_npu"]'),1);
    assert.equal(await evaluate(`${q('#accountGatewayForm [name=reuse_model]')}.required`),false);
    await click('#accountGatewayForm label:has(input[name=source][value=new])');
    assert.equal(await count('#accountGatewayForm input[name=protocol][value=anthropic]'),0);
    assert.equal(await count('#accountGatewayForm input[name=protocol]'),2);
    assert.equal(await evaluate(`${q('#accountGatewayForm [name=model]')}.required`),false);
    await layout(stage,['#sheetBody','#settingsPane','#accountPanel','#accountGatewayForm'],
      ['#accountPanel .setting-seg','#accountGatewayForm .effort-pills'],['#accountGatewayForm [name=base_url]','#accountGatewayForm [name=api_key]','#accountGatewayForm [name=model]']);
    await click('#settingsPane .settings-pane-head [data-settings-tab="auth"]');
    // 账号表单已改动时，返回凭据池会先询问是否放弃未保存内容。
    if (await visible('#settingsGuardDiscardBtn')) await click('#settingsGuardDiscardBtn');

    stage = '凭据池与一步挂载';
    const pool = '#independentApiSection';
    await until(() => visible(pool+' > summary'),'返回凭据池');
    await click(pool+' > summary');
    assert.match(await textOf(pool+' > summary'), /API Key 凭据池/);
    assert.doesNotMatch(await textOf(pool), /选模使用/);
    // 已有渠道时新建渠道表单默认收起，先点「新增 API 渠道」露出表单。
    await click('#openNewChannelFormBtn');
    await until(() => visible('#customProviderForm'), '新建渠道表单展开');
    for (const id of ['custom_openai_official','custom_npu']) {
      const card = '#gatewaySavedCards .quota-card:has(button[data-provider="'+id+'"][data-gw-action="bind"])';
      assert.match(await textOf(card+' .gw-binding'),/Codex/);
      await click(card+' .is-accent[data-gw-action="bind"]');
      await until(() => visible(card+' .gw-bind-form'),'挂载详情展开');
      assert.equal(await count(card+' .gw-bind-form input[name=engine][value=claude]'),0);
      await layout('挂载详情',[card,card+' .gw-bind-form'],[card+' .quota-actions',card+' .gw-chips'],[card+' .gw-bind-form [name=name]']);
      await click(card+' [data-gw-action="cancel-bind"]');
    }
    const form = '#customProviderForm';
    assert.equal(await evaluate(`${q(form+' input[name=bind_engine]:checked')}.value`),'codex');
    assert.equal(await count(form+' [data-draft-proto]'),3);
    await click(form+' [data-draft-proto="anthropic"]');
    assert.equal(await evaluate(`${q(form+' input[name=bind_engine]:checked')}.value`),'claude');
    assert.equal(await count(form+' input[name=bind_engine][value=codex]'),0);
    const withoutMount = form+' label:has(input[name=bind_engine][value=""])';
    await click(withoutMount);
    assert.equal(await evaluate(`${q(form+' [name=bind_activate]')}.disabled`),true);
    await click(form+' label:has(input[name=bind_engine][value=claude])');
    assert.equal(await evaluate(`${q(form+' [name=bind_activate]')}.checked`),true);
    await layout(stage,['#sheetBody','#settingsPane',pool,'#gatewaySavedCards',form],
      ['#gatewaySavedCards .quota-actions',form+' .effort-pills',form+' .quota-actions'],
      [form+' #cpNameInp',form+' #cpUrlInp',form+' #cpKeyInp']);
    const newName = '隔离渠道 '+index;
    await input(form+' #cpNameInp',newName);
    await input(form+' #cpUrlInp','https://new.example.test/v1');
    await input(form+' #cpKeyInp','fixture-'+index+'-synthetic');
    await click(form+' [type=submit]');
    // 保存并挂载成功后表单收起，状态改为底部 toast；列表卡片即时出现。
    await until(async () => (await textOf('#uxToast')).includes('渠道已保存并挂载到 Claude Code'),'保存后挂载成功');
    assert.equal(await count('#gatewaySavedCards .quota-card:has(.gw-binding button[data-engine="claude"])'),index+1);
    assert.ok(requests.find(request => request.path==='/api/gateways/bind-cli' &&
      JSON.parse(request.body).name===newName && JSON.parse(request.body).activate));

    // 表单保存后收起，重新点「新增 API 渠道」再选择官方预设。
    await click('#openNewChannelFormBtn');
    await until(() => visible(form), '官方表单展开');
    await click(form+' [data-provider-preset="openai_official"]');
    assert.equal(await evaluate(`${q(form+' input[name=bind_engine]:checked')}.value`),'codex');
    assert.equal(await count(form+' input[name=bind_engine][value=claude]'),0);
    assert.equal(await evaluate(`${q(form+' [name=bind_activate]')}.checked`),true);
    await layout('官方表单',[form,form+' .provider-mount-fields'],[form+' .effort-pills',form+' .quota-actions'],[form+' #cpKeyInp']);
    await click(form+' [type=submit]');
    await until(async () => (await textOf('#uxToast')).includes('渠道已保存并挂载到 Codex'),'官方保存后挂载成功');
    await click('#sheetCloseBtn');
    // 关闭设置时若仍有未保存守卫，先明确放弃，再关闭平板侧栏遮罩。
    if (await visible('#settingsGuardDiscardBtn')) await click('#settingsGuardDiscardBtn');
    if (await evaluate("document.querySelector('#sidebar').classList.contains('is-mobile-open')")) await click('#sidebarBackdrop',true);
    await click(modelEntry);
    await until(async () => await modelCount()===45,'官方挂载后立即激活');
    assert.match(await textOf('#modelChipLabel'),/OpenAI 官方 API/);
    await click(main+' [data-account-picker-toggle="model-account"]');
    await until(async () => await count(main+' '+npu) > 0,'恢复前展开主账号按钮排');
    await click(main+' '+npu);
    await until(async () => await modelCount()===26,'恢复 NPU365 活跃账号');
    assert.match(await textOf(main+' .cli-account-bar'),/已锁定 · NPU365 · Key/);
    if (width > 640 && !await evaluate("document.querySelector('#modelPopover')?.classList.contains('is-mobile-sheet')")) {
      await click(modelEntry);
    } else {
      await dev('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27,nativeVirtualKeyCode:27});
      await dev('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27,nativeVirtualKeyCode:27});
      await until(async () => !(await visible(main)), '关闭选模底部抽屉');
    }

    if (index===0) {
      stage = '@sub 和常驻任务';
      await input('#promptInput','@sub:');
      await until(() => count('#slashMenu [data-slash="@sub:codex"]'),'原生 @sub 补全');
      assert.equal(await count('#slashMenu [data-slash^="@sub:custom_"]'),0);
      await click('#topInboxBtn');
      await click('[data-inbox-tab="dots"]');
      await click('[data-dots-action="new"]');
      assert.ok(await visible('[data-dots-engine="codex"]'));
      assert.equal(await count('[data-dots-engine^="custom_"]'),0);
      await click('#sheetCloseBtn');

      stage = '未挂载旧会话';
      await evaluate(`location.hash='thread=${fixture.unbound}'; true`);
      await until(async () => (await textOf('#uxToast')).includes('旧渠道尚未挂载'),'旧渠道挂载引导');
      assert.match(await textOf('#modelChipLabel'),/Codex/);
    }
    assert.deepEqual(errors, [], '控制台和页面错误');
    console.log(`${heading} · 主账号 26/45 模型，子代理 26/45 模型，${checks} 处布局检查，${taps} 次实点，输入框最小字号 ${touch?minimumFont+'px':'桌面视口'}，溢出/重叠/遮挡/报错均为 0`);
  } catch (error) {
    const feedback = await evaluate(`[...document.querySelectorAll('[role=status]')].filter(el=>el.getClientRects().length && el.textContent.trim())
      .map(el=>el.textContent.trim())`).catch(()=>[]);
    throw new Error(`${heading} · ${stage} · ${error.message} · ${JSON.stringify({feedback, errors, posts:requests.map(row=>row.path)})}`, {cause:error});
  } finally {
    cdp.listeners.delete(sessionId);
    await cdp.call('Target.disposeBrowserContext', {browserContextId});
  }
}

async function main() {
  assert.ok(binary, '未找到 Chromium');
  assert.ok(fs.existsSync(python), '未找到项目 Python 虚拟环境');
  const temp = await files.mkdtemp(path.join(process.env.TAILAI_KEY_CLI_TMP || os.tmpdir(), 'tailai-plan-b-'));
  let backend, browser, cdp;
  try {
    const root = path.join(temp,'app'), home = path.join(root,'home'), profile = path.join(temp,'browser');
    await files.mkdir(home, {recursive:true});
    await files.symlink(path.join(project,'static'),path.join(root,'static'),'dir');
    const env = {...process.env, HOME:home, HUB_APP_ROOT:root, HUB_RUNTIME_DIR:path.join(root,'runtime'),
      HUB_RUNTIME_PROFILE:'local', HUB_SLOT:'wave2b-test', PYTHONDONTWRITEBYTECODE:'1'};
    delete env.TAILAI_ENGINE_ACCOUNTS;
    backend = startProcess(python, ['-c',isolate], {cwd:project,env});
    const {origin, fixture} = await until(() => {
      if (backend.exited || backend.error) throw new Error(backend.error?.message || backend.output);
      const address = backend.output.match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/);
      const data = backend.output.match(/FIXTURE (\{[^\n]+\})/);
      return address && data && {origin:address[1],fixture:JSON.parse(data[1])};
    }, '隔离 Uvicorn 启动', 20000);
    assert.ok(await files.stat(path.join(root,'data/hub.db')));
    browser = startProcess(binary, [
      '--headless','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking',
      '--no-first-run','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'
    ], {env:{...process.env,HOME:home}});
    const [port, endpoint] = await until(async () => {
      if (browser.exited || browser.error) throw new Error(browser.error?.message || browser.output);
      const value = await files.readFile(path.join(profile,'DevToolsActivePort'),'utf8').catch(()=>'');
      const lines = value.trim().split('\n');
      return lines.length===2 ? lines : null;
    }, 'Chromium 调试端口');
    cdp = await browserConnection(`ws://127.0.0.1:${port}${endpoint}`);
    const failures = [];
    for (const [index, viewport] of viewports.entries()) {
      try {
        await auditViewport(cdp,origin,fixture,viewport,index);
      } catch (error) {
        failures.push(error);
        console.error(error);
        break;
      }
    }
    assert.equal(failures.length,0,'Chromium 验收失败');
    console.log('隔离 SQLite / Uvicorn · Chromium 6/6 视口全部通过');
  } catch (error) {
    if (backend) {
      const serverErrors = backend.output.split('\n').filter(line => /ERROR:|Traceback|\s[45]\d\d\s/.test(line));
      if (serverErrors.length) console.error(serverErrors.join('\n'));
    }
    throw error;
  } finally {
    cdp?.socket.close();
    await Promise.all([stopProcess(browser),stopProcess(backend)]);
    await files.rm(temp,{recursive:true,force:true,maxRetries:3});
  }
}

main().catch(error => {console.error(error); process.exitCode=1;});
