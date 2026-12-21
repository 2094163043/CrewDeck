'use strict';

/**
 * 本地图片链路端到端 UI 验收脚本（零依赖 CDP 实现）
 *
 * 设计要点：
 * 1. 不依赖 puppeteer / playwright，直接通过 --remote-debugging-pipe 驱动 Chromium。
 * 2. 会话切换全部走真实用户点击（侧栏 .thread-row），不依赖页面内部私有函数。
 * 3. 覆盖桌面浅色 / 桌面深色 / iPad 横竖屏 / 手机 390 五组视口。
 * 4. 全程中文注释，结束后输出 JSON 摘要，并清理临时 profile 与关闭 Chromium。
 *
 * 仅用于本地联调验收，不修改任何业务数据。
 */

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: pause } = require('node:timers/promises');

// ===== 可配置常量（均支持环境变量覆盖） =====
const CHROMIUM_BIN = process.env.CHROMIUM_BIN || '/tmp/chromium';
const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1:18880';
const SHOT_DIR = process.env.SHOT_DIR || '/data/apps/tail-ai-hub/home/.gemini/antigravity-cli/brain/5a614881-1684-4046-9440-fa0fa5480066/scratch/e2e-shots';  // privacy-audit: ignore

// 验收涉及的四个历史会话
const THREAD_IMAGE_CARDS = 'f6ee6b3ac1d4'; // 背面空空的（普通图片卡片 + 内联链接卡片）
const THREAD_INLINE_LINKS = '39353e012640'; // 流量图表与用户日志合并及网站流量统计
const THREAD_BROKEN_IMAGE = 'c516c12aca4c'; // 这个前端太难看了（失效 /tmp 历史图）
const THREAD_BACKUPS_SHOTS = "00f1b4f42279"; // 思考是改了（APP_ROOT/backups 缩略图回归）
const THREAD_OWN_ROW = "b9c9eedbac45"; // 这个图片不存在的问题一直存在着（多图混排独立成行实拍）
const THREAD_TRANSPARENT_SVG = '4d093da2cb44'; // TailAI Hub 开源边界与隐私脱敏排查

const CDP_TIMEOUT = 15000; // 单条 CDP 指令超时
const WAIT_TIMEOUT = 30000; // 页面条件等待超时
const IMAGE_TIMEOUT = 30000; // 图片加载等待超时

const checks = []; // 验收项结果
const shots = []; // 已保存的截图文件名

function pass(name) {
  checks.push({ name, status: 'pass' });
}

function skip(name) {
  checks.push({ name, status: 'skip' });
}

// ===== 极简 CDP 客户端：pipe 分帧 + Promise 超时 =====
function createCdp(proc) {
  const pending = new Map();
  let nextId = 1;
  let buffer = '';

  proc.stdio[4].setEncoding('utf8');
  proc.stdio[4].on('data', (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf('\0');
    while (index !== -1) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\0');
      if (!frame.trim()) continue;
      let message;
      try {
        message = JSON.parse(frame);
      } catch (err) {
        // 忽略无法解析的帧，避免单帧异常中断整个会话
        continue;
      }
      if (!message || typeof message.id !== 'number') continue;
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      if (message.error) {
        waiter.reject(new Error(message.error.message || 'CDP 调用失败: ' + JSON.stringify(message.error)));
      } else {
        waiter.resolve(message.result || {});
      }
    }
  });

  // 发送一条 CDP 指令，sessionId 用于页面级会话
  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('CDP 超时(' + CDP_TIMEOUT + 'ms): ' + method));
      }, CDP_TIMEOUT);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      try {
        proc.stdio[3].write(JSON.stringify(payload) + '\0');
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  return { send };
}

// ===== 页面 API 封装：求值 / 条件等待 / 截图 =====
function createPageApi(cdp, sessionId) {
  async function evaluate(expression) {
    const result = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    }, sessionId);
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      const description = details.exception && details.exception.description
        ? details.exception.description
        : (details.text || '未知异常');
      throw new Error('页面执行异常: ' + description);
    }
    return result.result ? result.result.value : undefined;
  }

  async function waitFor(expression, label, timeout = WAIT_TIMEOUT) {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      last = await evaluate(expression);
      if (last) return last;
      await pause(150);
    }
    throw new Error('等待超时: ' + label + '（最后返回值: ' + JSON.stringify(last) + '）');
  }

  async function screenshot(name) {
    const result = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    if (!result || !result.data) throw new Error('截图失败: ' + name);
    fs.writeFileSync(path.join(SHOT_DIR, name), Buffer.from(result.data, 'base64'));
    shots.push(name);
  }

  return { evaluate, waitFor, screenshot };
}

// ===== 灯箱顶栏按钮几何检查（返回可断言的统计信息） =====
const LIGHTBOX_TOPBAR_METRICS = `(() => {
  const overlay = document.querySelector('#imageOverlay');
  if (!overlay) return { error: 'no-overlay' };
  const buttons = [...overlay.querySelectorAll('.img-lb-btn')].filter((btn) => {
    const rect = btn.getBoundingClientRect();
    const style = getComputedStyle(btn);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && rect.top < 150;
  });
  const innerWidth = window.innerWidth;
  const overflow = [];
  const overlaps = [];
  buttons.forEach((btn) => {
    const rect = btn.getBoundingClientRect();
    if (rect.left < -0.5 || rect.right > innerWidth + 0.5) {
      overflow.push(btn.id || (btn.textContent || '').trim().slice(0, 12) || btn.className);
    }
  });
  for (let i = 0; i < buttons.length; i += 1) {
    for (let j = i + 1; j < buttons.length; j += 1) {
      const a = buttons[i].getBoundingClientRect();
      const b = buttons[j].getBoundingClientRect();
      const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (overlapX > 1 && overlapY > 1) {
        overlaps.push([buttons[i].id || 'btn' + i, buttons[j].id || 'btn' + j]);
      }
    }
  }
  return { count: buttons.length, overflow, overlaps, innerWidth };
})()`;

// ===== 浏览器与页面生命周期 =====
async function launchBrowser() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-ai-e2e-'));
  const proc = spawn(CHROMIUM_BIN, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--no-first-run',
    '--remote-debugging-pipe',
    '--user-data-dir=' + profile,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  // 防止 spawn 失败时抛出未捕获的 error 事件
  proc.on('error', () => {});
  return { proc, profile };
}

async function createPage(cdp, width, height) {
  const context = await cdp.send('Target.createBrowserContext');
  const browserContextId = context.browserContextId;
  const target = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const attached = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const sessionId = attached.sessionId;

  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: width <= 430 ? 2 : 1,
    mobile: width <= 860,
  }, sessionId);

  const page = createPageApi(cdp, sessionId);
  await cdp.send('Page.navigate', { url: BASE_URL + '/' }, sessionId);
  await page.waitFor('document.readyState === "complete" && !!document.body', '页面加载完成');
  await pause(300); // 给前端初始化脚本一点启动时间

  return { page, sessionId, targetId: target.targetId, browserContextId };
}

async function disposePage(cdp, browserContextId) {
  try {
    await cdp.send('Target.disposeBrowserContext', { browserContextId });
  } catch (err) {
    // 清理阶段忽略异常，避免掩盖真实失败
  }
}

// ===== 通用交互与断言辅助 =====
async function setTheme(page, theme) {
  await page.evaluate('document.documentElement.dataset.theme = ' + JSON.stringify(theme));
  await pause(200);
  const applied = await page.evaluate('document.documentElement.dataset.theme');
  assert.equal(applied, theme, '主题切换失败，期望 ' + theme + '，实际 ' + applied);
}

async function assertNoOverflow(page, label) {
  const metrics = await page.evaluate(`(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))()`);
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    label + ' 出现横向溢出: scrollWidth=' + metrics.scrollWidth + ', innerWidth=' + metrics.innerWidth
  );
  return metrics;
}

