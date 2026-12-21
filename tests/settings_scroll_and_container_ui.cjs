'use strict';
// P1-4 / P2-7 / P2-9a：设置页滚动收口、图标按钮反馈与 @container 容器查询泛化守卫。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const settings40 = read('static/src/40_settings_history.js');
const settings41 = read('static/src/41_settings_v2.js');
const css = read('static/app.css');

// 1. 两个设置模块通过 node --check 语法检查。
for (const rel of ['static/src/40_settings_history.js', 'static/src/41_settings_v2.js']) {
  const res = spawnSync(process.execPath, ['--check', path.join(root, rel)], { encoding: 'utf8' });
  assert.equal(res.status, 0, `${rel} 语法检查失败：${res.stderr || res.stdout}`);
}

// 2. 原生 scrollIntoView 全部收口到 scrollChildIntoContainer(null, el, opts)，原生调用只保留带 typeof 守卫的降级分支。
function assertScrollWrapped(source, name, minCalls) {
  const lines = source.split('\n');
  const callCount = (source.match(/scrollChildIntoContainer\s*\(\s*null\s*,/g) || []).length;
  assert.ok(callCount >= minCalls, `${name} 应有至少 ${minCalls} 处 scrollChildIntoContainer(null, el, ...)，实际 ${callCount}`);
  let nativeSites = 0;
  lines.forEach((line, idx) => {
    if (!/\.scrollIntoView\s*(?:\?\.)?\s*\(/.test(line)) return;
    nativeSites++;
    const context = lines.slice(Math.max(0, idx - 8), idx + 1).join('\n');
    assert.match(
      context,
      /typeof\s+scrollChildIntoContainer\s*===\s*['"]function['"]/,
      `${name}:${idx + 1} 原生 scrollIntoView 缺少 scrollChildIntoContainer 可用性守卫`
    );
    assert.match(
      context,
      /scrollChildIntoContainer\s*\(/,
      `${name}:${idx + 1} 原生 scrollIntoView 未作为 scrollChildIntoContainer 的降级分支`
    );
  });
  assert.ok(nativeSites >= minCalls, `${name} 原生 scrollIntoView 降级点数量异常：${nativeSites}`);
}
assertScrollWrapped(settings40, '40_settings_history.js', 3);
assertScrollWrapped(settings41, '41_settings_v2.js', 4);
assert.match(settings40, /scrollChildIntoContainer\(null,block,\{block:'nearest'\}\)/, '40_settings_history.js 推送区块刷新未走容器内滚动');
assert.match(settings40, /scrollChildIntoContainer\(null,region,\{block:'start'\}\)/, '40_settings_history.js 独立 API 分区跳转未走容器内滚动');
assert.match(settings40, /scrollChildIntoContainer\(null,form,\{block:'nearest'\}\)/, '40_settings_history.js 账号编辑表单未走容器内滚动');
assert.match(settings41, /scrollChildIntoContainer\(null, active, \{ block: 'nearest' \}\)/, '41_settings_v2.js 搜索高亮未走容器内滚动');
assert.match(settings41, /scrollChildIntoContainer\(null, target, \{ block: 'center' \}\)/, '41_settings_v2.js 锚点定位未走容器内滚动');
assert.match(settings41, /scrollChildIntoContainer\(null, block, \{ block: 'start' \}\)/, '41_settings_v2.js IM 通道定位未走容器内滚动');

// 3. 41_settings_v2.js 异步图标/操作按钮接入 window.IconButtonFeedback（带 typeof 防御与降级）。
assert.match(
  settings41,
  /typeof\s+window\s*!==\s*['"]undefined['"]\s*&&\s*window\.IconButtonFeedback\s*&&\s*typeof\s+window\.IconButtonFeedback\.setBusy\s*===\s*['"]function['"]/,
  '41_settings_v2.js 缺少 window.IconButtonFeedback 的 typeof 防御读取'
);
assert.match(settings41, /function v2IconFeedbackApi\(\)/, '缺少 v2IconFeedbackApi 兼容读取函数');
assert.match(settings41, /function v2IsFixedIconButton\(button\)/, '缺少纯图标按钮判定，无法避免固定宽态折行抖动');
assert.match(settings41, /function v2LockButtonWidth\(button\)/, '缺少文字按钮宽度锁定，状态切换可能折行抖动');
assert.match(settings41, /feedback\.setBusy\(button, \{ busyTitle: title \}\)/, '未调用 IconButtonFeedback.setBusy');
assert.match(settings41, /feedback\.setDone\(button, \{ doneTitle: title, duration: 1200 \}\)/, '未调用 IconButtonFeedback.setDone');
assert.match(settings41, /feedback\.setError\(button, \{ errorTitle: title \}\)/, '未调用 IconButtonFeedback.setError');
assert.match(settings41, /v2FeedbackBusy\(button, '测速中…'\)/, '连通性检测按钮未接入忙碌反馈');
assert.match(settings41, /v2FeedbackBusy\(button, '删除中…'\)/, 'V2 删除操作按钮未接入忙碌反馈');
assert.match(settings41, /v2FeedbackBusy\(button, '保存中…'\)/, 'V2 保存操作按钮未接入忙碌反馈');
assert.doesNotMatch(settings41, /button\.textContent = '测速中…'/, '测速按钮仍直接改写文字，会引发宽度抖动');

// 4. app.css 花括号配平与 transition: all 禁令。
let braceDepth = 0;
for (const ch of css.match(/[{}]/g) || []) {
  braceDepth += ch === '{' ? 1 : -1;
  assert.ok(braceDepth >= 0, 'app.css 花括号嵌套异常');
}
assert.equal(braceDepth, 0, 'app.css 花括号未配平');
assert.doesNotMatch(css, /transition\s*:\s*all\b/i, 'app.css 禁止使用 transition: all');

// 5. 高风险卡片/气泡容器改用 overflow-x: clip，保留 min-width: 0 / max-width: 100% 防横向撑穿。
function blocksWith(source, selector) {
  const blocks = [];
  let idx = 0;
  while ((idx = source.indexOf(selector, idx)) !== -1) {
    const open = source.indexOf('{', idx);
    if (open === -1) break;
    const close = source.indexOf('}', open);
    if (close === -1) break;
    blocks.push(source.slice(open + 1, close));
    idx = close + 1;
  }
  return blocks;
}
function blockAfter(source, marker) {
  const idx = source.indexOf(marker);
  if (idx === -1) return null;
  const open = source.indexOf('{', idx);
  if (open === -1) return null;
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  return null;
}
for (const selector of [
  '.settings-main-col .setting-card',
  '.settings-main-col .setting-row-card',
  '.sheet-panel.is-settings.is-settings-v2 .v2-scope-popover'
]) {
  const blocks = blocksWith(css, selector);
  assert.ok(
    blocks.some(body => /overflow-x\s*:\s*clip/.test(body)),
    `${selector} 未改用 overflow-x: clip`
  );
  assert.ok(
    blocks.some(body => /min-width\s*:\s*0/.test(body) && /max-width\s*:\s*100%/.test(body)),
    `${selector} 缺少 min-width: 0 / max-width: 100% 防溢出约束`
  );
}

// 6. @container 容器查询泛化到多对话看板 / 文件预览 / 设置主区 / 用量详情区。
const containerContracts = [
  {
    declSelector: '#multiChatBoard .mcb-card',
    query: '@container mcb-card (max-width: 460px)',
    inside: ['#multiChatBoard .mcb-head', '#multiChatBoard .mcb-title', 'flex-wrap: wrap']
  },
  {
    declSelector: '#sheetBody .preview-right',
    query: '@container preview-pane (max-width: 520px)',
    inside: ['#sheetBody .pv-meta-bar', '#sheetBody .pv-meta-badges', 'flex-wrap: wrap']
  },
  {
    declSelector: '.settings-main-col',
    query: '@container settings-main (max-width: 540px)',
    inside: ['.settings-main-col .setting-row-card .setting-choice', 'grid-template-columns: minmax(0, 1fr)', '.v2-entity-card']
  },
  {
    declSelector: '.usage-detail-pane',
    query: '@container usage-detail (max-width: 540px)',
    inside: ['.usage-detail-pane .usage-detail-head', '.usage-detail-pane .usage-hero-grid', 'grid-template-columns: minmax(0, 1fr)']
  }
];
for (const contract of containerContracts) {
  const declBlocks = blocksWith(css, contract.declSelector);
  assert.ok(
    declBlocks.some(body => /container-type\s*:\s*inline-size/.test(body)),
    `${contract.declSelector} 缺少 container-type: inline-size`
  );
  const queryBody = blockAfter(css, contract.query);
  assert.ok(queryBody, `app.css 缺少容器查询块：${contract.query}`);
  for (const needle of contract.inside) {
    assert.ok(queryBody.includes(needle), `${contract.query} 缺少窄容器规则片段：${needle}`);
  }
}

// 7. 新增容器查询区块严守前端红线：无 :hover、无 transition: all。
const addedSection = css.slice(css.indexOf('/* ===== 容器查询泛化'));
assert.ok(addedSection.length > 0, '未找到新增容器查询区块');
assert.doesNotMatch(addedSection, /:hover\b/, '新增容器查询区块禁止裸 :hover（须包在 @media (hover: hover) and (pointer: fine)）');
assert.doesNotMatch(addedSection, /transition\s*:\s*all\b/i, '新增容器查询区块禁止 transition: all');

// 8. 主题色板守卫脚本通过。
const lint = spawnSync(process.execPath, [path.join(root, 'scripts/lint_css.mjs')], { encoding: 'utf8' });
assert.equal(lint.status, 0, `lint_css.mjs 失败：${lint.stderr || lint.stdout}`);

console.log('settings_scroll_and_container_ui: all assertions passed');
