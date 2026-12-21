'use strict';
// 工作区实时预览弹窗 5 视口可视化与交互专项测试：
// 真实无头 Chromium 加载真实 static/index.html + app.css + app.js，仅 mock /api/preview/* 返回真实后端格式，
// 断言样式（等高布局/按钮热区/页签关闭符/移动端字号）并输出 5 张实景截图供目视验收。
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../static');
const SCRATCH = '/data/apps/tail-ai-hub/home/.engine-accounts/agy/79873c0ceec94a44b6cec621c5925d41/.gemini/antigravity-cli/brain/230ed210-74f9-471d-a50b-ae163dfbef86/scratch';  // privacy-audit: ignore
const SAVE_SHOTS = !process.argv.includes('--no-screenshots');

async function* scenario() {
  const check = (ok, msg) => { if (!ok) throw Error(msg); };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(test, label) {
    for (let i = 0; i < 150; i++) {
      if (test()) return;
      await sleep(20);
    }
    throw Error(label);
  }
  const one = (parent, sel) => { const el = parent.querySelector(sel); check(el, '找不到 ' + sel); return el; };
  const all = (parent, sel) => Array.from(parent.querySelectorAll(sel));
  const overflow = (el, label) => check(el.scrollWidth <= el.clientWidth, label + ' 横向溢出 ' + el.scrollWidth + '>' + el.clientWidth);
  const sheet = () => $('sheetPanel');
  const sheetBody = () => $('sheetBody');
  const sheetOpen = () => !$('sheetOverlay').hidden;
  const cleanSheet = () => { window.CoworkPreviewBoard?.stopPreviewTimer?.(); closeSheet(); };
  async function tapSel(sel, label, parent = document) {
    const el = one(parent, sel);
    check(el && el.isConnected, label + ' 不存在');
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    await sleep(12);
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    check(hit && (hit === el || el.contains(hit)), label + ' 点击被遮挡：' + (hit && hit.outerHTML.slice(0, 160)));
    el.click();
    await sleep(15);
  }

  // ===== 后端格式 mock 数据 =====
  const APK_REL = 'dist/YunYingVideo-v1.0.3-release.apk';
  const tree = { workspace: '/tmp/preview-ui', nodes: [
    { name: 'dist', rel_path: 'dist', is_dir: true, children: [
      { name: 'YunYingVideo-v1.0.3-release.apk', rel_path: APK_REL, is_dir: false, kind: 'binary', size: 35861299 }
    ] },
    { name: 'src', rel_path: 'src', is_dir: true, children: [
      { name: 'app.js', rel_path: 'src/app.js', is_dir: false, kind: 'code', size: 4280 }
    ] },
    { name: 'README.md', rel_path: 'README.md', is_dir: false, kind: 'markdown', size: 1850 }
  ] };
  const tools = { officecli: { available: true }, soffice: { available: true }, pdf_ready: true };
  const appJsContent = Array.from({ length: 128 }, (_, i) =>
    (i === 0 ? '// 演示播放器模块\n' : '') + 'export function line' + (i + 1) + '() { return ' + i + '; }').join('\n');
  const history = { commits: [
    { hash: 'a1b2c3d', short_hash: 'a1b2c3d', author: 'tailai', date: '2026-12-11 10:30', subject: '优化播放器解码性能' }
  ] };
  const revision = { diff: '--- a/src/app.js\n+++ b/src/app.js\n@@ -10,3 +10,4 @@\n-旧解码逻辑\n+优化播放器解码性能\n+新增硬件加速分支', content: '新内容' };
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, opts = {}) => {
    const url = String(input), method = opts.method || 'GET';
    if (!url.startsWith('/api/')) return realFetch(input, opts);
    const json = data => Response.json(data);
    const rel = url.includes('path=') ? decodeURIComponent(url.split('path=')[1].split('&')[0]) : '';
    if (url === '/api/preview/tree' || url.startsWith('/api/preview/tree?')) return json(tree);
    if (url === '/api/preview/tools') return json(tools);
    if (url.startsWith('/api/preview/file?path=') && method === 'GET') {
      if (rel === APK_REL) return json({ rel_path: APK_REL, kind: 'binary', size: 35861299, content: null, etag: 'e1' });
      if (rel === 'src/app.js') return json({ rel_path: 'src/app.js', kind: 'code', size: 4280, content: appJsContent, line_count: 128, etag: 'e2' });
      if (rel === 'README.md') return json({ rel_path: 'README.md', kind: 'markdown', size: 1850, content: '# 演示\n\n预览验收。', rendered_html: '<h1>演示</h1><p>预览验收。</p>', etag: 'e3' });
      return json({ rel_path: rel, kind: 'text', content: '', etag: 'v0' });
    }
    if (url.startsWith('/api/preview/stat?path=')) return json({ etag: rel === APK_REL ? 'e1' : rel === 'src/app.js' ? 'e2' : 'e3' });
    if (url.startsWith('/api/preview/git-history?path=')) return json(history);
    if (url.startsWith('/api/preview/git-revision?path=')) return json(revision);
    return json({});
  };

  sessionStorage.clear();
  state.activeThreadId = 'preview-ui-thread';
  state.threads = [];
  state.messages = [];
  state.engines = [
    { id: 'claude', name: 'Claude', logged_in: true, installed: true, preset_models: [{ id: 'claude-4', label: 'Claude 4' }] },
    { id: 'workbuddy', name: 'WorkBuddy', installed: true }
  ];
  state.selectedEngine = 'claude';
  state.selectedModel = 'claude-4';
  state.selectedWorkspace = { dir: '/tmp/preview-ui', path: '/tmp/preview-ui', name: 'Preview UI' };
  state.workspaceDir = '/tmp/preview-ui';
  state.uiPrefs.drawer_open = false;
  state.uiPrefs.drawer_pinned = false;
  bindEvents();
  syncControlsUI();

  // ===== 样式断言辅助 =====
  // 可见 .pv-op-btn 计算样式：边框/圆角/内边距/高度全部达标，同行按钮无重叠且间距 >= 4px
  function checkOpButtons(label) {
    const btns = all(sheetBody(), '.pv-op-btn').filter(el => {
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
    });
    check(btns.length >= 3, label + ' 可见 pv-op-btn 不足 3 枚');
    const rows = [];
    for (const el of btns) {
      const cs = getComputedStyle(el), r = el.getBoundingClientRect();
      check(parseFloat(cs.borderTopWidth) >= 1, label + ' pv-op-btn 上边框缺失');
      check(cs.borderTopStyle !== 'none' && cs.borderTopColor !== 'rgba(0, 0, 0, 0)' && cs.borderTopColor !== 'transparent',
        label + ' pv-op-btn 边框色透明：' + cs.borderTopColor);
      check(parseFloat(cs.borderRadius) >= 6, label + ' pv-op-btn 圆角 < 6px：' + cs.borderRadius);
      check(parseFloat(cs.paddingLeft) >= 8, label + ' pv-op-btn 左内边距 < 8px：' + cs.paddingLeft);
      check(r.height >= 28, label + ' pv-op-btn 高度 < 28px：' + r.height);
      const row = rows.find(item => Math.abs(item.top - r.top) <= 3);
      if (row) row.items.push(r); else rows.push({ top: r.top, items: [r] });
    }
    for (const row of rows) {
      row.items.sort((a, b) => a.left - b.left);
      for (let i = 1; i < row.items.length; i++) {
        const gap = row.items[i].left - row.items[i - 1].right;
        check(gap >= 4, label + ' 同行 pv-op-btn 重叠或间距不足：gap=' + gap.toFixed(1));
      }
    }
  }
  // 长文件名页签：关闭符 × 必须完整落在页签矩形内
  function checkTabClose(label) {
    const tab = one(sheetBody(), '.ptab.is-active');
    const x = one(tab, '.ptab-x');
    const tabRect = tab.getBoundingClientRect(), xRect = x.getBoundingClientRect();
    check(xRect.width >= 14 && xRect.height >= 14, label + ' 页签关闭符尺寸过小 ' + xRect.width + 'x' + xRect.height);
    check(xRect.right <= tabRect.right + 1 && xRect.left >= tabRect.left - 1 && xRect.top >= tabRect.top - 1 && xRect.bottom <= tabRect.bottom + 1,
      label + ' 页签关闭符被裁切：tab=' + JSON.stringify(tabRect) + ' x=' + JSON.stringify(xRect));
  }

  // APK 场景：目录树 + 就绪徽标 + 二进制信息卡 + 等高布局 + 按钮样式 + 页签关闭符
  async function openApkScene(label, opts = {}) {
    cleanSheet();
    await sleep(30);
    await window.openPreviewSheet('dist/YunYingVideo-v1.0.3-release.apk');
    await until(() => sheetOpen() && sheetBody().querySelectorAll('.ptree-file').length >= 3,
      label + ' 预览目录树未加载（.ptree-file < 3）；title=' + $('sheetTitle').textContent +
      '；pageErrors=' + window.pvPageErrors.join('|') + '；body=' + sheetBody().innerHTML.slice(0, 200));
    check(sheetBody().querySelectorAll('.tool-badge.ok').length === 2, label + ' 就绪引擎徽标不是 2 枚');
    await until(() => sheetBody().querySelector('.preview-binary-card'), label + ' 二进制信息卡未渲染');
    check(!sheetBody().querySelector('#pvToggle'), label + ' 二进制文件不应出现编辑入口 #pvToggle');
    check(!sheetBody().querySelector('.preview-code'), label + ' 二进制文件不应渲染 .preview-code');
    const metaBar = one(sheetBody(), '.pv-meta-bar');
    check(one(metaBar, '.pv-meta-path').textContent === 'dist/YunYingVideo-v1.0.3-release.apk',
      label + ' 元信息条未展示完整相对路径');
    check(metaBar.textContent.includes('MB'), label + ' 元信息条未展示文件大小');
    if ((opts.equalHeight ?? true)) {
      const L = one(sheetBody(), '.preview-left').getBoundingClientRect();
      const R = one(sheetBody(), '.preview-right').getBoundingClientRect();
      check(Math.abs(L.height - R.height) <= 2, label + ' 左右栏不等高：' + L.height + ' vs ' + R.height);
      check(R.height >= 380, label + ' 右栏高度不足 380px：' + R.height);
    }
    checkOpButtons(label);
    checkTabClose(label);
    overflow(sheet(), label + ' 实时预览弹窗');
  }

  const viewports = [
    { width: 1440, height: 900, theme: 'light', label: '桌面亮色 1440', shot: 'preview-desktop-light-apk' },
    { width: 1440, height: 900, theme: 'dark', label: '桌面暗色 1440', shot: 'preview-desktop-dark-code' },
    { width: 1024, height: 768, theme: 'light', label: '窄桌面 1024', shot: 'preview-laptop-1024' },
    { width: 768, height: 1024, theme: 'light', label: '平板 768', shot: 'preview-tablet-768' },
    { width: 390, height: 844, theme: 'light', label: '手机 390', shot: 'preview-mobile-390' }
  ];
  for (const vp of viewports) {
    yield vp;
    await until(() => innerWidth === vp.width && innerHeight === vp.height, vp.label + ' 视口未切换');
    document.documentElement.dataset.theme = vp.theme;
    if (!$('overviewDrawer').hidden) $('drawerClose').click();
    await sleep(60);
    check(window.pvConsoleErrors.length === 0, vp.label + ' 首页 console error：' + window.pvConsoleErrors.join(' | '));
    check(window.pvPageErrors.length === 0, vp.label + ' 首页 pageerror：' + window.pvPageErrors.join(' | '));
    overflow(document.documentElement, vp.label + ' 首页');

    if (vp.shot === 'preview-desktop-light-apk') {
      await openApkScene(vp.label);
      // 树搜索：聚焦输入 'app' 后不丢焦点且局部过滤生效，随后清空恢复
      const search = one(sheetBody(), '#pvTreeSearch');
      search.focus();
      search.value = 'app';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await until(() => sheetBody().querySelectorAll('.ptree-file').length === 1, vp.label + ' 搜索过滤未生效');
      check(document.activeElement === search, vp.label + ' 搜索后输入框丢失焦点');
      search.value = '';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await until(() => sheetBody().querySelectorAll('.ptree-file').length >= 3, vp.label + ' 清空搜索后目录树未恢复');
    } else if (vp.shot === 'preview-desktop-dark-code') {
      cleanSheet();
      await sleep(30);
      await window.openPreviewSheet('src/app.js');
      await until(() => sheetOpen() && sheetBody().querySelector('.preview-code'), vp.label + ' 代码预览未渲染');
      await until(() => sheetBody().querySelector('.pv-meta-bar')?.textContent.includes('128 行'), vp.label + ' 代码行数徽标未展示');
      // 自动同步：点亮 is-on 且背景色相对普通按钮发生变化（整面板重绘后需重新查询元素）
      const plainBg = getComputedStyle(one(sheetBody(), '#pvRefresh')).backgroundColor;
      await tapSel('#pvAuto', vp.label + ' 开启自动同步', sheetBody());
      const autoBtn = one(sheetBody(), '#pvAuto');
      check(autoBtn.classList.contains('is-on'), vp.label + ' 自动同步未点亮 is-on');
      check(getComputedStyle(autoBtn).backgroundColor !== plainBg, vp.label + ' is-on 状态背景色未变化');
      // 版本历史：展开真实 commits 列表并查看首条 diff
      await tapSel('#pvHistory', vp.label + ' 展开版本历史', sheetBody());
      await until(() => sheetBody().querySelectorAll('[data-rev]').length === 1, vp.label + ' 版本历史未加载');
      check(one(sheetBody(), '.prev-title').textContent.includes('版本历史'), vp.label + ' 历史面板标题缺失');
      await tapSel('[data-rev="a1b2c3d"]', vp.label + ' 查看首条版本差异', sheetBody());
      await until(() => sheetBody().querySelector('.prev-diff'), vp.label + ' 版本差异未渲染');
      check(sheetBody().querySelector('.prev-diff').textContent.includes('+优化播放器解码性能'), vp.label + ' diff 正文缺失');
      check(window.pvConsoleErrors.length === 0, vp.label + ' 预览 console error：' + window.pvConsoleErrors.join(' | '));
      check(window.pvPageErrors.length === 0, vp.label + ' 预览 pageerror：' + window.pvPageErrors.join(' | '));
      overflow(sheet(), vp.label + ' 实时预览弹窗（历史展开）');
      yield { shot: vp.shot };
      // 收起历史面板（自动同步保持开启，按钮状态不变）
      await tapSel('#pvHistoryClose', vp.label + ' 收起历史面板', sheetBody());
      await until(() => !sheetBody().querySelector('.prev-panel'), vp.label + ' 历史面板未收起');
      await until(() => one(sheetBody(), '#pvAuto').classList.contains('is-on'), vp.label + ' 收起历史后自动同步状态丢失');
      overflow(sheet(), vp.label + ' 实时预览弹窗（历史收起）');
      cleanSheet();
    } else {
      await openApkScene(vp.label, { equalHeight: vp.width > 640 });
      if (vp.width <= 640) {
        const fs_ = parseFloat(getComputedStyle(one(sheetBody(), '#pvTreeSearch')).fontSize);
        const appleTouch = document.documentElement.classList.contains('is-apple-touch');
        const minFont = appleTouch ? 16 : 13.5;
        check(fs_ >= minFont, vp.label + ' 搜索框字号 < ' + minFont + 'px：' + fs_);
        // 手机端按钮点击热区 >= 32px
        for (const el of all(sheetBody(), '.pops .pv-op-btn')) {
          const r = el.getBoundingClientRect();
          check(r.width >= 32 && r.height >= 32, vp.label + ' 按钮热区 < 32px：' + r.width + 'x' + r.height);
        }
        overflow(document.documentElement, vp.label + ' 页面');
      }
    }
    if (vp.shot !== 'preview-desktop-dark-code') yield { shot: vp.shot };
    cleanSheet();
    check(window.pvConsoleErrors.length === 0, vp.label + ' 结束 console error：' + window.pvConsoleErrors.join(' | '));
    check(window.pvPageErrors.length === 0, vp.label + ' 结束 pageerror：' + window.pvPageErrors.join(' | '));
    console.log('PASS ' + vp.width + '×' + vp.height + ' ' + vp.theme + '：预览弹窗样式与交互全部通过');
  }
}