// 等待指定选择器下的图片按数量要求加载完成
async function waitImages(page, selector, minCount, label, requireAll = false) {
  const expression = `(() => {
    const list = [...document.querySelectorAll(${JSON.stringify(selector)})];
    const loaded = list.filter((img) => img.complete && img.naturalWidth > 0);
    return { total: list.length, loaded: loaded.length };
  })()`;
  const deadline = Date.now() + IMAGE_TIMEOUT;
  let last = { total: 0, loaded: 0 };
  while (Date.now() < deadline) {
    last = await page.evaluate(expression);
    const enough = last.total >= minCount && (requireAll ? last.loaded === last.total : last.loaded >= minCount);
    if (enough) return last;
    await pause(200);
  }
  throw new Error(
    '图片加载等待超时: ' + label + '（total=' + last.total + ', loaded=' + last.loaded +
    '，要求' + (requireAll ? '全部 ' : '至少 ') + minCount + ' 张）'
  );
}

// 通过侧栏真实点击切换会话；先等列表渲染，再展开所有折叠分组（可能不止一个）
async function switchThread(page, threadId) {
  const expression = `(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const threadId = ${JSON.stringify(threadId)};
    const waitForPredicate = async (predicate, timeout = 15000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(120);
      }
      return false;
    };
    const rowVisible = (row) => {
      const rect = row.getBoundingClientRect();
      const style = getComputedStyle(row);
      return rect.width > 0 && rect.height > 0 && rect.left >= -1 && rect.left < window.innerWidth - 8 &&
        style.display !== 'none' && style.visibility !== 'hidden';
    };
    const anyRowVisible = () => [...document.querySelectorAll('.thread-row')].some((row) => rowVisible(row));

    // 页面刚加载时先等 .thread-row 渲染出来，再判断是否需要打开移动端侧栏
    await waitForPredicate(() => document.querySelectorAll('.thread-row').length > 0);
    if (!anyRowVisible()) {
      const menuBtn = document.querySelector('#mobileMenuBtn');
      if (menuBtn) {
        menuBtn.click();
        await sleep(400);
      }
      await waitForPredicate(anyRowVisible, 6000);
    }

    // 点击所有可见的「还有 N 条」展开行，覆盖多个折叠分组
    const expandGroups = async () => {
      const rows = [...document.querySelectorAll('.folder-more-row:not(.is-collapse)')].filter((row) => rowVisible(row));
      let clicked = 0;
      for (let i = 0; i < rows.length; i += 1) {
        try {
          rows[i].click();
          clicked += 1;
          await sleep(300);
        } catch (err) {
          // 单个分组展开失败不影响其余分组
        }
      }
      return clicked;
    };

    let row = document.querySelector('.thread-row[data-tid="' + threadId + '"]');
    if (!row) {
      await expandGroups();
      await waitForPredicate(() => !!document.querySelector('.thread-row[data-tid="' + threadId + '"]'), 3000);
      row = document.querySelector('.thread-row[data-tid="' + threadId + '"]');
    }
    if (!row) {
      // 首次展开可能因重渲染失效，再补一轮
      await expandGroups();
      await waitForPredicate(() => !!document.querySelector('.thread-row[data-tid="' + threadId + '"]'), 3000);
      row = document.querySelector('.thread-row[data-tid="' + threadId + '"]');
    }

    // bootstrap 只下发最近 100 条会话，更早的会话不在侧栏中；
    // 此时走应用自带的「搜索云端历史」真实点击流程打开（输入 ID 后点搜索结果）。
    if (!row) {
      const searchBtn = document.querySelector('#historySearchBtn');
      if (searchBtn && !searchBtn.hidden) {
        searchBtn.click();
        const searchReady = await waitForPredicate(() => !!document.querySelector('#historyQuery'), 6000);
        if (searchReady) {
          const input = document.querySelector('#historyQuery');
          input.value = threadId;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          const hitReady = await waitForPredicate(
            () => !!document.querySelector('.history-hit[data-hit="' + threadId + '"]'),
            10000
          );
          if (hitReady) {
            const hit = document.querySelector('.history-hit[data-hit="' + threadId + '"]');
            hit.click();
            await sleep(500);
            return 'history';
          }
          // 未命中时关掉搜索弹层，避免遮挡后续断言
          const close = document.querySelector('#sheetCloseBtn');
          if (close) close.click();
          await sleep(300);
        }
      }
    }
    if (!row) {
      // 输出侧栏总数与现有 data-tid，便于定位会话缺失原因
      const rows = [...document.querySelectorAll('.thread-row')];
      const ids = rows.slice(0, 50).map((item) => item.dataset.tid || item.getAttribute('data-tid') || '(空)');
      const moreRows = [...document.querySelectorAll('.folder-more-row')].map((item) => ({
        text: (item.textContent || '').trim().slice(0, 40),
        className: item.className,
      }));
      throw new Error(
        '侧栏与历史搜索均未找到目标会话: ' + threadId +
        '；侧栏会话总数=' + rows.length +
        '，可见=' + rows.filter((item) => rowVisible(item)).length +
        '，现有 data-tid=[' + ids.join(',') + ']' +
        '，folder-more-row=' + JSON.stringify(moreRows) +
        '，historySearchBtn=' + (document.querySelector('#historySearchBtn') ? '存在' : '不存在')
      );
    }
    row.scrollIntoView({ block: 'center' });
    await sleep(150);
    row.click();
    await sleep(450);
    const backdrop = document.querySelector('#sidebarBackdrop, .sidebar-backdrop, .sidebar-mask, .sidebar-overlay, .scrim');
    if (backdrop) {
      const rect = backdrop.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        backdrop.click();
        await sleep(250);
      }
    }
    return 'sidebar';
  })()`;
  await page.evaluate(expression);

  // 记录切换前聊天流的内容签名，用于超时后确认 #chatStream 是否已刷新
  const streamBeforeSwitch = await page.evaluate(`(() => {
    const stream = document.querySelector('#chatStream');
    if (!stream) return null;
    return String(stream.childElementCount) + ':' + String((stream.innerText || '').length);
  })()`);

  // 先确认 hash 已切到目标会话，再看列表选中态；通过历史搜索打开非前 100 条会话时行元素可能不存在
  const activeExpression = `(() => {
    if (location.hash.includes(${JSON.stringify(threadId)})) return true;
    const row = document.querySelector('.thread-row[data-tid="${threadId}"]');
    return !!(row && row.matches('[aria-current="true"], .is-active, .active, .selected'));
  })()`;
  try {
    await page.waitFor(activeExpression, '会话选中态', 8000);
  } catch (err) {
    // 选中态等待超时后不再静默放行：必须确认 hash 已切到目标会话，或 #chatStream 已随切换刷新，否则抛出
    await page.waitFor(`(() => {
      if (location.hash.includes(${JSON.stringify(threadId)})) return true;
      const stream = document.querySelector('#chatStream');
      if (!stream) return false;
      const baseline = ${JSON.stringify(streamBeforeSwitch)};
      if (baseline === null) return false;
      const now = String(stream.childElementCount) + ':' + String((stream.innerText || '').length);
      return now !== baseline;
    })()`, '会话切换确认（hash / #chatStream 刷新）', 8000);
  }
  await pause(400);
}

// 截图前把第一张本地图缩略图滚动到视口中央，确保画面呈现图片卡片
async function focusFirstLocalImageCard(page) {
  const focused = await page.evaluate(`(() => {
    const imgs = [...document.querySelectorAll('.md-img-card img')];
    const hit = imgs.find((img) => (img.currentSrc || img.src || '').includes('/api/local-image?'));
    if (!hit) return false;
    const card = hit.closest('.md-img-card') || hit;
    card.scrollIntoView({ block: 'center' });
    return true;
  })()`);
  assert.equal(focused, true, '未找到可聚焦的 /api/local-image 缩略图卡片');
  await pause(350);
}

