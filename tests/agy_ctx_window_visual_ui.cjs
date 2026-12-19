'use strict';

// 本测试只读静态资源，在内存 HTTP 服务与无头 Chromium 中验证上下文浮层和设置页。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const APP = path.resolve(__dirname, '..');
const MODEL = 'gemini-4-neon-xhigh';
const WINDOW_SIZE = 1048576;

// 禁用应用自动初始化，只导出构造确定性非空会话所需的内部函数。
const source = fs.readFileSync(path.join(APP, 'static/app.js'), 'utf8');
const initCall = '\n  init();\n';
assert.equal(source.split(initCall).length, 2, 'app.js 初始化标记必须唯一');
const exported = source.replace(initCall,
  '\n  Object.assign(globalThis,{state,bindMeters,bindOverview,computeActiveContextStats,renderContextChip,refreshOpenContextMeter,applyAgyAutoCompactTokens,getAgyAutoCompactTokens,openSettingsSheet,applyTheme,closeMeter});\n');
const index = fs.readFileSync(path.join(APP, 'static/index.html'));
const css = fs.readFileSync(path.join(APP, 'static/app.css'));
const fontDir = path.join(APP, 'static/fonts');
const fonts = new Map();
if (fs.existsSync(fontDir)) {
  for (const name of fs.readdirSync(fontDir)) {
    const full = path.join(fontDir, name);
    if (fs.statSync(full).isFile()) fonts.set('/static/fonts/' + name, full);
  }
}

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
};

function createServer() {
  return http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/' || pathname === '/static/index.html') {
      res.setHeader('Content-Type', contentTypes['.html']);
      res.setHeader('Cache-Control', 'no-store');
      res.end(index);
      return;
    }
    if (pathname === '/static/app.js') {
      res.setHeader('Content-Type', contentTypes['.js']);
      res.setHeader('Cache-Control', 'no-store');
      res.end(exported);
      return;
    }
    if (pathname === '/static/app.css') {
      res.setHeader('Content-Type', contentTypes['.css']);
      res.setHeader('Cache-Control', 'no-store');
      res.end(css);
      return;
    }
    if (fonts.has(pathname)) {
      res.setHeader('Content-Type', contentTypes['.woff2']);
      res.setHeader('Cache-Control', 'no-store');
      res.end(fs.readFileSync(fonts.get(pathname)));
      return;
    }
    if (pathname === '/api/ui-prefs') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ui_prefs: {} }));
      return;
    }
    // 初始化已禁用，其余可选接口统一返回确定性的测试桩响应。
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ detail: 'visual ui fixture: endpoint not implemented' }));
  });
}

async function until(check, label, attempts = 200) {
  let last;
  for (let i = 0; i < attempts; i++) {
    last = await check();
    if (last) return last;
    await delay(40);
  }
  throw new Error('等待超时：' + label + (last === undefined ? '' : '（最后值=' + JSON.stringify(last) + '）'));
}

function assertNoOverlap(rects, label) {
  for (const rect of rects) {
    assert.ok(rect.width > 0 && rect.height > 0, label + '：存在空矩形 ' + JSON.stringify(rect));
  }
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i];
      const b = rects[j];
      const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      assert.ok(overlapX <= 0.01 || overlapY <= 0.01,
        label + '：矩形重叠 ' + JSON.stringify({ a, b, overlapX, overlapY }));
    }
  }
}

function assertInput(input, label) {
  assert.ok(input.fontSize >= 16, label + '：输入字号小于 16px ' + JSON.stringify(input));
  assert.equal(input.placeholderFontSize, '12.5px', label + '：占位符字号错误 ' + JSON.stringify(input));
  assert.ok(input.placeholderPx < input.clientWidth - 6,
    label + '：占位符被截断 ' + JSON.stringify(input));
}

function assertRequiredControls(data, label, withActions) {
  assert.deepEqual(data.required, {
    preset: true,
    customField: true,
    input: true,
    apply: true,
  }, label + '：缺少预设或自定义控件');
  if (withActions) {
    assert.deepEqual(data.actionCounts, { containers: 0, rows: 0 },
      label + '：底部操作区或操作行未移除');
    assert.ok(data.compactNote.length > 0, label + '：最近压缩说明为空');
  }
}

function assertNoHorizontalOverflow(metrics, label) {
  assert.ok(metrics.documentScrollWidth <= metrics.documentClientWidth,
    label + '：文档横向溢出 ' + JSON.stringify(metrics));
  assert.deepEqual(metrics.overflowContainers, [],
    label + '：可见容器横向溢出 ' + JSON.stringify(metrics.overflowContainers));
}