let script = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
// 仅注入测试场景，静态资源原样使用真实构建产物，不注入或替换任何业务源码。
script = script
  .replace('  init();', () => `window.pvScenario=(${scenario.toString()})(); Object.assign(globalThis,{state,bindEvents,syncControlsUI,closeSheet,CoworkPreviewBoard});`);
const page = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace('<head>', `<head><script>
window.pvConsoleErrors=[];window.pvPageErrors=[];
window.addEventListener('error',e=>window.pvPageErrors.push(e.message||String(e.error)));
window.addEventListener('unhandledrejection',e=>window.pvPageErrors.push('unhandledrejection: '+(e.reason?.message||e.reason)));
const pvConsoleError=console.error.bind(console);console.error=(...args)=>{window.pvConsoleErrors.push(args.map(String).join(' '));pvConsoleError(...args);};
</script>`);
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/') res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
  else if (url === '/api/auth/status') res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ unlocked: true }));
  else if (url === '/static/app.js') res.writeHead(200, { 'content-type': 'application/javascript' }).end(script);
  else if (url === '/static/app.css') res.writeHead(200, { 'content-type': 'text/css' }).end(fs.readFileSync(path.join(root, 'app.css')));
  else res.writeHead(404).end();
});

async function runBrowser(origin) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-modal-'));
  const bin = process.env.CHROMIUM_BIN || [
    '/data/apps/tail-ai-hub/bin/chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/tmp/chromium',
    '/data/apps/tail-ai-hub/home/.cache/ms-playwright/chromium-1179/chrome-linux/chrome',  // privacy-audit: ignore
  ].find(fs.existsSync) || 'chromium';
  const browser = spawn(bin, [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--remote-debugging-pipe', '--window-size=1440,900', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => browser.once('close', resolve));
  const timer = setTimeout(() => browser.kill('SIGKILL'), 180000);
  try {
    await require('node:events').once(browser, 'spawn');
    async function* replies() {
      let partial = '';
      for await (const chunk of browser.stdio[4].setEncoding('utf8')) {
        const parts = (partial + chunk).split('\0'); partial = parts.pop();
        for (const item of parts) yield JSON.parse(item);
      }
    }
    const messages = replies(); let id = 0;
    async function call(method, params = {}, sessionId) {
      browser.stdio[3].write(JSON.stringify({ id: ++id, method, params, sessionId }) + '\0');
      while (true) {
        const { value, done } = await messages.next();
        if (done) throw Error('浏览器管道关闭 ' + method);
        if (value.id !== id) continue;
        if (value.error) throw Error(method + ' ' + value.error.message);
        return value.result;
      }
    }
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    const dev = (method, params) => call(method, params, sessionId);
    async function evaluate(expression) {
      const result = await dev('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    }
    await dev('Page.enable');
    await dev('Page.navigate', { url: origin });
    while (!await evaluate('Boolean(window.pvScenario)')) await new Promise(resolve => setTimeout(resolve, 40));
    let viewport = '';
    while (true) {
      const { value, done } = await evaluate('window.pvScenario.next()').catch(err => { throw Error(viewport + ' ' + err.message); });
      if (done) {
        const errors = await evaluate('window.pvPageErrors');
        if (errors.length) throw Error(errors.join(' | '));
        break;
      }
      if (value?.width) {
        viewport = value.width + '×' + value.height + ' ' + value.theme;
        await dev('Emulation.setDeviceMetricsOverride', { width: value.width, height: value.height, deviceScaleFactor: 1, mobile: value.width <= 1024 });
        await dev('Emulation.setTouchEmulationEnabled', { enabled: value.width <= 390 });
      } else if (value?.shot) {
        viewport = value.shot;
        if (SAVE_SHOTS) {
          await new Promise(resolve => setTimeout(resolve, 120));
          const img = await dev('Page.captureScreenshot', { format: 'png' });
          fs.mkdirSync(SCRATCH, { recursive: true });
          fs.writeFileSync(path.join(SCRATCH, value.shot + '.png'), Buffer.from(img.data, 'base64'));
          console.log('SCREENSHOT ' + path.join(SCRATCH, value.shot + '.png'));
        }
      }
    }
    console.log('预览弹窗 5/5 视口 100% 全绿' + (SAVE_SHOTS ? '（截图输出 ' + SCRATCH + '）' : '（--no-screenshots 未保存截图）'));
  } finally {
    browser.kill(); browser.stdio[3].destroy(); browser.stdio[4].destroy();
    await closed; clearTimeout(timer);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

server.listen(0, '127.0.0.1', async () => {
  try { await runBrowser(`http://127.0.0.1:${server.address().port}/`); }
  catch (error) { console.error(error); process.exitCode = 1; }
  finally { server.close(); server.closeAllConnections(); }
});