// 采集图片栈的直接正常卡片几何信息，并按顶部位置拆分为同一行
const IMAGE_STACK_LAYOUT_METRICS = `(() => {
  const stacks = [...document.querySelectorAll('.md-img-stack')].map((stack, stackIndex) => {
    const stackRect = stack.getBoundingClientRect();
    const cards = [...stack.querySelectorAll(':scope > .md-img-card:not(.is-broken)')].map((card, cardIndex) => {
      const rect = card.getBoundingClientRect();
      return {
        index: cardIndex,
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        height: rect.height,
        display: getComputedStyle(card).display,
      };
    });

    // 顶部偏差不超过 5px 的卡片归为同一行
    const rows = [];
    for (const card of cards) {
      let row = rows.find((item) => Math.abs(card.top - item.top) <= 5);
      if (!row) {
        row = { top: card.top, cards: [] };
        rows.push(row);
      }
      row.cards.push(card);
    }

    return {
      stackIndex,
      count: cards.length,
      display: cards.map((card) => card.display),
      cards,
      stackRect: { left: stackRect.left, right: stackRect.right },
      rows: rows.map((row) => {
        const minLeft = Math.min(...row.cards.map((card) => card.left));
        const maxRight = Math.max(...row.cards.map((card) => card.right));
        return {
          top: row.top,
          count: row.cards.length,
          minLeft,
          maxRight,
          leftGap: minLeft - stackRect.left,
          rightGap: stackRect.right - maxRight,
        };
      }),
    };
  });
  return { innerWidth: window.innerWidth, stacks };
})()`;

// 校验图片栈横向同行并排、等高、间距与逐行水平居中
function assertImageStackHorizontalLayout(metrics, label) {
  for (const stack of metrics.stacks) {
    if (stack.count < 2) continue;
    assert.ok(
      stack.display.every((display) => display === 'flex'),
      label + ' 图片卡片应使用 flex 布局: ' + JSON.stringify(stack)
    );

    const first = stack.cards[0];
    const second = stack.cards[1];
    assert.ok(
      Math.abs(first.top - second.top) <= 4,
      label + ' 前两张图片未保持同一行: ' + JSON.stringify(stack)
    );
    assert.ok(
      Math.abs(first.height - second.height) <= 4,
      label + ' 前两张图片未等高对齐: ' + JSON.stringify(stack)
    );
    assert.ok(
      second.left >= first.right + 4,
      label + ' 前两张图片未并排且间距不足 4px: ' + JSON.stringify(stack)
    );

    // 桌面宽屏且至少三张正常卡片时，前三张必须全部并排等高
    if (metrics.innerWidth >= 1200 && stack.count >= 3) {
      const third = stack.cards[2];
      assert.ok(
        Math.abs(third.top - first.top) <= 4,
        label + ' 第三张图片未与前两张同一行: ' + JSON.stringify(stack)
      );
      assert.ok(
        Math.abs(third.height - first.height) <= 4,
        label + ' 第三张图片未与前两张等高: ' + JSON.stringify(stack)
      );
      assert.ok(
        third.left >= second.right + 4,
        label + ' 第三张图片未紧接前两张并排且间距不足 4px: ' + JSON.stringify(stack)
      );
    }

    // 每一行相对图片栈左右留白必须对称
    for (const row of stack.rows) {
      assert.ok(
        Math.abs(row.leftGap - row.rightGap) <= 5,
        label + ' 图片行未水平居中: ' + JSON.stringify(row)
      );
    }
  }
}

// 回归 APP_ROOT/backups 会话：确认两张内联缩略图正常加载且页面没有破图或横向溢出
async function verifyBackupsThread(page, viewportLabel, shotName) {
  await switchThread(page, THREAD_BACKUPS_SHOTS);
  await warmUpLazyImages(page, viewportLabel + " 00f1");
  await waitImages(page, ".md-img-card.is-inline-link img", 2, viewportLabel + " 00f1 backups 内联缩略图", true);
  const backupsMetrics = await page.evaluate(`(() => {
    const brokenCount = document.querySelectorAll('.md-img-card.is-broken').length;
    const imgs = [...document.querySelectorAll('.md-img-card.is-inline-link img')];
    const loaded = (name) => imgs.some((img) =>
      (img.currentSrc || img.src || '').includes(name) && img.naturalWidth > 0
    );
    return {
      brokenCount,
      ipadLoaded: loaded('ipad-portrait-expanded.png'),
      mobileLoaded: loaded('mobile-390-expanded.png'),
    };
  })()`);
  assert.equal(backupsMetrics.brokenCount, 0, viewportLabel + ' 00f1 backups 存在破图卡片');
  assert.equal(backupsMetrics.ipadLoaded, true, viewportLabel + ' 00f1 backups 内联 iPad 缩略图未正常加载');
  assert.equal(backupsMetrics.mobileLoaded, true, viewportLabel + ' 00f1 backups 内联手机缩略图未正常加载');

  // 原位引用必须保持紧凑，独立图片栈中的正常卡片必须横向并排、等高且逐行居中
  const ownRowMetrics = await page.evaluate(IMAGE_STACK_LAYOUT_METRICS);
  const refMetrics = await page.evaluate(`(() => {
    const refs = [...document.querySelectorAll('.md-img-inline-ref')];
    return {
      refCount: refs.length,
      refHeights: refs.map((ref) => ref.getBoundingClientRect().height),
    };
  })()`);
  assert.ok(refMetrics.refCount >= 2, viewportLabel + ' 00f1 原位引用数量应 >= 2');
  assert.ok(
    refMetrics.refHeights.every((height) => height <= 32),
    viewportLabel + ' 00f1 原位引用撑高文字行: ' + JSON.stringify(refMetrics.refHeights)
  );
  const cardCount = ownRowMetrics.stacks.reduce((sum, stack) => sum + stack.count, 0);
  assert.ok(cardCount >= 2, viewportLabel + ' 00f1 独立正常图片卡片数量应 >= 2');
  assertImageStackHorizontalLayout(ownRowMetrics, viewportLabel + ' 00f1');
  await assertNoOverflow(page, viewportLabel + " 00f1");
  const focused = await page.evaluate(`(() => {
    const card = document.querySelector('.md-img-card.is-inline-link');
    if (!card) return false;
    card.scrollIntoView({ block: 'center' });
    return true;
  })()`);
  assert.equal(focused, true, viewportLabel + ' 00f1 backups 未找到内联链接卡片');
  await pause(250);
  await page.screenshot(shotName);
  pass(viewportLabel + ": 00f1 backups 缩略图正常加载 / 引用紧凑 / 图片横向并排等高且居中 / 零破图 / 零横向溢出");
}