async function main() {
  const chromium = process.env.CHROMIUM_BIN || '/tmp/chromium';
  if (!fs.existsSync(chromium)) {
    console.log('跳过 Chromium｜启动器缺失：' + chromium);
    return;
  }

  const shotDir = process.env.SHOT_DIR ? path.resolve(APP, process.env.SHOT_DIR) : null;
  if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

  const server = createServer();
  let profile;
  let browser;
  let browserExited;
  let socket;
  let launchError;

  // 先启动本地服务，任何后续失败都会进入统一清理流程。
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = 'http://127.0.0.1:' + server.address().port;

  try {
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ctx-window-visual-'));
    browser = spawn(chromium, [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-proxy-server',
      '--disable-background-networking',
      '--no-first-run',
      '--force-device-scale-factor=1',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profile,
      'about:blank',
    ], { detached: true, stdio: 'ignore' });
    browser.on('error', error => { launchError = error; });
    browserExited = new Promise(resolve => {
      browser.once('exit', (code, signal) => resolve({ code, signal }));
    });

    const activePort = await until(() => {
      if (launchError) throw launchError;
      const file = path.join(profile, 'DevToolsActivePort');
      return fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n')[0];
    }, 'Chromium 调试端口');
    const tabs = await fetch('http://127.0.0.1:' + activePort + '/json/list', {
      signal: AbortSignal.timeout(5000),
    }).then(response => response.json());
    const tab = tabs.find(item => item.type === 'page');
    assert.ok(tab, '未找到 Chromium 页面目标');

    socket = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接 Chromium 调试套接字超时')), 5000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Chromium 调试套接字连接失败')); }, { once: true });
    });

    let serial = 0;
    const pending = new Map();
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      const callback = pending.get(message.id);
      if (!callback) return;
      pending.delete(message.id);
      callback(message);
    });
    socket.addEventListener('close', () => {
      for (const callback of pending.values()) {
        callback({ error: { message: 'Chromium 调试套接字已关闭' } });
      }
      pending.clear();
    });

    function send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++serial;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('CDP 调用超时：' + method));
        }, 15000);
        pending.set(id, message => {
          clearTimeout(timer);
          if (message.error) reject(new Error(method + '：' + message.error.message));
          else resolve(message.result);
        });
        socket.send(JSON.stringify({ id, method, params }));
      });
    }

    async function evaluate(expression) {
      const response = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (response.exceptionDetails) {
        throw new Error(response.exceptionDetails.exception?.description ||
          response.exceptionDetails.text || expression);
      }
      return response.result.value;
    }

    async function settle() {
      await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      await evaluate('document.fonts.ready.then(()=>true)');
    }

    async function captureScreenshot(fileName) {
      if (!shotDir) return;
      const screenshot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      const data = Buffer.from(screenshot.data, 'base64');
      assert.ok(data.length > 10000, '截图字节数不足 10000：' + fileName + '（' + data.length + 'B）');
      fs.writeFileSync(path.join(shotDir, fileName), data);
      console.log('实拍归档｜' + fileName + '｜' + data.length + 'B');
    }

    async function click(selector) {
      const point = await evaluate(`(()=>{
        const el=document.querySelector(${JSON.stringify(selector)});
        if(!el)throw new Error(${JSON.stringify('缺少元素 ' + selector)});
        el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
        const r=el.getBoundingClientRect();
        const x=r.left+r.width/2,y=r.top+r.height/2;
        if(x<0||y<0||x>innerWidth||y>innerHeight)throw new Error('点击点位于视口外: '+${JSON.stringify(selector)});
        return {x,y};
      })()`);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', ...point, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', ...point, clickCount: 1 });
    }

    async function requiredControls(scopeSelector) {
      return evaluate(`(()=>{
        const root=document.querySelector(${JSON.stringify(scopeSelector)});
        if(!root)throw new Error(${JSON.stringify('缺少控件容器 ' + scopeSelector)});
        const present=selector=>Boolean(root.querySelector(selector));
        return {
          required:{
            preset:present('.ctx-preset-seg'),
            customField:present('.ctx-custom-field'),
            input:present('.ctx-custom-input'),
            apply:present('.ctx-apply-btn')
          },
          actionCounts:{
            containers:root.querySelectorAll('.ctx-actions').length,
            rows:root.querySelectorAll('.ctx-action-row').length
          },
          compactNote:root.querySelector('.ctx-compact-note')?.innerText||''
        };
      })()`);
    }

    async function inputMetrics(selector) {
      return evaluate(`(()=>{
        const input=document.querySelector(${JSON.stringify(selector)});
        if(!input)throw new Error(${JSON.stringify('缺少输入框 ' + selector)});
        const style=getComputedStyle(input);
        const placeholderStyle=getComputedStyle(input,'::placeholder');
        const canvas=document.createElement('canvas');
        const context=canvas.getContext('2d');
        // 部分 Chromium 版本不返回 placeholder 的 font 简写，用计算属性还原 Canvas 字体。
        const font=placeholderStyle.font||[placeholderStyle.fontStyle,placeholderStyle.fontWeight,placeholderStyle.fontSize,placeholderStyle.fontFamily].join(' ');
        context.font=font;
        const placeholderPx=context.measureText(input.placeholder).width;
        return {
          clientWidth:input.clientWidth,
          placeholder:input.placeholder,
          placeholderPx,
          fontSize:parseFloat(style.fontSize),
          placeholderFontSize:placeholderStyle.fontSize,
          canvasFont:context.font
        };
      })()`);
    }

    async function popoverMetrics() {
      return evaluate(`(()=>{
        const pop=document.querySelector('#contextPopover');
        if(!pop||pop.hidden)throw new Error('上下文浮层未打开');
        const rectOf=el=>{const r=el.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};};
        const presets=Array.from(pop.querySelectorAll('.ctx-preset-btn[data-agy-compact-preset]'),el=>{
          const background=getComputedStyle(el).backgroundColor;
          const transparent=background==='transparent'||/^rgba\\([^)]*,\\s*0\\)$/.test(background)||/\\/\\s*0\\)$/.test(background);
          return {value:el.dataset.agyCompactPreset,selected:el.getAttribute('aria-pressed')==='true',marginTop:getComputedStyle(el).marginTop,background,transparent,rect:rectOf(el)};
        });
        const text=pop.innerText;
        return {
          scrollHeight:pop.scrollHeight,clientHeight:pop.clientHeight,
          scrollWidth:pop.scrollWidth,clientWidth:pop.clientWidth,
          rect:rectOf(pop),presets,text
        };
      })()`);
    }

    async function horizontalMetrics() {
      return evaluate(`(()=>{
        const root=document.documentElement;
        const overflowContainers=[];
        for(const selector of ['#contextPopover','#sheetPanel','#settingsPane','#sheetBody','.settings-layout','.settings-pane-body','.composer-bar','.composer-island']){
          const el=document.querySelector(selector);
          if(!el||el.hidden||getComputedStyle(el).display==='none')continue;
          if(el.scrollWidth>el.clientWidth)overflowContainers.push({selector,scrollWidth:el.scrollWidth,clientWidth:el.clientWidth});
        }
        return {innerWidth,documentScrollWidth:root.scrollWidth,documentClientWidth:root.clientWidth,overflowContainers};
      })()`);
    }

    const views = [
      { width: 1440, height: 900, theme: 'light', mobile: false, name: '桌面浅色' },
      { width: 1440, height: 900, theme: 'dark', mobile: false, name: '桌面深色' },
      { width: 1024, height: 768, theme: 'light', mobile: false, name: '平板横屏' },
      { width: 820, height: 1180, theme: 'light', mobile: false, name: '平板竖屏' },
      { width: 390, height: 844, theme: 'light', mobile: true, name: '手机窄屏' },
      { width: 320, height: 640, theme: 'light', mobile: true, name: '手机超窄屏' },
    ];

    await send('Page.enable');
    await send('Runtime.enable');

    for (let index = 0; index < views.length; index++) {
      const view = views[index];
      const label = view.name + ' ' + view.width + '×' + view.height;
      await send('Emulation.setDeviceMetricsOverride', {
        width: view.width,
        height: view.height,
        deviceScaleFactor: 1,
        mobile: view.mobile,
        screenWidth: view.width,
        screenHeight: view.height,
      });
      const query = '?view=' + index;
      await send('Page.navigate', { url: origin + '/' + query });
      await until(() => evaluate(
        'document.readyState==="complete"&&typeof state!=="undefined"&&typeof bindMeters==="function"&&location.search===' + JSON.stringify(query)
      ), label + ' 页面就绪');

      await evaluate(`(()=>{
        localStorage.removeItem('tailai_theme');
        applyTheme(${JSON.stringify(view.theme)});
        const at=1796805780;
        const usage={input_tokens:1829272,output_tokens:6428,cached_tokens:1761647,exact_usage:true,cache_reported:true};
        const message={role:'assistant',id:1357,engine:'agy',model:${JSON.stringify(MODEL)},status:'done',context_window:${WINDOW_SIZE},duration_ms:327254,
          ...usage,content:'AGY 上下文窗口视觉契约会话',stage_metrics:{...usage,agy_usage_scope:'prompt',agy_prompt_usage:[usage,usage],
          context_snapshot:{source:'agy_acp',used:81200,size:${WINDOW_SIZE},session_id:'native-a',model:${JSON.stringify(MODEL)},observed_at:at+2}}};
        Object.assign(state,{selectedEngine:'agy',selectedModel:${JSON.stringify(MODEL)},messages:[message],
          activeThreadId:'saved',activeThread:{id:'saved',running:false},
          slashCaps:{compact:true},compactingThreads:new Map(),
          contextWindows:{models:{agy:{[${JSON.stringify(MODEL)}]:{tokens:${WINDOW_SIZE},source:'reported'}}}},
          compactionStatus:{mode:'native',source:'native_transcript',compact_count:1,compacted_turns:2,pre_tokens:514300,post_tokens:5800,last_compacted_at:at,refreshed_after_compact:true}});
        document.querySelector('.main-stage')?.classList.remove('is-empty');
        bindOverview();
        bindMeters();
        applyAgyAutoCompactTokens(512000,{silent:true});
        const chip=document.getElementById('contextChipBtn');
        for(let el=chip;el;el=el.parentElement){el.hidden=false;if(getComputedStyle(el).display==='none')el.style.display='block';}
        renderContextChip(computeActiveContextStats());
      })()`);
      await settle();

      await click('#contextChipBtn');
      await until(() => evaluate('!document.querySelector("#contextPopover").hidden'), label + ' 浮层打开');
      await settle();

      const popoverControls = await requiredControls('#contextPopover');
      assertRequiredControls(popoverControls, label + ' 浮层', true);
      assert.doesNotMatch(popoverControls.compactNote, /缓存复用上下文|未上报缓存复用数据/);
      // ACP 快照即使带有整轮用量，也不能推断本步缓存样本，缓存区块必须整体隐藏。
      assert.equal(await evaluate('document.querySelector("#contextPopover").innerText.includes("缓存复用上下文")'), false);
      assert.equal(await evaluate('document.querySelector("#contextPopover").innerText.includes("未上报缓存复用数据")'), false);

      if (index === 0) await captureScreenshot('desktop-1440x900-no-cache-hidden.png');

      // 切换为原生末步快照并重绘，逐视口验证含缓存区块时的布局契约。
      await evaluate(`(()=>{
        const message=state.messages[0];
        message.stage_metrics.context_snapshot={source:'agy_native_step',used:81200,size:${WINDOW_SIZE},session_id:'native-a',
          model:${JSON.stringify(MODEL)},observed_at:1796805782,input_tokens:80000,output_tokens:1200,cached_tokens:72000,cache_reported:true};
        renderContextChip(computeActiveContextStats());
        refreshOpenContextMeter();
      })()`);
      await settle();
      const popover = await popoverMetrics();
      assert.equal(popover.presets.length, 5, label + '：预设按钮不是 5 个');
      assertNoOverlap(popover.presets.map(item => item.rect), label + ' 预设按钮');
      for (const preset of popover.presets) {
        assert.equal(preset.marginTop, '0px', label + '：预设按钮上边距非 0 ' + JSON.stringify(preset));
      }
      const selected = popover.presets.filter(item => item.selected);
      assert.equal(selected.length, 1, label + '：选中预设数量不是 1');
      assert.equal(selected[0].value, '512000', label + '：选中预设值错误');
      assert.equal(selected[0].transparent, false, label + '：选中预设背景透明 ' + JSON.stringify(selected[0]));
      assert.match(popover.text, /缓存复用上下文 vs 本步新增输入/);
      assert.match(popover.text, /缓存复用上下文/);
      assert.match(popover.text, /本步新增输入/);
      const popoverInput = await inputMetrics('#contextPopover .ctx-custom-input');
      assertInput(popoverInput, label + ' 浮层输入框');
      assertNoHorizontalOverflow(await horizontalMetrics(), label + ' 浮层');
      assert.ok(popover.scrollWidth <= popover.clientWidth, label + '：浮层横向溢出');
      if (view.width === 1440 && view.height === 900) {
        assert.ok(popover.scrollHeight <= popover.clientHeight + 2,
          label + '：非空会话底栏布局下浮层未一屏展开 ' + JSON.stringify({
            scrollHeight: popover.scrollHeight,
            clientHeight: popover.clientHeight,
          }));
      }

      await captureScreenshot(`view-${index}-${view.width}x${view.height}-${view.theme}.png`);

      await evaluate('closeMeter()');
      await until(() => evaluate('document.querySelector("#contextPopover").hidden'), label + ' 浮层关闭');
      await evaluate("openSettingsSheet('general')");
      await until(() => evaluate(
        '!document.querySelector("#sheetOverlay").hidden&&document.querySelector("#settingsPane")?.dataset.tab==="general"&&Boolean(document.querySelector(".setting-choice.is-agy-window"))'
      ), label + ' 设置页打开');
      await evaluate(`(()=>{const fold=document.getElementById('advancedContextFold');if(fold&&!fold.open){const summary=fold.querySelector(':scope > summary');if(summary)summary.click();}return !fold||fold.open;})()`);
      await until(() => evaluate('document.getElementById("advancedContextFold")?.open === true'), label + ' 高级上下文折叠展开');
      await evaluate("document.querySelector('.setting-choice.is-agy-window').scrollIntoView({block:'center',inline:'nearest',behavior:'instant'})");
      await settle();

      const settingsControls = await requiredControls('.setting-choice.is-agy-window');
      assertRequiredControls(settingsControls, label + ' 设置页', false);
      const settingsInput = await inputMetrics('#settingsPane .ctx-custom-input');
      assertInput(settingsInput, label + ' 设置页输入框');
      const settingsMetrics = await evaluate(`(()=>{
        const panel=document.querySelector('#sheetPanel');
        const pane=document.querySelector('#settingsPane');
        const choice=document.querySelector('.setting-choice.is-agy-window');
        const presets=Array.from(choice.querySelectorAll('.ctx-preset-btn[data-agy-setting-preset]'),el=>{
          const r=el.getBoundingClientRect();
          return {value:el.dataset.agySettingPreset,selected:el.getAttribute('aria-pressed')==='true',left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};
        });
        return {panel:{scrollWidth:panel.scrollWidth,clientWidth:panel.clientWidth},pane:{scrollWidth:pane.scrollWidth,clientWidth:pane.clientWidth},presets};
      })()`);
      assert.equal(settingsMetrics.presets.length, 5, label + '：设置页预设按钮不是 5 个');
      assertNoOverlap(settingsMetrics.presets, label + ' 设置页预设按钮');
      assert.equal(settingsMetrics.presets.filter(item => item.selected).length, 1, label + '：设置页选中预设数量不是 1');
      assert.ok(settingsMetrics.panel.scrollWidth <= settingsMetrics.panel.clientWidth, label + '：设置面板横向溢出');
      assert.ok(settingsMetrics.pane.scrollWidth <= settingsMetrics.pane.clientWidth, label + '：设置页横向溢出');
      assertNoHorizontalOverflow(await horizontalMetrics(), label + ' 设置页');

      console.log('通过｜' + label +
        '｜预设 5 个零重叠｜操作区 0 个｜缓存区块按快照切换' +
        '｜浮层占位符 ' + popoverInput.placeholderPx.toFixed(2) + '/' + (popoverInput.clientWidth - 6) + 'px' +
        '｜设置占位符 ' + settingsInput.placeholderPx.toFixed(2) + '/' + (settingsInput.clientWidth - 6) + 'px' +
        '｜字号 ' + popoverInput.fontSize + 'px / ' + popoverInput.placeholderFontSize +
        '｜横向溢出 0px' +
        (view.width === 1440 ? '｜浮层高度 ' + popover.scrollHeight + '/' + popover.clientHeight + 'px' : ''));
    }
    console.log('全部通过｜六视口上下文浮层与设置页视觉几何契约成立' + (shotDir ? '｜7 张实拍图已归档' : '｜未设置 SHOT_DIR，不写截图'));
  } finally {
    // 先请求浏览器退出，再按独立进程组兜底终止，确保不残留 Chromium 子进程。
    if (socket && socket.readyState === WebSocket.OPEN) {
      try { socket.close(1000, 'test complete'); } catch {}
    }
    if (browser?.pid) {
      try { process.kill(-browser.pid, 'SIGTERM'); } catch {}
      await Promise.race([browserExited, delay(1500)]);
      try { process.kill(-browser.pid, 'SIGKILL'); } catch {}
      await Promise.race([browserExited, delay(1500)]);
    }
    await new Promise(resolve => server.close(resolve));
    if (profile) {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      console.log('清理完成｜Chromium 已关闭，临时 profile 已删除');
    }
  }
}

main().catch(error => {
  console.error('失败｜' + (error.stack || error.message));
  process.exitCode = 1;
});
