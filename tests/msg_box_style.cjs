'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = name => fs.readFileSync(path.join(__dirname, '../static', name), 'utf8');
const html = read('index.html');
const css = read('app.css');

// 1. 静态入口保留既有版本并追加样式缓存参数
const cssLink = html.match(/\/static\/app\.css\?[^" ]+/)?.[0] || '';
assert.match(cssLink, /v=20261202-opt2/);
assert.match(cssLink, /&amp;msgbox=1(?:&amp;|$)/);

// 2. CSS 花括号闭合完整
assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length, 'app.css 花括号未配对');

// 3. 浅色与深色主题均定义了用户气泡与 AI 回答卡片的差异化变量
const marker = '/* 对话消息双侧差异化渲染：';
const idx = css.lastIndexOf(marker);
assert.ok(idx > 0, '缺少双侧差异化消息框样式区块');
const section = css.slice(idx);

for (const theme of ['light', 'dark']) {
  const re = new RegExp(`:root\\[data-theme="${theme}"\\]\\s*\\{([^}]*)\\}`);
  const block = section.match(re)?.[1] || '';
  assert.ok(block, `缺少 ${theme} 主题变量定义`);
  for (const token of ['--user-bubble-bg', '--user-bubble-border', '--asst-card-bg', '--asst-card-border', '--asst-card-rail']) {
    assert.ok(block.includes(token), `${theme} 主题缺少 ${token}`);
  }
}

// 4. 用户气泡与 AI 卡片采用不同轮廓、底面与边框，且保留导航目标高亮背景图
assert.match(section, /\.user-pill\s*\{[^}]*background:\s*var\(--user-bubble-bg\)[^}]*border-radius:\s*20px 20px 5px 20px/s);
assert.match(section, /\.turn-assistant\s*\{[^}]*background-color:\s*var\(--asst-card-bg\)[^}]*border-left:\s*3px solid var\(--asst-card-rail\)[^}]*border-radius:\s*6px 18px 18px 18px/s);
assert.match(section, /\.turn-assistant\s+\.asst-head\s*\{[^}]*border-bottom:\s*1px solid var\(--line\)/s);
assert.match(section, /\.turn-assistant\s+\.turn-actions:not\(:empty\)\s*\{[^}]*border-top:\s*1px solid var\(--line\)/s);
assert.match(section, /\.turn-assistant:has\(\.msg-error\)\s*\{[^}]*border-left-color:\s*var\(--err\)/s);
assert.match(section, /\.turn-assistant:has\(\.msg-interrupted\)\s*\{[^}]*border-left-color:\s*var\(--warn\)/s);

// 5. 侧边分支与移动端、低动效同步覆盖
assert.match(section, /\.branch-msg\s*\{[^}]*border-left:\s*3px solid var\(--asst-card-rail\)/s);
assert.match(section, /\.branch-msg\.is-user\s*\{[^}]*background:\s*var\(--user-bubble-bg\)/s);
assert.match(section, /@media\s*\(max-width:\s*640px\)/);
assert.match(section, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);

console.log('用户气泡与 AI 回答卡片双侧差异化渲染测试通过');