// 验收原红框会话：紧凑原位引用与块级独立成行图片同屏对比
async function verifyOwnRowThread(page, viewportLabel, shotName) {
  await switchThread(page, THREAD_OWN_ROW);
  await warmUpLazyImages(page, viewportLabel + " b9c9");
  await waitImages(page, ".md-img-stack .md-img-card img", 3, viewportLabel + " b9c9 独立行图片", true);

  const refMetrics = await page.evaluate(`(() => {
    const refs = [...document.querySelectorAll('.md-img-inline-ref')];
    return {
      refCount: refs.length,
      refHeights: refs.map((ref) => ref.getBoundingClientRect().height),
    };
  })()`);
  const metrics = await page.evaluate(IMAGE_STACK_LAYOUT_METRICS);
  const stack = metrics.stacks.find((item) => item.count >= 3);
  const cards = stack ? stack.cards : [];
  assert.ok(refMetrics.refCount >= 3, viewportLabel + ' b9c9 原位引用数量应 >= 3');
  assert.ok(
    refMetrics.refHeights.every((height) => height <= 32),
    viewportLabel + ' b9c9 原位引用撑高文字行: ' + JSON.stringify(refMetrics.refHeights)
  );
  assert.ok(metrics.stacks.some((item) => item.count >= 3), viewportLabel + ' b9c9 同一图片栈内应至少有 3 张正常卡片');
  assert.ok(cards.length >= 3, viewportLabel + ' b9c9 未找到至少含 3 张正常卡片的图片栈');
  assert.ok(stack.display.every((display) => display === 'flex'), viewportLabel + ' b9c9 图片卡片应使用 flex 布局');
  assertImageStackHorizontalLayout(metrics, viewportLabel + ' b9c9');
  await assertNoOverflow(page, viewportLabel + " b9c9");

  // 桌面浅色额外验证原位引用可直接打开灯箱，并正常关闭
  if (viewportLabel === 'desktop-light') {
    await page.evaluate(`document.querySelector('.md-img-inline-ref').click()`);
    await page.waitFor(LIGHTBOX_OPEN_READY, 'b9c9 原位引用灯箱打开');
    await page.evaluate(`document.querySelector('#imgLbClose').click()`);
    await page.waitFor(`document.querySelector('#imageOverlay').hidden === true`, 'b9c9 原位引用灯箱关闭');
    pass('desktop-light: b9c9 首个原位引用灯箱打开与关闭正常');
  }

  // 将首个引用所在列表项置于视口顶部，再上移 40px，同时纳入上方文字与下方图片栈
  const focused = await page.evaluate(`(() => {
    const ref = document.querySelector('.md-img-inline-ref');
    if (!ref) return false;
    const item = ref.closest('li') || ref.closest('p') || ref;
    item.scrollIntoView({ block: "start" });
    return true;
  })()`);
  assert.equal(focused, true, viewportLabel + ' b9c9 未找到首个原位引用');
  await pause(600);
  await page.evaluate(`window.scrollBy({ top: -40, behavior: "instant" })`);
  await pause(350);
  await page.screenshot(shotName);
  pass(viewportLabel + ": b9c9 原位引用高度 <= 32px / 图片横向并排等高且居中 / 零横向溢出");
}

// 逐张滚动图片卡片并改为立即加载，触发 loading="lazy" 的图片真正发出请求
async function warmUpLazyImages(page, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let count = 0;
  while (Date.now() < deadline) {
    count = await page.evaluate(`(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const cards = [...document.querySelectorAll('.md-img-card')];
      for (const card of cards) {
        const img = card.querySelector('img');
        if (img) img.loading = 'eager';
        card.scrollIntoView({ block: 'center' });
        await sleep(120);
      }
      // f6ee 去重后页面高度缩减，顶部用户上传附件缩略图可能位于视口外，
      // 同步将其 loading 置为 eager，确保懒加载稳定触发而不依赖滚动偶然进入视口
      const thumbs = [...document.querySelectorAll('.turn-user .thumb img')];
      for (const thumb of thumbs) {
        thumb.loading = 'eager';
      }
      return cards.length;
    })()`);
    if (count >= 1) break;
    await pause(200);
  }
  assert.ok(count >= 1, '未找到图片卡片: ' + label);
  await pause(250);
  return count;
}

