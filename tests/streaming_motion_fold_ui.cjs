'use strict';
// 流式柔焦、Markdown 跨帧闭合与思考平滑收起的真实 Chromium 专项验收。
// 使用本地静态页加载生产源码与样式，不访问或重启后端服务。
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {once} = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: pause} = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const staticDir = path.join(root, 'static');
const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
const shotDir = process.env.SHOT_DIR ? path.resolve(process.env.SHOT_DIR) : '';
const modules = ['00_state_markdown', '10_shell_threads', '20_messages_modes', '21_thinking_view', '40_settings_history', '50_live_sessions', '88_motion_craft'];
const runtime = "(() => {\n'use strict';\n" + modules.map(name =>
  fs.readFileSync(path.join(staticDir, 'src', name + '.js'), 'utf8')).join('') + `
window.__streamTest = {state, cards, updateCard, morph, streamParts, toggleTraceItemDom, markStreamingMotion,
  getThinkingDisplayMode, streamCardMeta, extractInlineThink, splitStreamWave, effectiveStreamBody, connectThreadWs};
})();`;
const types = {'.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png'};
const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/static/app.css"></head><body class="app">
<main id="mainStage"><div id="chatScroll"><div id="chatStream"></div></div><textarea id="promptInput"></textarea></main>
<script src="/static/vendor/markdown-it.min.js"></script><script src="/static/vendor/purify.min.js"></script>
<script src="/runtime.js"></script><script>
(() => {
  const t = window.__streamTest;
  t.state.activeThreadId = 77; t.state.activePcSessionId = null;
  t.state.uiPrefs.thinking_display = 'auto'; t.state.uiPrefs.auto_translate_thinking = false;
  t.state.exits = [];
  window.apiFetch = async () => ({ok: true}); window.showToast = () => {};
  // 与生产委托同一路径：真实鼠标/触摸点击后调用生产原地折叠函数。
  document.addEventListener('click', event => {
    const summary = event.target.closest?.('details.trace-item > summary');
    if (!summary) return;
    const det = summary.parentElement, key = det.dataset.traceKey;
    if (!key) return;
    event.preventDefault();
    const opening = !det.open;
    t.state.traceOpenOverrides.set(key, opening);
    const index = Number(det.closest('[data-msg-idx]').dataset.msgIdx);
    if (!t.toggleTraceItemDom(det, t.state.messages[index], index, key, opening)) {
      t.cards.get(t.state.messages[index].id).sig = null; t.updateCard(t.state.messages[index], index);
    }
  });
  let current;
  // 先用达到 480 字阈值的正文完成晋升，后续短增量继续渲染在正文槽，专注验证流式柔焦与 Markdown。
  const seed = '预热正文'.repeat(120);
  const reset = (withSteps = false) => {
    document.getElementById('chatStream').replaceChildren();
    t.cards.clear(); t.state.messages = []; t.state.traceOpenOverrides.clear();
    current = {id: 1, role: 'assistant', engine: 'codex', model: 'test', status: 'streaming',
      content: seed, thinking: '检查流式正文与折叠状态。', tool_events: withSteps ? [{id: 'plan', title: 'update_steps',
        status: 'done', detail: JSON.stringify({steps: [{title: '检查输入', status: 'in_progress'}]})}] : []};
    t.state.messages.push(current); t.updateCard(current, 0); return current;
  };
  const update = patch => { Object.assign(current, patch); t.updateCard(current, 0); };
  window.__run = {
    reset, update,
    content(value) { update({content: value}); },
    steps(done = false) {
      current.tool_events[0].detail = JSON.stringify({steps: [{title: '检查输入', status: done ? 'done' : 'in_progress'},
        {title: '验证输出', status: done ? 'done' : 'pending'}]}); t.updateCard(current, 0);
    },
    finish() { update({status: 'done'}); },
    prose() { return document.querySelector('[data-prose-idx]'); },
    think() { return document.querySelector('details.codex-worklog'); },
  };
  window.__run.reset(false);
})();
</script></body></html>`;

function fixtureServer() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/favicon.ico') return res.writeHead(204).end();
    if (pathname === '/' || pathname === '/runtime.js') {
      return res.writeHead(200, {'Content-Type': types[pathname === '/' ? '.html' : '.js'], 'Cache-Control': 'no-store'})
        .end(pathname === '/' ? page : runtime);
    }
    const file = path.resolve(staticDir, pathname.replace(/^\/static\//, ''));
    if (!file.startsWith(staticDir + path.sep)) return res.writeHead(404).end();
    try {
      return res.writeHead(200, {'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store'})
        .end(fs.readFileSync(file));
    } catch { res.writeHead(404).end(); }
  });
  return {server, close() { server.close(); server.closeAllConnections(); }};
}

function connect(browser, onEvent) {
  let sequence = 0, partial = '';
  const pending = new Map();
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const frames = (partial + chunk).split('\0'); partial = frames.pop();
    for (const text of frames) {
      const message = JSON.parse(text); onEvent?.(message, message.sessionId);
      pending.get(message.id)?.(message);
    }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(new Error('调试超时：' + method)); }, 10000);
    pending.set(id, message => { clearTimeout(timer); pending.delete(id);
      message.error ? reject(new Error(method + ': ' + message.error.message)) : resolve(message.result); });
    browser.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0');
  });
}
async function until(probe, label, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await probe(); if (value) return value; await pause(40); }
  throw new Error('等待超时：' + label);
}

async function main() {
  for (const name of ['index.html', 'app.js', 'app.css']) assert.ok(fs.existsSync(path.join(staticDir, name)), '缺少构建产物 ' + name);
  assert.ok(fs.existsSync(chromium), 'Chromium 不存在：' + chromium);
  const css = fs.readFileSync(path.join(staticDir, 'app.css'), 'utf8');
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'CSS 花括号不配对');
  // 标准声明当前保持两处，不计既有兼容前缀 -webkit-backdrop-filter。
  const backdrop = text => text.match(/(?<!-)backdrop-filter\s*:/g) || [];
  assert.equal(backdrop(css).length, 2, 'backdrop-filter 声明数须严格保持 2 处');
  assert.match(css, /span\.mc-tok\s*\{[^}]*animation:\s*mcTokIn 300ms[^}]*--mc-tok-d[^}]*both/, '柔焦须为 300ms 弹簧曲线并支持错峰延迟');
  assert.match(css, /@keyframes mcTokIn\s*\{\s*from\s*\{[^}]*blur\(3px\)/, '柔焦入场须从 3px 模糊收敛');
  assert.match(css, /details:is\(\.trace-item, \.steps-card\) > \.mc-fold-open/, '展开动画必须限定显式类名');
  assert.doesNotMatch(css, /\.codex-worklog\.is-folding\s*>\s*\.worklog-panel/, '整轮结束一次性收起，不得保留 is-folding 高度过渡规则');
  const fixture = fixtureServer();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-motion-fold-'));
  let browser;
  try {
    fixture.server.listen(0, '127.0.0.1'); await once(fixture.server, 'listening');
    const origin = 'http://127.0.0.1:' + fixture.server.address().port;
    browser = spawn(chromium, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
      '--remote-debugging-pipe', '--user-data-dir=' + profile, 'about:blank'], {stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe']});
    await once(browser, 'spawn');
    let handler = () => {};
    const call = connect(browser, (message, sessionId) => handler(message, sessionId));
    const viewports = [
      {w: 1440, h: 900, touch: false}, {w: 1024, h: 768, touch: true},
      {w: 768, h: 1024, touch: true}, {w: 390, h: 844, touch: true},
    ];
    for (const vp of viewports) for (const theme of ['light', 'dark']) {
      const {browserContextId} = await call('Target.createBrowserContext');
      const {targetId} = await call('Target.createTarget', {url: 'about:blank', browserContextId});
      const {sessionId} = await call('Target.attachToTarget', {targetId, flatten: true});
      const dev = (method, params = {}) => call(method, params, sessionId);
      const errors = [];
      handler = (message, sid) => {
        if (sid && sid !== sessionId) return;
        if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
        if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') errors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
      };
      const evaluate = async expression => {
        const {result, exceptionDetails} = await dev('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
        return result.value;
      };
      const audit = async label => {
        const data = await evaluate(`(() => {
          const bad = [...document.querySelectorAll('.turn-assistant,.md-prose,.codex-worklog,.worklog-panel,.codex-steps-worklog,.worklog-plan-list')]
            .filter(el => el.getClientRects().length && el.scrollWidth - el.clientWidth > 1)
            .map(el => el.className + ':' + (el.scrollWidth - el.clientWidth));
          return {overflow: document.documentElement.scrollWidth - innerWidth, bad,
            prompt: parseFloat(getComputedStyle(document.getElementById('promptInput')).fontSize)};
        })()`);
        assert.ok(data.overflow <= 1, `${vp.w} ${theme} ${label} 整页横向溢出 ${data.overflow}`);
        assert.deepEqual(data.bad, [], `${vp.w} ${theme} ${label} 卡片横向溢出`);
        assert.ok(data.prompt >= 16, '输入框不得触发 iOS 缩放');
        assert.deepEqual(errors, [], `${vp.w} ${theme} ${label} 控制台/页面错误`);
      };
      try {
        await dev('Page.enable'); await dev('Runtime.enable'); await dev('Network.enable');
        await dev('Network.setBypassServiceWorker', {bypass: true});
        await dev('Emulation.setDeviceMetricsOverride', {width: vp.w, height: vp.h, deviceScaleFactor: vp.touch ? 2 : 1, mobile: vp.touch});
        await dev('Emulation.setTouchEmulationEnabled', {enabled: vp.touch, maxTouchPoints: vp.touch ? 5 : 1});
        await dev('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: theme}, {name: 'prefers-reduced-motion', value: 'no-preference'}]});
        await dev('Page.navigate', {url: origin + '/'});
        await until(() => evaluate('document.readyState === "complete" && !!window.__run && !!document.querySelector("[data-prose-idx]")'), '专项页面就绪');
        // 核心交互封装为可复用函数，四个视口与两种主题均完整执行，而非只做基线审计。
        const runCoreInteractions = async () => {
          const result = await evaluate(`(async () => {
            const pause = ms => new Promise(r => setTimeout(r, ms));
            __run.reset(false);
            const frames = ['中', '中文', '中文English', '中文English流式', '中文English流式同段', '中文English流式同段追加', '中文English流式同段追加柔焦'];
            let maxTokens = 0, inline = true, stableText = true;
            for (const text of frames) {
              __run.content(text); await pause(8);
              const spans = [...__run.prose().querySelectorAll('span.mc-tok')];
              maxTokens = Math.max(maxTokens, spans.length);
              inline &&= spans.every(s => getComputedStyle(s).display === 'inline');
              stableText &&= __run.prose().textContent.trimEnd() === text;
            }
            const proseRoot = __run.prose(), oldParagraph = proseRoot.firstElementChild;
            const firstText = frames.at(-1);
            __run.content(firstText + '\\n\\n第二段正文'); await pause(35);
            const paragraph = __run.prose().querySelectorAll('p')[1];
            const streamIn = paragraph?.classList.contains('mc-stream-in') || false;
            // 晋升稳定段必须复用旧段落、清除柔焦片，正文容器与尾部节点都不能错位。
            const promoted = {
              sameRoot: __run.prose() === proseRoot,
              sameStable: proseRoot.firstElementChild === oldParagraph,
              stableTokens: oldParagraph.querySelectorAll('span.mc-tok').length,
              childCount: proseRoot.children.length,
              stableNodes: __streamTest.cards.get(1).stableNodes,
            };
            __run.content(firstText + '\\n\\n第二段正文继续'); await pause(8);
            const tailControlled = __run.prose().querySelectorAll('p')[1] === paragraph &&
              paragraph.querySelectorAll('span.mc-tok').length > 0 && paragraph.querySelectorAll('span.mc-tok').length <= 8 &&
              oldParagraph.querySelectorAll('span.mc-tok').length === 0 && proseRoot.children.length === 2;
            __run.content(firstText + '\\n\\n第二段正文继续\\n\\n第三段正文'); await pause(8);
            const secondPromoted = {
              sameRoot: __run.prose() === proseRoot,
              sameSecond: proseRoot.querySelectorAll('p')[1] === paragraph,
              stableTokens: [...proseRoot.querySelectorAll('p')].slice(0, 2).reduce((sum, item) => sum + item.querySelectorAll('span.mc-tok').length, 0),
              childCount: proseRoot.children.length,
              stableNodes: __streamTest.cards.get(1).stableNodes,
            };
            __run.reset(true);
            const withSteps = __streamTest.cards.get(1);
            // plan 轮次沿用原规则：思考收起、独立步骤块展开；同时不得出现内滚视窗或展开按钮。
            const thinkClosed = !__run.think().open, stepsOpen = document.querySelector('.codex-steps-worklog').open;
            const noLegacyViewport = !withSteps.node.querySelector('.is-live-viewport, [data-expand-live-think], .worklog-expand-btn');
            const fastMeta = withSteps.fastMeta, planSig = withSteps.planSig;
            const stepsNode = document.querySelector('.codex-steps-worklog');
            const bodyBefore = withSteps.node.querySelector('[data-prose-idx]');
            __run.steps(false); await pause(10);
            const stepUpdated = __streamTest.cards.get(1);
            const sameSteps = document.querySelector('.codex-steps-worklog') === stepsNode;
            const sameBody = stepUpdated.node.querySelector('[data-prose-idx]') === bodyBefore;
            const fastSame = stepUpdated.fastMeta === fastMeta, planChanged = stepUpdated.planSig !== planSig;
            __run.steps(true); await pause(10);
            const check = document.querySelector('.codex-steps-worklog li.plan-done b')?.classList.contains('mc-step-check') || false;
            // 默认展开步骤，先真实点击验证可收起，再点一次验证可重新展开，最后展开思考。
            return {maxTokens, inline, stableText, streamIn, promoted, tailControlled, secondPromoted,
              thinkClosed, stepsOpen, noLegacyViewport, sameSteps, sameBody, fastSame, planChanged, check};
          })()`);
          assert.ok(result.maxTokens <= 8, '柔焦并发超限：' + result.maxTokens);
          assert.ok(result.maxTokens > 0 && result.inline && result.stableText, '柔焦片须存在、inline 且文本连续：'+JSON.stringify({maxTokens:result.maxTokens,inline:result.inline,stableText:result.stableText}));
          assert.ok(result.streamIn, '新段未触发 mc-stream-in');
          assert.deepEqual(result.promoted, {sameRoot:true,sameStable:true,stableTokens:0,childCount:2,stableNodes:2}, '首个晋升稳定段未正确回收旧柔焦片或正文节点');
          assert.ok(result.tailControlled, '动画尾段节点错位、陈旧或柔焦并发超限');
          assert.deepEqual(result.secondPromoted, {sameRoot:true,sameSecond:true,stableTokens:0,childCount:3,stableNodes:4}, '连续晋升稳定段未正确回收旧节点或累计陈旧尾节点');
          assert.ok(result.thinkClosed && result.stepsOpen && result.noLegacyViewport, 'plan 轮次保持原规则（思考收起、步骤展开）且无内滚视窗/展开按钮');
          assert.ok(result.sameSteps && result.sameBody && result.fastSame && result.planChanged, '步骤推进必须走 fast 槽且不重建正文');
          assert.ok(result.check, '完成步骤未触发 mc-step-check');
          const guard = await evaluate(`(async () => {
            const t = window.__streamTest, host = document.createElement('div'); document.body.append(host);
            const parse = html => { const tpl=document.createElement('template'); tpl.innerHTML=html; return tpl.content.firstChild; };
            const target=parse('<p></p>'); host.append(target); let value='';
            for (let i=0;i<9;i++) { value += '片'+i; t.morph(target, parse('<p>'+value+'</p>'), {streamToken:true}); }
            const active=[...target.querySelectorAll('span.mc-tok')];
            const eightOnly = active.length === 8;
            // 超八片只解包最早一片，其余正在播放的节点保持连接。
            const survivors = active.slice(1).every(s=>s.isConnected);
            t.morph(target, parse('<p>'+value+'尾</p>'), {streamToken:true});
            const capAfter = target.querySelectorAll('span.mc-tok').length === 8 && active.slice(1).every(s=>s.isConnected);
            target.remove();
            const progressHost=parse('<div><progress value="1" max="3"></progress></div>'); host.append(progressHost);
            t.markStreamingMotion(progressHost); await new Promise(r=>setTimeout(r,650));
            const persistent=progressHost.querySelector('progress').classList.contains('mc-progress-smooth');
            host.remove(); return {eightOnly,survivors,capAfter,persistent};
          })()`);
          assert.deepEqual(guard, {eightOnly:true,survivors:true,capAfter:true,persistent:true}, '柔焦八片上限、仅解包最早片或进度持久过渡类异常');
          await evaluate(`__run.reset(true); __run.content('中文');`);
          const click = async selector => {
            const point = await until(() => evaluate(`(() => { const el=document.querySelector(${JSON.stringify(selector)}); if(!el)return null;
              el.scrollIntoView({block:'center',behavior:'instant'}); const r=el.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;
              const hit=document.elementFromPoint(x,y); return {x,y,hit:hit?.outerHTML?.slice(0,180),ok:!!(hit && el.contains(hit)),rect:{x:r.x,y:r.y,w:r.width,h:r.height}}; })()`), '点击无遮挡 ' + selector);
            assert.ok(point.ok, '点击被遮挡：' + JSON.stringify(point));
            if (vp.touch) { await dev('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[point]}); await dev('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]}); }
            else { await dev('Input.dispatchMouseEvent', {type:'mousePressed', ...point, button:'left', clickCount:1}); await dev('Input.dispatchMouseEvent', {type:'mouseReleased', ...point, button:'left', clickCount:1}); }
          };
          await click('.codex-steps-worklog > summary'); await pause(40);
          assert.equal(await evaluate(`document.querySelector('.codex-steps-worklog').open`), false, '真实点击未能收起默认展开的步骤');
          await click('.codex-steps-worklog > summary'); await pause(40);
          assert.equal(await evaluate(`document.querySelector('.codex-steps-worklog').open`), true, '真实点击未能重新展开步骤');
          await click('.codex-worklog > summary'); await pause(35);
          assert.equal(await evaluate(`__run.think().open && !!__run.think().querySelector('.worklog-panel')`), true, '真实点击未能展开思考');
          assert.equal(await evaluate(`__run.think().querySelector('.worklog-panel').classList.contains('mc-fold-open')`), true, '思考展开未触发显式动画类');
          await audit('步骤与思考点击');

          const waves = await evaluate(`(() => {
            const t=window.__streamTest,host=document.createElement('p');document.body.append(host);
            const text='这是一段超过二十个字的真实流式增量用于验证波浪切分';
            t.morph(host,(()=>{const p=document.createElement('p');p.textContent=text;return p;})(),{streamToken:true});
            const spans=[...host.querySelectorAll('span.mc-tok')];
            const delays=spans.map(s=>parseFloat(s.style.getPropertyValue('--mc-tok-d'))||0);
            const result={count:spans.length,delays,text:host.textContent,exact:spans.map(s=>s.textContent).join('')===text,
              capped:spans.length<=8,increasing:delays.every((d,i)=>i===0?d===0:d===delays[i-1]+28)};
            host.remove();return result;
          })()`);
          assert.ok(waves.count>1&&waves.count<=4&&waves.capped&&waves.exact&&waves.increasing,'长增量错峰波浪切分异常：'+JSON.stringify(waves));

          const inlineCode = await evaluate(`(async () => {
            const pause=ms=>new Promise(r=>setTimeout(r,ms));
            __run.reset(false);__run.content('检查 \`nftables\`');await pause(15);
            __run.content('检查 \`nftables\` 表，确认公网端口');await pause(8);
            const code=__run.prose().querySelector('code');
            const after=code?.nextSibling?.nodeType===3?code.nextSibling.nextSibling:code?.nextSibling;
            return {code:code?.textContent,tokens:[after,...(after?.querySelectorAll?.('span.mc-tok')||[])].filter(n=>n?.matches?.('span.mc-tok')).length,
              text:__run.prose().textContent,after:after?.outerHTML};
          })()`);
          assert.equal(inlineCode.code,'nftables','行内代码渲染异常');
          assert.ok(inlineCode.tokens>0,'行内代码后的新文本首片未补齐柔焦：'+JSON.stringify(inlineCode));
          assert.match(inlineCode.text,/确认公网端口/,'行内代码后的新文本缺字');

          const thinkingWave = await evaluate(`(async () => {
            const pause=ms=>new Promise(r=>setTimeout(r,ms));
            __run.reset(false);
            __run.update({content:'',stage_metrics:{trace_stream:[{kind:'thinking',text:'正在核对输入'}]}});await pause(20);
            const det=__run.think();
            const opened=det.open&&!!det.querySelector('.worklog-panel');
            __run.update({stage_metrics:{trace_stream:[{kind:'thinking',text:'正在核对输入并继续推进思考'}]}});await pause(8);
            const tokens=det.querySelectorAll('span.mc-tok').length;
            tCollapse: {
              window.__streamTest.toggleTraceItemDom(det,window.__streamTest.state.messages[0],0,det.dataset.traceKey,false);
            }
            const collapsed=det.querySelectorAll('span.mc-tok').length;
            __run.finish();await pause(20);
            return {opened,tokens,collapsed,done:det.querySelectorAll('span.mc-tok').length};
          })()`);
          assert.ok(thinkingWave.opened&&thinkingWave.tokens>0&&thinkingWave.collapsed===0&&thinkingWave.done===0,'展开思考区活跃段柔焦或收起/done 归零异常：'+JSON.stringify(thinkingWave));

          const commentaryDedupe = await evaluate(`(() => {
            __run.reset(false);
            const half='已完成网络命名空间检查';
            __run.update({content:half,stage_metrics:{trace_stream:[{kind:'commentary',text:half+'，防火墙规则一致。'},
              {kind:'tool',tool_id:'check-net'}]},tool_events:[{id:'check-net',title:'检查网络',status:'running'}]});
            const deduped=__run.prose().textContent.trim();
            __run.content('新的正文已经开始');
            const resumed=__run.prose().textContent.trim();
            __run.update({status:'done',content:half});
            const terminal=__run.prose().textContent.trim();
            return {deduped,resumed,terminal};
          })()`);
          assert.equal(commentaryDedupe.deduped,'','已归档 commentary 同前缀半句在正文槽重复显示');
          assert.equal(commentaryDedupe.resumed,'新的正文已经开始','去重后新正文未恢复渲染');
          assert.equal(commentaryDedupe.terminal,'已完成网络命名空间检查','终态原始正文被误屏蔽');

          const wsFast = await evaluate(`(async () => {
            const t=window.__streamTest,pause=ms=>new Promise(r=>setTimeout(r,ms));
            class MockWebSocket{constructor(){this.readyState=1;window.__mockWs=this;}close(){this.readyState=3;}}
            window.WebSocket=MockWebSocket;__run.reset(false);
            const msg=t.state.messages[0];msg._promptDispatched=false;msg.content='正文起点';
            msg.stage_metrics={lock_queue:{waiting:true,holders:'写任务A',overlaps:'src/app.js'}};
            msg.subagent_runs=[{id:'run-a',status:'running',duration_ms:1000,tool_count:1,child_count:0,round_index:1}];
            t.updateCard(msg,0);const card=t.cards.get(msg.id),node=card.node;let baseFast=card.fastMeta;
            t.connectThreadWs(77);const ws=window.__mockWs;
            const frame={type:'turn_update',thread_id:77,message_id:1,telemetry:{prompt_dispatched:true,
              lock_queue:{waiting:true,holders:'写任务A',overlaps:'src/app.js'}},
              subagent_runs:[{id:'run-a',status:'running',duration_ms:1000,tool_count:1,child_count:0,round_index:1}]};
            await ws.onmessage({data:JSON.stringify(frame)});
            const first=msg._promptDispatched===true&&card.sig===null;
            t.updateCard(msg,0);baseFast=t.cards.get(1).fastMeta;
            const preserved=[];
            for(let i=0;i<8;i++){
              msg.content='正文持续增长'+i;msg.subagent_runs[0].duration_ms+=1000;
              frame.subagent_runs[0].duration_ms=msg.subagent_runs[0].duration_ms;
              frame.telemetry.lock_queue.waited_ms=i;
              await ws.onmessage({data:JSON.stringify(frame)});await pause(2);t.updateCard(msg,0);
              preserved.push({sameNode:t.cards.get(1).node===node,sameFast:t.cards.get(1).fastMeta===baseFast,sameSig:t.cards.get(1).sig===msg});
            }
            ws.onclose=null;ws.close();return {first,preserved};
          })()`);
          assert.ok(wsFast.first,'首次 prompt_dispatched 未触发状态更新');
          assert.ok(wsFast.preserved.every(item=>item.sameNode&&item.sameFast&&item.sameSig),'重复分发标记/纯计时子代理/lock_queue 心跳击穿正文 fast 通道：'+JSON.stringify(wsFast));

          const markdown = await evaluate(`(async () => {
            const pause = ms => new Promise(r => setTimeout(r, ms));
            __run.reset(false);
            __run.content('中文English'); await pause(15);
            __run.content('中文English\\n\\n**加粗'); await pause(15);
            __run.content('中文English\\n\\n**加粗**'); await pause(15);
            const strong = !!__run.prose().querySelector('strong');
            __run.content('中文English\\n\\n**加粗**\\n\\n[链接'); await pause(15);
            __run.content('中文English\\n\\n**加粗**\\n\\n[链接](https://example.com)'); await pause(15);
            const link = __run.prose().querySelector('a')?.getAttribute('href');
            const residual = __run.prose().querySelectorAll('span.mc-tok').length;
            // 选区跨过流式节点，下一帧必须保留原 Range。
            __run.content('中文English\\n\\n**加粗**\\n\\n[链接](https://example.com)\\n\\n选中这段正文'); await pause(15);
            const ps = __run.prose().querySelectorAll('p'), p = ps[ps.length - 1], text = p.firstChild;
            const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, Math.min(4, text.length));
            const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
            const before = selection.toString();
            __run.content('中文English\\n\\n**加粗**\\n\\n[链接](https://example.com)\\n\\n选中这段正文继续'); await pause(15);
            const kept = selection.toString() === before && range.startContainer.isConnected;
            selection.removeAllRanges(); await pause(400);
            const released = __run.prose().querySelectorAll('span.mc-tok').length;
            __run.finish(); await pause(30);
            return {strong, link, residual, kept, released, doneTokens: __run.prose().querySelectorAll('span.mc-tok').length,
              doneText: __run.prose().textContent};
          })()`);
          assert.ok(markdown.strong && markdown.link === 'https://example.com', 'Markdown 跨帧闭合渲染失败');
          assert.equal(markdown.residual, 0, 'Markdown 闭合后残留柔焦片');
          assert.ok(markdown.kept, '流式划词破坏选区');
          assert.equal(markdown.released, 0, '选区释放后柔焦片未正常收口');
          assert.equal(markdown.doneTokens, 0, '完成后正文仍有柔焦片');
          assert.match(markdown.doneText, /选中这段正文继续/, '完成后正文缺字');
          await audit('Markdown 与选区');

          const fold = await evaluate(`(async () => {
            const pause = ms => new Promise(r => setTimeout(r, ms));
            __run.reset(false);
            const det = __run.think(), panel = det.querySelector('.worklog-panel');
            const card = document.querySelector('article.turn-assistant');
            const opened = det.open && !!panel && panel.scrollHeight > 0;
            const startHeight = panel.getBoundingClientRect().height;
            const startCardHeight = card.getBoundingClientRect().height;
            __run.content('正式回复内容'.repeat(100));
            const heights = [], cardHeights = [];
            for (let i = 0; i < 6; i++) {
              await pause(12);
              heights.push(panel.getBoundingClientRect().height);
              cardHeights.push(card.getBoundingClientRect().height);
            }
            const live = {
              stillOpen: det.open,
              folding: det.classList.contains('is-folding'),
              liveViewport: det.classList.contains('is-live-viewport'),
              expandBtn: !!det.querySelector('[data-expand-live-think], .worklog-expand-btn'),
              natural: panel.style.height === '' && heights.every(height => height >= startHeight - 4),
              grew: Math.max(...cardHeights) > startCardHeight,
            };
            const closes = [];
            const observer = new MutationObserver(() => closes.push(!det.open));
            observer.observe(det, {attributes: true, attributeFilter: ['open']});
            __run.finish();
            await pause(60);
            observer.disconnect();
            const done = {
              closed: !det.open && !det.hasAttribute('open'),
              noFolding: !det.classList.contains('is-folding'),
              summary: det.querySelector(':scope > summary')?.textContent || '',
              closeCount: closes.filter(Boolean).length,
            };
            det.querySelector(':scope > summary')?.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}));
            await pause(30);
            done.reopened = det.open && !!det.querySelector('.worklog-body');
            return {opened, live, done};
          })()`);
          assert.equal(fold.opened, true, '无步骤流式初始思考未展开');
          assert.equal(fold.live.stillOpen, true, '运行中正文增长时思考区被自动折叠：' + JSON.stringify(fold));
          assert.equal(fold.live.folding, false, '运行中不得出现折叠过渡：' + JSON.stringify(fold));
          assert.equal(fold.live.liveViewport, false, '运行中不得出现内滚视窗类：' + JSON.stringify(fold));
          assert.equal(fold.live.expandBtn, false, '运行中不得出现展开按钮：' + JSON.stringify(fold));
          assert.ok(fold.live.natural && fold.live.grew, '运行中思考区应保持自然高度并随内容增长：' + JSON.stringify(fold));
          assert.equal(fold.done.closed, true, 'done 后思考区未收起：' + JSON.stringify(fold));
          assert.equal(fold.done.noFolding, true, 'done 后不得出现折叠过渡类');
          assert.equal(fold.done.closeCount, 1, 'done 后思考区应收起且只收起一次：' + JSON.stringify(fold));
          assert.ok(fold.done.summary.trim().length > 0, 'done 后缺少单行摘要');
          assert.equal(fold.done.reopened, true, 'done 后点击摘要无法重新查看完整过程');
          await audit('运行中展开与 done 收起');
          console.log(`专项行为通过 ${vp.w}x${vp.h} ${theme}：柔焦<=8 / 错峰波浪 / 行内代码首片 / 思考区柔焦归零 / commentary 去重 / WS 持续命中 fast / 稳定段晋升回收 / Markdown / 选区 / done 归零 / fast 步骤槽 / 点击展开 / 运行中自然展开与 done 单次收起`);
        };
        await runCoreInteractions();
        if (vp.w === 390 && theme === 'dark') {
          // 先清理上一组状态，再在同一短间隔内同时捕获柔焦片与新段入场节点。
          const names = await evaluate(`(async () => { const pause=ms=>new Promise(r=>setTimeout(r,ms)); __run.reset(false);
            __run.content('手机'); await pause(8); __run.content('手机端流式动画');
            const span=__run.prose().querySelector('span.mc-tok');
            if(!span) return {tok:'缺失',stream:'缺失',filter:'缺失',streamFilter:'缺失',html:__run.prose().innerHTML,hidden:document.hidden,paused:document.documentElement.classList.contains('mc-paused')};
            const tokStyle=getComputedStyle(span);
            // getComputedStyle 返回实时对象，须在晋升稳定段回收 span 前先读出字符串值。
            const tok=tokStyle.animationName, filter=tokStyle.filter;
            __run.content('手机端流式动画\\n\\n新段');
            const paragraph=__run.prose().querySelectorAll('p')[1];
            if(!paragraph) return {tok,filter,stream:'缺失',streamFilter:'缺失'};
            const streamStyle=getComputedStyle(paragraph);
            return {tok,filter,stream:streamStyle.animationName,streamFilter:streamStyle.filter,
              streamIn:paragraph.classList.contains('mc-stream-in')}; })()`);
          assert.equal(names.tok, 'mcTokInLite', '手机柔焦须切 Lite 动画：' + JSON.stringify(names));
          assert.equal(names.filter, 'none', '手机柔焦不得使用 blur');
          assert.ok(names.streamIn, '手机新段须带 mc-stream-in 入场类');
          assert.deepEqual({name:names.stream,filter:names.streamFilter}, {name:'mcStreamInLite',filter:'none'}, '手机新段须切无 blur 的 Lite 动画');
          await dev('Emulation.setEmulatedMedia', {features: [{name:'prefers-color-scheme',value:theme},{name:'prefers-reduced-motion',value:'reduce'}]});
          const reduced = await evaluate(`(async () => { const pause=ms=>new Promise(r=>setTimeout(r,ms)); __run.reset(false);
            __run.content('减弱动画'); await pause(60); return {tokens:__run.prose().querySelectorAll('span.mc-tok').length,
              disabled:matchMedia('(prefers-reduced-motion: reduce)').matches}; })()`);
          assert.deepEqual(reduced, {tokens:0, disabled:true}, '减弱动画模式不得生成柔焦片');
          await audit('Lite 与 reduced-motion');
        } else await audit('四视口核心交互');
        if (shotDir) {
          fs.mkdirSync(shotDir, {recursive:true});
          const {data} = await dev('Page.captureScreenshot', {format:'png', fromSurface:true, captureBeyondViewport:false});
          fs.writeFileSync(path.join(shotDir, `stream-fold-${vp.w}x${vp.h}-${theme}.png`), Buffer.from(data, 'base64'));
        }
        console.log(`视口通过 ${vp.w}x${vp.h} ${theme}：0 控制台错误 / 0 pageerror / 0 横向溢出 / 点击无遮挡`);
      } finally { await call('Target.disposeBrowserContext', {browserContextId}); }
    }
  } finally {
    fixture.close();
    if (browser?.pid && browser.exitCode === null && !browser.signalCode) { const stopped = once(browser, 'close'); browser.kill('SIGKILL'); await stopped; }
    fs.rmSync(profile, {recursive:true, force:true, maxRetries:3});
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