// 窄屏下尝试收起仍然展开的侧栏，避免截图被侧栏遮挡
async function closeSidebarIfOpen(page) {
  await page.evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const backdrop = document.querySelector('#sidebarBackdrop, .sidebar-backdrop, .sidebar-mask, .sidebar-overlay, .scrim');
    if (!backdrop) return false;
    const rect = backdrop.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    backdrop.click();
    await sleep(300);
    return true;
  })()`);
}

// 点击第一张来自 /api/local-image 的缩略图，打开灯箱
const OPEN_LIGHTBOX_BY_LOCAL_THUMB = `(() => {
  const imgs = [...document.querySelectorAll('.md-img-card img')];
  const hit = imgs.find((img) => (img.currentSrc || img.src || '').includes('/api/local-image?'));
  if (!hit) throw new Error('未找到 /api/local-image 缩略图');
  const card = hit.closest('.md-img-card');
  const btn = (card && card.querySelector('button')) || hit.closest('button') || hit;
  btn.click();
  return true;
})()`;

// 优先点击带 data-img-orig 的本地缩略图，确保灯箱内可见「加载原图」入口
const OPEN_LIGHTBOX_BY_LOCAL_ORIG_THUMB = `(() => {
  const imgs = [...document.querySelectorAll('.md-img-card img')];
  const isLocal = (img) => (img.currentSrc || img.src || '').includes('/api/local-image?');
  const hasOrig = (img) => {
    const card = img.closest('.md-img-card');
    const holders = [img, card, card && card.querySelector('button')].filter(Boolean);
    return holders.some((el) => el.dataset.imgOrig || el.getAttribute('data-img-orig'));
  };
  const hit = imgs.find((img) => isLocal(img) && hasOrig(img));
  if (!hit) throw new Error('未找到带原图入口的 /api/local-image 缩略图');
  const card = hit.closest('.md-img-card');
  const btn = (card && card.querySelector('button')) || hit.closest('button') || hit;
  btn.click();
  return true;
})()`;

const LIGHTBOX_OPEN_READY = `(() => {
  const overlay = document.querySelector('#imageOverlay');
  const img = document.querySelector('#fullImage');
  return !!overlay && overlay.hidden === false && !!img && img.complete && img.naturalWidth > 0;
})()`;

// ===== 场景一：桌面浅色（1440x900） =====
async function runDesktopLight(cdp) {
  const { page, browserContextId } = await createPage(cdp, 1440, 900);
  try {
    await setTheme(page, 'light');

    // 1. f6ee6b3ac1d4：常规图片卡片 + 同消息去重后的原位引用胶囊
    await switchThread(page, THREAD_IMAGE_CARDS);
    await warmUpLazyImages(page, 'desktop-light f6ee');
    await waitImages(page, '.md-img-card img', 4, 'desktop-light f6ee 图片卡片');
    const cardShape = await page.evaluate(`(() => {
      const imgs = [...document.querySelectorAll('.md-img-card img')];
      return {
        total: imgs.length,
        localCount: imgs.filter((img) => (img.currentSrc || img.src || '').includes('/api/local-image?')).length,
        plainCards: document.querySelectorAll('.md-img-card:not(.is-inline-link)').length,
        // 同一消息内已用 ![]() 展示预览的图片，下方同路径 file:// 链接去重后不再生成内联链接卡片
        inlineCards: document.querySelectorAll('.md-img-card.is-inline-link').length,
        // 去重后原位保留的无槽位重复引用胶囊
        dedupRefs: document.querySelectorAll('.md-img-inline-ref[data-img-orig]:not([data-img-slot])').length,
      };
    })()`);
    assert.ok(cardShape.localCount >= 1, 'f6ee: 未找到来自 /api/local-image 的缩略图');
    assert.ok(cardShape.plainCards >= 1, 'f6ee: 缺少普通图片卡片 .md-img-card:not(.is-inline-link)');
    assert.equal(
      cardShape.inlineCards, 0,
      'f6ee: 同消息重复 file:// 链接去重后不应再渲染 .md-img-card.is-inline-link，实际: ' + cardShape.inlineCards
    );
    assert.ok(
      cardShape.dedupRefs >= 4,
      'f6ee: 去重后原位引用胶囊 .md-img-inline-ref[data-img-orig] 应 >= 4，实际: ' + cardShape.dedupRefs
    );

    // 分层 WebP 缩略图：正文 960 / 用户附件 480（内联 480 校验迁移到 39353e012640 纯 file:// 链接会话）
    await page.waitFor(`(() => {
      const img = document.querySelector('.turn-user .thumb img');
      return !!img && img.complete && img.naturalWidth > 0;
    })()`, 'f6ee 用户上传附件缩略图加载', 15000);
    const layeredThumbs = await page.evaluate(`(() => {
      const pick = (sel) => [...document.querySelectorAll(sel)].map((img) => ({
        src: img.currentSrc || img.src || '',
        naturalWidth: img.naturalWidth,
      }));
      return {
        plain: pick('.md-img-card:not(.is-inline-link) img[src*="/api/local-image"]'),
        attachments: pick('.turn-user .thumb img'),
      };
    })()`);
    assert.ok(layeredThumbs.plain.length >= 1, 'f6ee: 未找到普通正文 /api/local-image 缩略图');
    assert.ok(
      layeredThumbs.plain.every((item) => item.src.includes('w=960')),
      'f6ee: 普通正文缩略图应使用 w=960，实际: ' + JSON.stringify(layeredThumbs.plain)
    );
    assert.ok(layeredThumbs.attachments.length >= 1, 'f6ee: 未找到用户上传附件缩略图 .turn-user .thumb img');
    assert.ok(
      layeredThumbs.attachments.every(
        (item) => item.src.includes('/uploads/') && item.src.includes('w=480') && item.naturalWidth > 0
      ),
      'f6ee: 用户附件缩略图应走 /uploads/ 且使用 w=480 并加载成功，实际: ' + JSON.stringify(layeredThumbs.attachments)
    );
    pass('desktop-light: f6ee 分层缩略图（正文 960 / 附件 480）');
    await focusFirstLocalImageCard(page);
    await assertNoOverflow(page, 'desktop-light f6ee');
    await page.screenshot('desktop-light-f6ee.png');
    pass('desktop-light: f6ee 缩略图加载 / 两种卡片并存 / 零横向溢出');

    // 1.1 去重引用胶囊交互：点击首个无槽位原位引用可打开灯箱并正常关闭
    await page.evaluate(`(() => {
      const ref = document.querySelector('.md-img-inline-ref[data-img-orig]:not([data-img-slot])');
      if (!ref) throw new Error('未找到去重后的原位引用胶囊');
      ref.click();
      return true;
    })()`);
    // 灯箱大图元素为 #fullImage（LIGHTBOX_OPEN_READY 同源定义），等待其加载成功
    await page.waitFor(LIGHTBOX_OPEN_READY, 'f6ee 去重引用胶囊灯箱打开且大图加载成功');
    await page.evaluate(`document.querySelector('#imgLbClose').click()`);
    await page.waitFor(`document.querySelector('#imageOverlay').hidden === true`, 'f6ee 去重引用胶囊灯箱关闭');
    pass('desktop-light: f6ee 去重引用胶囊灯箱打开 / 大图加载 / 关闭正常');

    // 2. 灯箱交互
    await page.evaluate(OPEN_LIGHTBOX_BY_LOCAL_ORIG_THUMB);
    await page.waitFor(LIGHTBOX_OPEN_READY, '灯箱打开');
    // 灯箱默认自动升级到 1600px 高清图
    await page.waitFor(`(() => {
      const img = document.querySelector('#fullImage');
      const info = document.querySelector('#imgLbInfo');
      return !!img && (img.currentSrc || img.src || '').includes('w=1600') &&
        img.complete && img.naturalWidth > 0 &&
        !!info && (info.textContent || '').includes('高清');
    })()`, '灯箱自动升级到 1600px 高清', 15000);
    const lightbox = await page.evaluate(`(() => {
      const overlay = document.querySelector('#imageOverlay');
      const img = document.querySelector('#fullImage');
      const titleEl = document.querySelector('#imgLbTitle');
      const infoEl = document.querySelector('#imgLbInfo');
      const copy = document.querySelector('#imgLbCopy');
      return {
        hidden: overlay.hidden,
        loaded: !!(img && img.complete && img.naturalWidth > 0),
        title: titleEl ? (titleEl.textContent || '').trim() : '',
        info: infoEl ? (infoEl.textContent || '').trim() : '',
        copyHidden: copy ? copy.hidden : null,
        copyDisplay: copy ? getComputedStyle(copy).display : null,
      };
    })()`);
    assert.equal(lightbox.hidden, false, '灯箱应处于打开状态');
    assert.equal(lightbox.loaded, true, '灯箱大图未加载完成');
    assert.ok(lightbox.title.length > 0, '灯箱标题 #imgLbTitle 为空');
    assert.ok(
      lightbox.info.includes('×') && lightbox.info.includes('/'),
      '灯箱信息 #imgLbInfo 应同时包含「×」和「/」，实际: ' + lightbox.info
    );
    assert.equal(lightbox.copyHidden, false, '灯箱复制按钮 #imgLbCopy 不应隐藏');
    assert.notEqual(lightbox.copyDisplay, 'none', '灯箱复制按钮 #imgLbCopy 显示异常');

    // 1600px 高清态下应展示「加载原图」入口，且打开原图链接不带缩略参数
    const origBtn = await page.evaluate(`(() => {
      const btn = document.querySelector('#imgLbOrig');
      if (!btn) return null;
      return {
        hidden: btn.hidden,
        text: (btn.textContent || '').trim(),
        display: getComputedStyle(btn).display,
      };
    })()`);
    assert.ok(origBtn, '灯箱缺少 #imgLbOrig 按钮');
    assert.equal(origBtn.hidden, false, '灯箱 #imgLbOrig 不应隐藏');
    assert.equal(origBtn.text, '加载原图', '灯箱 #imgLbOrig 文案应为「加载原图」，实际: ' + origBtn.text);
    assert.notEqual(origBtn.display, 'none', '灯箱 #imgLbOrig 显示异常');
    const openHref = await page.evaluate(
      `document.querySelector('#imgLbOpen') ? document.querySelector('#imgLbOpen').getAttribute('href') : null`
    );
    assert.ok(openHref, '灯箱缺少 #imgLbOpen 原图链接');
    assert.ok(!openHref.includes('w='), '#imgLbOpen 应始终指向无损原图，实际: ' + openHref);

    const topbar = await page.evaluate(LIGHTBOX_TOPBAR_METRICS);
    assert.ok(topbar.count >= 1, '灯箱顶栏没有可见操作按钮');
    assert.equal(topbar.overflow.length, 0, '灯箱顶栏按钮超出视口: ' + JSON.stringify(topbar.overflow));
    assert.equal(topbar.overlaps.length, 0, '灯箱顶栏按钮互相重叠: ' + JSON.stringify(topbar.overlaps));
    await page.screenshot('desktop-light-lightbox.png');
    pass('desktop-light: 灯箱 1600px 高清 / 「加载原图」入口 / 顶栏按钮几何检查');

    // 按需点击「加载原图」，切换到无损原图
    await page.evaluate(`document.querySelector('#imgLbOrig').click()`);
    await page.waitFor(`(() => {
      const img = document.querySelector('#fullImage');
      const btn = document.querySelector('#imgLbOrig');
      const info = document.querySelector('#imgLbInfo');
      return !!img && !(img.currentSrc || img.src || '').includes('w=') &&
        !!btn && btn.disabled === true && (btn.textContent || '').includes('已载原图') &&
        !!info && (info.textContent || '').includes('2880 × 1800');
    })()`, '点击「加载原图」后切换到无损原图', 30000);
    pass('desktop-light: 按需加载原图（无损 / 按钮置灰 / 尺寸回显）');

    // 3. 缩放与还原
    await page.evaluate(`document.querySelector('#imgLbZoom').click()`);
    await page.waitFor(`document.querySelector('#imageOverlay').classList.contains('is-zoomed')`, '灯箱进入放大状态');
    const zoomText = await page.evaluate(`document.querySelector('#imgLbZoom').textContent.trim()`);
    assert.ok(zoomText.includes('适应'), '放大后按钮文案应包含「适应」，实际: ' + zoomText);
    await page.evaluate(`document.querySelector('#imgLbZoom').click()`);
    await page.waitFor(`!document.querySelector('#imageOverlay').classList.contains('is-zoomed')`, '灯箱恢复适应状态');
    pass('desktop-light: 灯箱缩放与还原');

    // 4. 下一张
    const nextVisible = await page.evaluate(`(() => {
      const btn = document.querySelector('#imgLbNext');
      if (!btn) return false;
      const rect = btn.getBoundingClientRect();
      const style = getComputedStyle(btn);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    })()`);
    if (nextVisible) {
      const beforeSrc = await page.evaluate(`document.querySelector('#fullImage').src`);
      await page.evaluate(`document.querySelector('#imgLbNext').click()`);
      const nextExpression = '(() => { const img = document.querySelector("#fullImage"); return !!img && img.src !== ' +
        JSON.stringify(beforeSrc) + ' && img.complete && img.naturalWidth > 0; })()';
      await page.waitFor(nextExpression, '灯箱切换到下一张');
      pass('desktop-light: 灯箱切换到下一张');
    } else {
      skip('desktop-light: #imgLbNext 不可见，跳过切换');
    }

    // 5. 关闭灯箱
    await page.evaluate(`document.querySelector('#imgLbClose').click()`);
    await page.waitFor(`document.querySelector('#imageOverlay').hidden === true`, '灯箱关闭');
    pass('desktop-light: 灯箱关闭');

    // 6. 39353e012640：内联链接卡片（纯 file:// 链接会话，承接 f6ee 迁移来的内联 w=480 校验）
    await switchThread(page, THREAD_INLINE_LINKS);
    await warmUpLazyImages(page, 'desktop-light 3935');
    await waitImages(page, '.md-img-card.is-inline-link img', 3, 'desktop-light 3935 内联链接图片卡片', true);
    // 分层缩略图补全：内联 file:// 链接缩略图应使用 w=480（与 f6ee 正文 960 / 附件 480 合计完整覆盖）
    const inlineThumbSrcs = await page.evaluate(`(() => {
      return [...document.querySelectorAll('.md-img-card.is-inline-link img[src*="/api/local-image"]')]
        .map((img) => img.currentSrc || img.src || '');
    })()`);
    assert.ok(inlineThumbSrcs.length >= 1, '3935: 未找到内联链接 /api/local-image 缩略图');
    assert.ok(
      inlineThumbSrcs.every((src) => src.includes('w=480')),
      '3935: 内联 file:// 缩略图应使用 w=480，实际: ' + JSON.stringify(inlineThumbSrcs)
    );
    pass('desktop-light: 3935 内联链接缩略图 w=480 分层校验');
    await assertNoOverflow(page, 'desktop-light 3935');
    await page.screenshot('desktop-light-3935.png');
    pass('desktop-light: 3935 内联链接图片卡片全部加载 / 零横向溢出');

    // 7. c516c12aca4c：失效 /tmp 历史图自动降级
    await switchThread(page, THREAD_BROKEN_IMAGE);
    // 先确认真实切到 c516 会话且对应失效图片卡片已渲染，再逐张滚入视口并改为 eager，触发 loading="lazy" 的失效图请求
    await page.waitFor(`(() => {
      if (!location.hash.includes('c516c12aca4c')) return false;
      return [...document.querySelectorAll('.md-img-card img')].some((img) => {
        const src = img.currentSrc || img.src || '';
        return src.includes('c516c12aca4c') || src.includes('/tmp/clash-inspector-ui-verify');
      });
    })()`, 'c516 会话与失效图片卡片就绪', 15000);
    await warmUpLazyImages(page, 'c516 失效图片');
    await page.waitFor(`(() => {
      const cards = [...document.querySelectorAll('.md-img-card.is-broken')];
      return cards.length >= 1 && cards.some((card) => card.querySelector('.md-img-broken-tip') && card.querySelector('.md-img-copy'));
    })()`, '失效图片降级卡片', 30000);
    // 内联链接形式的失效图应保持单行横排，并将高度压缩到普通缩略图尺度
    const brokenInlineMetrics = await page.evaluate(`(() => {
      const card = document.querySelector('.md-img-card.is-inline-link.is-broken');
      if (!card) return { found: false, flexDirection: null, height: null };
      return {
        found: true,
        flexDirection: getComputedStyle(card).flexDirection,
        height: card.getBoundingClientRect().height,
      };
    })()`);
    assert.equal(brokenInlineMetrics.found, true, 'c516 缺少内联链接失效图卡片');
    assert.equal(brokenInlineMetrics.flexDirection, 'row', 'c516 内联链接失效图卡片应使用横向排列');
    assert.ok(brokenInlineMetrics.height <= 44, 'c516 内联链接失效图卡片高度应 <= 44px，实际 ' + brokenInlineMetrics.height);
    // 把降级后的卡片滚到视口中央再截图
    await page.evaluate(`(() => {
      const card = document.querySelector('.md-img-card.is-broken');
      if (card) card.scrollIntoView({ block: 'center' });
    })()`);
    await pause(350);
    await assertNoOverflow(page, 'desktop-light c516');
    const overlayBefore = await page.evaluate(`document.querySelector('#imageOverlay') ? document.querySelector('#imageOverlay').hidden : null`);
    assert.equal(overlayBefore, true, '进入失效图片场景前灯箱应保持关闭');
    await page.evaluate(`(() => {
      const card = document.querySelector('.md-img-card.is-broken');
      const wrap = card.querySelector('.md-img-wrap') || card;
      wrap.click();
      return true;
    })()`);
    await pause(400);
    const overlayAfter = await page.evaluate(`document.querySelector('#imageOverlay') ? document.querySelector('#imageOverlay').hidden : true`);
    assert.equal(overlayAfter, true, '点击失效图片不应打开灯箱');
    await page.screenshot('desktop-light-broken.png');
    pass('desktop-light: c516 失效图片降级 / 提示与复制保留 / 不触发灯箱');

    // 8. 4d093da2cb44：无 data-img-orig 的 raw 预览图 + [hidden] 修复
    await switchThread(page, THREAD_TRANSPARENT_SVG);
    await warmUpLazyImages(page, 'desktop-light 4d09');
    await waitImages(page, '.md-img-card img', 5, 'desktop-light 4d09 图片');

    // 独立单图也必须相对父段落左右留白对称，确保严格水平居中
    const standaloneCenter = await page.evaluate(`(() => {
      const card = [...document.querySelectorAll('.md-img-card:not(.is-broken)')].find((item) =>
        !item.closest('.md-img-stack') && item.parentElement && item.parentElement.tagName === 'P'
      );
      if (!card) return { found: false };
      const cardRect = card.getBoundingClientRect();
      const pRect = card.parentElement.getBoundingClientRect();
      return {
        found: true,
        leftGap: cardRect.left - pRect.left,
        rightGap: pRect.right - cardRect.right,
      };
    })()`);
    assert.equal(standaloneCenter.found, true, '4d09: 未找到父元素为 <p> 的独立正常图片卡片');
    assert.ok(
      Math.abs(standaloneCenter.leftGap - standaloneCenter.rightGap) <= 5,
      '4d09: 独立单张图片未相对父 <p> 水平居中: ' + JSON.stringify(standaloneCenter)
    );
    pass('desktop-light: 4d09 独立单张图片相对父 <p> 严格水平居中');

    // SVG 已是原图，缩略图不带 w= 参数
    const svgSources = await page.evaluate(`(() => [...document.querySelectorAll('.md-img-card img')]
      .map((img) => img.currentSrc || img.src || '')
      .filter((src) => src.toLowerCase().includes('.svg')))()`);
    assert.ok(svgSources.length >= 1, '4d09: 未找到 .svg 图片');
    assert.ok(
      svgSources.every((src) => !src.includes('w=')),
      '4d09: .svg 图片 src 不应带 w= 缩略参数，实际: ' + JSON.stringify(svgSources)
    );
    await page.evaluate(`(() => {
      const imgs = [...document.querySelectorAll('.md-img-card img')];
      const svg = imgs.find((img) => (img.currentSrc || img.src || '').toLowerCase().includes('.svg'));
      if (!svg) throw new Error('4d09: 未找到 .svg 图片');
      const card = svg.closest('.md-img-card');
      const btn = (card && card.querySelector('button')) || svg.closest('button') || svg;
      btn.click();
      return true;
    })()`);
    await page.waitFor(LIGHTBOX_OPEN_READY, '4d09 SVG 灯箱打开');
    const svgOrigDisplay = await page.evaluate(`(() => {
      const btn = document.querySelector('#imgLbOrig');
      return btn ? getComputedStyle(btn).display : 'missing';
    })()`);
    assert.equal(svgOrigDisplay, 'none', '4d09: SVG 已是原图，「加载原图」按钮应隐藏，实际 display=' + svgOrigDisplay);
    await page.evaluate(`document.querySelector('#imgLbClose').click()`);
    await page.waitFor(`document.querySelector('#imageOverlay').hidden === true`, '4d09 SVG 灯箱关闭');
    pass('desktop-light: 4d09 SVG 原图不带 w= / 灯箱隐藏「加载原图」');

    await page.evaluate(`(() => {
      const imgs = [...document.querySelectorAll('.md-img-card img')];
      const raws = imgs.filter((img) => (img.currentSrc || img.src || '').includes('/api/preview/raw'));
      if (!raws.length) throw new Error('4d09: 未找到 /api/preview/raw 图片');
      const withoutOrig = raws.find((img) => {
        const card = img.closest('.md-img-card');
        const holders = [img, card, card && card.querySelector('button')].filter(Boolean);
        return holders.every((el) => !el.dataset.imgOrig && !el.getAttribute('data-img-orig'));
      });
      if (!withoutOrig) throw new Error('4d09: 所有 /api/preview/raw 图片都带 data-img-orig');
      const card = withoutOrig.closest('.md-img-card');
      const btn = (card && card.querySelector('button')) || withoutOrig;
      btn.click();
      return true;
    })()`);
    await page.waitFor(LIGHTBOX_OPEN_READY, '4d09 灯箱打开');
    const copyDisplay = await page.evaluate(`(() => {
      const copy = document.querySelector('#imgLbCopy');
      if (!copy) return 'missing';
      return getComputedStyle(copy).display;
    })()`);
    assert.equal(copyDisplay, 'none', '#imgLbCopy 应因 [hidden] 修复而彻底隐藏，实际 display=' + copyDisplay);
    await page.evaluate(`document.querySelector('#imgLbClose').click()`);
    await page.waitFor(`document.querySelector('#imageOverlay').hidden === true`, '4d09 灯箱关闭');
    pass('desktop-light: 4d09 无原图入口时复制按钮按 [hidden] 隐藏');

    // APP_ROOT/backups 缩略图回归
    await verifyBackupsThread(page, 'desktop-light', 'verify-00f1-desktop-light.png');
    await verifyOwnRowThread(page, 'desktop-light', 'ownrow-desktop-light.png');

    // 并排多对话看板应从真实入口打开，并在关闭后恢复关闭态
    const topMultiChatBtnExists = await page.evaluate(`(() => {
      const btn = document.querySelector('#topMultiChatBtn');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert.equal(topMultiChatBtnExists, true, '未找到并排多对话看板入口 #topMultiChatBtn');
    await page.waitFor(`(() => {
      const board = document.querySelector('#multiChatBoard');
      return !!board && board.hidden === false;
    })()`, '并排多对话看板可见');
    await assertNoOverflow(page, 'desktop-light 并排多对话看板');
    await page.evaluate(`(() => {
      const closeBtn = document.querySelector('#mcbExitBtn') || document.querySelector('#topMultiChatBtn');
      if (!closeBtn) throw new Error('未找到并排多对话看板关闭按钮');
      closeBtn.click();
    })()`);
    await page.waitFor(`(() => {
      const board = document.querySelector('#multiChatBoard');
      return !!board && board.hidden === true;
    })()`, '并排多对话看板关闭');
    pass("desktop-light: 并排多对话看板深层打开与关闭正常");
  } finally {
    await disposePage(cdp, browserContextId);
  }
}

// ===== 场景二：桌面深色（1440x900） =====
async function runDesktopDark(cdp) {
  const { page, browserContextId } = await createPage(cdp, 1440, 900);
  try {
    await setTheme(page, 'dark');

    // f6ee：深色下的卡片与缩略图
    await switchThread(page, THREAD_IMAGE_CARDS);
    await warmUpLazyImages(page, 'desktop-dark f6ee');
    await waitImages(page, '.md-img-card img', 4, 'desktop-dark f6ee 图片卡片');
    await focusFirstLocalImageCard(page);
    await assertNoOverflow(page, 'desktop-dark f6ee');
    await page.screenshot('desktop-dark-f6ee.png');
    pass('desktop-dark: f6ee 卡片与缩略图加载 / 零横向溢出');

    // 4d09：透明 SVG 卡片在暗色下需要浅色衬底
    await switchThread(page, THREAD_TRANSPARENT_SVG);
    await warmUpLazyImages(page, 'desktop-dark 4d09');
    await waitImages(page, '.md-img-card img', 5, 'desktop-dark 4d09 图片');
    const svgBacking = await page.evaluate(`(() => {
      const cards = [...document.querySelectorAll('.md-img-card')];
      const hit = cards.find((card) => {
        const img = card.querySelector('img');
        return img && /svg/i.test(img.currentSrc || img.src || '');
      });
      if (!hit) return { found: false, reason: 'no-svg-card' };
      const candidates = [hit.querySelector('.md-img-wrap'), hit.querySelector('img'), hit].filter(Boolean);
      for (const el of candidates) {
        const style = getComputedStyle(el);
        const match = style.backgroundColor.match(/rgba?\\(([^)]+)\\)/);
        if (!match) continue;
        const parts = match[1].split(',').map((value) => parseFloat(value.trim()));
        const r = parts[0] || 0;
        const g = parts[1] || 0;
        const b = parts[2] || 0;
        const a = parts.length > 3 ? parts[3] : 1;
        const brightness = 0.299 * r + 0.587 * g + 0.114 * b;
        if (a > 0.05) return { found: true, background: style.backgroundColor, alpha: a, brightness };
      }
      return { found: false, reason: 'no-opaque-background' };
    })()`);
    assert.equal(svgBacking.found, true, '暗色模式透明 SVG 卡片缺少浅色衬底: ' + JSON.stringify(svgBacking));
    assert.ok(svgBacking.brightness >= 90, '暗色模式 SVG 衬底不是浅色: ' + JSON.stringify(svgBacking));
    // 截图前把透明 SVG 卡片滚到视口中央，便于肉眼核对浅色衬底
    await page.evaluate(`(() => {
      const cards = [...document.querySelectorAll('.md-img-card')];
      const hit = cards.find((card) => {
        const img = card.querySelector('img');
        return img && /svg/i.test(img.currentSrc || img.src || '');
      });
      if (hit) hit.scrollIntoView({ block: 'center' });
    })()`);
    await pause(300);
    await assertNoOverflow(page, 'desktop-dark 4d09');
    await page.screenshot('desktop-dark-4d09.png');
    pass('desktop-dark: 4d09 透明 SVG 浅色衬底 / 零横向溢出');

    // APP_ROOT/backups 缩略图回归
    await verifyBackupsThread(page, 'desktop-dark', 'verify-00f1-desktop-dark.png');
    await verifyOwnRowThread(page, 'desktop-dark', 'ownrow-desktop-dark.png');
  } finally {
    await disposePage(cdp, browserContextId);
  }
}

// ===== 场景三 / 四：iPad 横竖屏 =====
async function runIpad(cdp, width, height, label, shotName) {
  const { page, browserContextId } = await createPage(cdp, width, height);
  try {
    await setTheme(page, 'light');
    await switchThread(page, THREAD_IMAGE_CARDS);
    await warmUpLazyImages(page, label + ' f6ee');
    await waitImages(page, '.md-img-card img', 4, label + ' f6ee 缩略图');
    await focusFirstLocalImageCard(page);
    await assertNoOverflow(page, label + ' f6ee');
    await page.screenshot(shotName);
    pass(label + ': f6ee 缩略图加载 / 零横向溢出');

    // APP_ROOT/backups 缩略图回归，横竖屏分别保存对应截图
    const backupsShotName = label === 'ipad-landscape'
      ? 'verify-00f1-ipad-landscape.png'
      : 'verify-00f1-ipad-portrait.png';
    await verifyBackupsThread(page, label, backupsShotName);
    await verifyOwnRowThread(
      page,
      label,
      label === 'ipad-landscape' ? 'ownrow-ipad-landscape.png' : 'ownrow-ipad-portrait.png'
    );
  } finally {
    await disposePage(cdp, browserContextId);
  }
}

// ===== 场景五：手机 390x844 =====
async function runMobile(cdp) {
  const { page, browserContextId } = await createPage(cdp, 390, 844);
  try {
    await setTheme(page, 'light');
    await switchThread(page, THREAD_IMAGE_CARDS);
    await closeSidebarIfOpen(page);
    await warmUpLazyImages(page, 'mobile f6ee');
    await waitImages(page, '.md-img-card img', 4, 'mobile f6ee 缩略图');
    await focusFirstLocalImageCard(page);
    await assertNoOverflow(page, 'mobile f6ee');

    // 移动端输入框字号需 >= 16px，避免 iOS 聚焦自动放大
    const fontSize = await page.evaluate(`(() => {
      const el = document.querySelector('#promptInput');
      if (!el) return null;
      return parseFloat(getComputedStyle(el).fontSize);
    })()`);
    assert.ok(fontSize !== null, '未找到 #promptInput');
    assert.ok(fontSize >= 16, '#promptInput 字号应 >= 16px，实际 ' + fontSize);
    await page.screenshot('mobile-f6ee.png');
    pass('mobile-390: f6ee 缩略图 / 零横向溢出 / 输入框字号 >= 16px');

    // 移动端灯箱顶栏几何（含「加载原图」共 5 个按钮）
    await page.evaluate(OPEN_LIGHTBOX_BY_LOCAL_ORIG_THUMB);
    await page.waitFor(LIGHTBOX_OPEN_READY, '移动端灯箱打开');
    await page.waitFor(`(() => {
      const btn = document.querySelector('#imgLbOrig');
      if (!btn) return false;
      const rect = btn.getBoundingClientRect();
      return btn.hidden === false && rect.width > 0 && rect.height > 0 && getComputedStyle(btn).display !== 'none';
    })()`, '移动端「加载原图」按钮可见', 15000);
    const topbar = await page.evaluate(LIGHTBOX_TOPBAR_METRICS);
    assert.ok(topbar.count >= 5, '移动端灯箱顶栏可见按钮应至少 5 个，实际 ' + topbar.count);
    assert.equal(topbar.overflow.length, 0, '移动端灯箱顶栏按钮超出视口: ' + JSON.stringify(topbar.overflow));
    assert.equal(topbar.overlaps.length, 0, '移动端灯箱顶栏按钮互相重叠: ' + JSON.stringify(topbar.overlaps));
    const origRect = await page.evaluate(`(() => {
      const btn = document.querySelector('#imgLbOrig');
      const rect = btn.getBoundingClientRect();
      return { left: rect.left, right: rect.right, innerWidth: window.innerWidth };
    })()`);
    assert.ok(
      origRect.left >= -0.5 && origRect.right <= origRect.innerWidth + 0.5,
      '移动端 #imgLbOrig 超出视口: ' + JSON.stringify(origRect)
    );
    await page.screenshot('mobile-lightbox.png');
    pass('mobile-390: 灯箱 5 个顶栏按钮（含加载原图）均在视口内且互不重叠');

    await page.evaluate(`document.querySelector('#imgLbClose').click()`);
    await page.waitFor(`document.querySelector('#imageOverlay').hidden === true`, '移动端灯箱关闭');
    pass('mobile-390: 灯箱关闭');

    // 关闭移动端灯箱后回归 APP_ROOT/backups 内联缩略图
    await verifyBackupsThread(page, 'mobile-390', 'verify-00f1-mobile-390.png');
    await verifyOwnRowThread(page, 'mobile-390', 'ownrow-mobile-390.png');
  } finally {
    await disposePage(cdp, browserContextId);
  }
}

// ===== 主流程 =====
async function main() {
  if (!fs.existsSync(CHROMIUM_BIN)) {
    throw new Error('未找到 Chromium 可执行文件: ' + CHROMIUM_BIN + '（可通过 CHROMIUM_BIN 指定）');
  }
  fs.mkdirSync(SHOT_DIR, { recursive: true });

  const { proc, profile } = await launchBrowser();
  const cdp = createCdp(proc);
  let version = {};

  try {
    // 支持逗号分隔的视口列表，未设置时按顺序运行全部视口
    const vpSet = new Set((process.env.ONLY_VIEWPORT || '').split(',').map((s) => s.trim()).filter(Boolean));
    const shouldRun = (k) => !vpSet.size || vpSet.has(k);
    version = await cdp.send('Browser.getVersion');
    if (shouldRun('desktop-light')) await runDesktopLight(cdp);
    if (shouldRun('desktop-dark')) await runDesktopDark(cdp);
    if (shouldRun('ipad-landscape')) {
      await runIpad(cdp, 1024, 768, 'ipad-landscape', 'ipad-land-f6ee.png');
    }
    if (shouldRun('ipad-portrait')) {
      await runIpad(cdp, 820, 1180, 'ipad-portrait', 'ipad-port-f6ee.png');
    }
    if (shouldRun('mobile')) await runMobile(cdp);

    const summary = {
      ok: true,
      chromium: version.product || CHROMIUM_BIN,
      baseUrl: BASE_URL,
      shotDir: SHOT_DIR,
      screenshots: shots,
      totalChecks: checks.length,
      passed: checks.filter((item) => item.status === 'pass').length,
      skipped: checks.filter((item) => item.status === 'skip').length,
      checks,
      finishedAt: new Date().toISOString(),
    };
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    // 先请求浏览器优雅退出，最多等 2 秒，再兜底强杀
    try {
      await Promise.race([
        cdp.send('Browser.close').catch(() => {}),
        pause(2000),
      ]);
    } catch (err) {
      // 忽略关闭阶段异常
    }
    try {
      proc.kill('SIGKILL');
    } catch (err) {
      // 进程可能已退出
    }
    if (proc.exitCode === null) {
      await Promise.race([
        once(proc, 'exit').catch(() => {}),
        pause(2000),
      ]);
    }
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
      console.error('[清理] 临时 profile 已删除: ' + profile);
    } catch (err) {
      console.error('[清理] 删除临时 profile 失败: ' + err.message);
    }
  }
}

main().catch((err) => {
  console.error('[FAIL] ' + (err && err.stack ? err.stack : String(err)));
  console.log(JSON.stringify({
    ok: false,
    error: err && err.message ? err.message : String(err),
    screenshots: shots,
    checks,
  }, null, 2));
  process.exitCode = 1;
});
