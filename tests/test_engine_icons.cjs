'use strict';
// 引擎图标契约：42 个手绘图标唯一且侧栏配色不被 CSS 覆盖；ACP/CLI 别名与常见尾缀准确命中，
// 未收录的未来引擎使用对称几何外框的确定性安全徽标。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'static/app.js'), 'utf8');
const configPy = fs.readFileSync(path.join(root, 'modules/config.py'), 'utf8');
const cliPy = fs.readFileSync(path.join(root, 'modules/cli_discovery.py'), 'utf8');

// 从后端 config.py 解析 ENGINE_SPECS 字面量与循环追加的 pi / openclaw。
const specsStart = configPy.indexOf('ENGINE_SPECS:');
const loopStart = configPy.indexOf('\nfor _id, _name', specsStart);
assert.ok(specsStart >= 0 && loopStart > specsStart, 'config.py 中未找到 ENGINE_SPECS 定义');
const specsBlock = configPy.slice(specsStart, loopStart);
const engines = [...specsBlock.matchAll(/^    "([a-z_]+)": \{/gm)].map(m => m[1]);
const loopBlock = configPy.slice(loopStart, loopStart + 600);
for (const m of loopBlock.matchAll(/\('([a-z_]+)',\s*'/g)) engines.push(m[1]);
const coreEngines = ['agy', 'codex', 'claude', 'kimi', 'glm', 'muse', 'workbuddy', 'workbuddy_intl', 'droid', 'deepseek', 'pi', 'openclaw'];
const protectedCore = ['agy', 'codex', 'claude', 'kimi', 'glm', 'muse', 'workbuddy', 'workbuddy_intl', 'droid'];
const styledCore = ['deepseek', 'pi', 'openclaw'];
assert.deepEqual([...engines].sort(), [...coreEngines].sort(), '12 个核心引擎集合应保持稳定');

// 从 CLI_CATALOG 定义提取全部目录引擎，避免手写列表与后端目录漂移。
const cliStart = cliPy.indexOf('CLI_CATALOG:');
const cliEnd = cliPy.indexOf('\n# 公网主流', cliStart);
assert.ok(cliStart >= 0 && cliEnd > cliStart, 'cli_discovery.py 中未找到 CLI_CATALOG 定义');
const cliBlock = cliPy.slice(cliStart, cliEnd);
const catalogEngines = [...cliBlock.matchAll(/_c\("([^"]+)"/g)].map(m => m[1]);
assert.equal(catalogEngines.length, 26, 'CLI_CATALOG 应包含 26 个引擎');
assert.ok(catalogEngines.includes('qoder'), 'CLI_CATALOG 应包含 qoder');

const commonEngines = ['devin', 'grok', 'minimax', 'gitlab-duo', 'junie', 'kilo', 'trae', 'windsurf', 'roo', 'continue', 'cody', 'amazonq', 'zed', 'crush', 'ollama'];
const allDedicated = [...new Set([...engines, ...catalogEngines, 'builtin_agent', ...commonEngines])];
assert.equal(allDedicated.length, 42, '手绘图标总数应为 12 核心 + 14 目录 + 内置 Agent + 15 常见 CLI');

// 从构建产物中提取 ICONS、引擎白名单、别名及全部徽标辅助函数，确保覆盖实际产物。
const iconsStart = app.indexOf('const ICONS = {');
const iconsEnd = app.indexOf('};', iconsStart);
assert.ok(iconsStart >= 0 && iconsEnd > iconsStart, 'static/app.js 中未找到 ICONS 字典');
const iconsSrc = app.slice(iconsStart, iconsEnd + 2);
const helpersStart = app.indexOf('const ENGINE_ICONS = Object.freeze({');
const helpersEnd = app.indexOf('function fmtTokens(', helpersStart);
assert.ok(helpersStart >= 0 && helpersEnd > helpersStart, 'static/app.js 中未找到引擎徽标生成器');
const helpersSrc = app.slice(helpersStart, helpersEnd);
const sandbox = {};
vm.runInNewContext(`${iconsSrc}\n${helpersSrc}\nObject.assign(__out, { ICONS, ENGINE_ICONS, ENGINE_ICON_ALIASES, iconForEngine });`, { __out: sandbox });
const { ICONS, ENGINE_ICONS, ENGINE_ICON_ALIASES, iconForEngine } = sandbox;

function assertInlineStrokeStyle(svg, label) {
  const rootTag = /^<svg\b[^>]*>/.exec(svg)?.[0] || '';
  const color = /\bstroke="(#[0-9a-f]{6})"/i.exec(rootTag)?.[1];
  const width = /\bstroke-width="([0-9.]+)"/.exec(rootTag)?.[1];
  assert.ok(color && width, `${label} 根节点应声明描边颜色和线宽`);
  // .pc-row-ic svg 的 CSS stroke:currentColor 会覆盖表现属性；根节点内联样式才能赢得层叠。
  const inlineStyle = new RegExp(`style="stroke:${color};stroke-width:${width}"`);
  assert.match(rootTag, inlineStyle, `${label} 根节点必须内联描边样式，防止侧栏 CSS 把专属配色覆盖为 currentColor`);
  const geometry = svg.slice(rootTag.length);
  assert.match(geometry, /<(rect|circle|path|polygon|polyline)\b/, `${label} 应有继承根节点内联描边的几何外框`);
}

function assertSvgContract(svg, label) {
  assert.equal(typeof svg, 'string', `${label} 图标应为字符串`);
  assert.match(svg, /^<svg[\s>]/, `${label} 应返回 SVG 图标`);
  assert.match(svg, /viewBox="0 0 24 24"/, `${label} 应使用 24x24 viewBox`);
  assert.match(svg, /fill="none"/, `${label} 应显式设置 fill="none"`);
  assert.match(svg, /stroke-linecap="round"/, `${label} 应设置圆角线帽`);
  assert.match(svg, /stroke-linejoin="round"/, `${label} 应设置圆角线接`);
  assert.match(svg, /aria-hidden="true"/, `${label} 应设置 aria-hidden`);
  assertInlineStrokeStyle(svg, label);
}

const seen = new Map();
for (const eid of allDedicated) {
  assert.ok(ICONS[eid], `${eid} 应在 ICONS 字典中有独立专属条目`);
  assert.equal(ENGINE_ICONS[eid], ICONS[eid], `${eid} 应在独立引擎白名单中注册`);
  const svg = iconForEngine(eid);
  assert.equal(typeof svg, 'string', `${eid} 图标应为字符串`);
  assert.match(svg, /^<svg[\s>]/, `${eid} 应返回 SVG 图标`);
  assert.match(svg, /viewBox="0 0 24 24"/, `${eid} 应使用 24x24 viewBox`);
  if (!protectedCore.includes(eid)) {
    assertSvgContract(svg, eid);
    assert.match(svg, /stroke="#[0-9a-f]{6}"/i, `${eid} 专属图标应使用高对比描边配色`);
  }
  assert.equal(svg, ICONS[eid], `${eid} 应返回其独立专属图标`);
  assert.notEqual(svg, ICONS.custom, `${eid} 不应落入静态 custom 图标`);
  assert.ok(!seen.has(svg), `${eid} 图标与 ${seen.get(eid)} 重复`);
  seen.set(svg, eid);
}

// 9 个受保护核心图标不得新增内联样式或改动既有配色、路径。
for (const eid of protectedCore) assert.doesNotMatch(ICONS[eid], /\bstyle="/, `${eid} 不得改动`);
assert.match(ICONS.agy, /fill="#3b82f6" stroke="none"/i);
assert.match(ICONS.codex, /stroke="#10b981"/i);
assert.match(ICONS.claude, /stroke="#d97757"/i);
assert.match(ICONS.kimi, /stroke="#6366f1"/i);
assert.match(ICONS.glm, /stroke="#2563eb"/i);
assert.match(ICONS.muse, /stroke="#8b5cf6"/i);
assert.match(ICONS.workbuddy, /stroke="#06b6d4"/i);
assert.match(ICONS.droid, /stroke="#ef792f"/i);

// deepseek/pi/openclaw 只追加与原属性完全一致的内联描边，路径与颜色保持不变。
assert.match(ICONS.deepseek, /stroke="#4d6bfe" stroke-width="1\.9" style="stroke:#4d6bfe;stroke-width:1\.9"/i);
assert.match(ICONS.deepseek, /d="M12 2\.6 20 7\.2v9\.6L12 21\.4 4 16\.8V7\.2z"/, 'deepseek 原路径应保持');
assert.match(ICONS.pi, /stroke="#d97706" stroke-width="2\.15" style="stroke:#d97706;stroke-width:2\.15"/i);
assert.match(ICONS.pi, /d="M5 7h14"/, 'pi 原路径应保持');
assert.match(ICONS.openclaw, /stroke="#e11d48" stroke-width="2" style="stroke:#e11d48;stroke-width:2"/i);
assert.match(ICONS.openclaw, /d="M6\.2 5c1\.7 2\.3 2\.6 4\.9 2\.7 7\.8"/, 'openclaw 原路径应保持');
for (const eid of styledCore) assertInlineStrokeStyle(ICONS[eid], eid);

// 所有手绘图标均支持命名空间前缀、大小写/空白规范化及连字符/下划线别名。
for (const eid of allDedicated) {
  assert.equal(iconForEngine(`  EXT:${eid.toUpperCase()}  `), ICONS[eid], `${eid} 应支持 ext: 前缀`);
  assert.equal(iconForEngine(`acp:${eid}`), ICONS[eid], `${eid} 应支持 acp: 前缀`);
  assert.equal(iconForEngine(eid.replace(/_/g, '-')), ICONS[eid], `${eid} 应支持连字符别名`);
  assert.equal(iconForEngine(eid.replace(/-/g, '_')), ICONS[eid], `${eid} 应支持下划线别名`);
}

// ACP Registry 与行业常见别名必须完整覆盖，且能命中对应品牌图标。
const expectedAliases = {
  'amp-acp': 'amp',
  'antigravity-acp': 'agy', antigravity: 'agy',
  'claude-acp': 'claude', 'claude-code': 'claude',
  'codex-acp': 'codex',
  'codebuddy-code': 'workbuddy', codebuddy: 'workbuddy',
  cursor: 'cursor-agent',
  'factory-droid': 'droid',
  'github-copilot-cli': 'copilot', 'github-copilot': 'copilot',
  'glm-acp-agent': 'glm',
  'grok-build': 'grok',
  'kimi-code': 'kimi',
  kilocode: 'kilo', 'kilo-code': 'kilo',
  'minimax-code': 'minimax',
  'mistral-vibe': 'vibe',
  'muse-code': 'muse',
  'opencode-v2': 'opencode',
  'pi-acp': 'pi',
  'q-cli': 'amazonq', 'amazon-q': 'amazonq',
  qodercli: 'qoder', 'qoder-cli': 'qoder',
  'qwen-code': 'qwen',
  'roo-code': 'roo',
  codeium: 'windsurf',
  'zed-agent': 'zed'
};
assert.equal(Object.keys(expectedAliases).length, 30, '别名表应覆盖 30 个常见命名');
assert.deepEqual(Object.keys(ENGINE_ICON_ALIASES).sort(), Object.keys(expectedAliases).sort(), '别名表应与 ACP/CLI 命名清单一致');
for (const [alias, target] of Object.entries(expectedAliases)) {
  assert.equal(ENGINE_ICON_ALIASES[alias], target, `${alias} 应映射到 ${target}`);
  for (const input of [alias, `ext:${alias}`, `acp:${alias}`, alias.replace(/-/g, '_'), `  EXT:${alias.toUpperCase()}  `]) {
    assert.equal(iconForEngine(input), ICONS[target], `${input} 应命中 ${target} 品牌图标`);
  }
}
for (const input of ['ext:qwen-code', 'acp:github-copilot-cli', 'ext:cursor', 'ext:grok-build', 'ext:minimax-code', 'ext:qodercli']) {
  assert.equal(iconForEngine(input), iconForEngine(expectedAliases[input.replace(/^(?:ext|acp):/, '')]), `${input} 别名应准确命中`);
}

// 常见尾缀支持逐级剥离，例如 acp-cli 组合尾缀。
for (const [input, target] of Object.entries({
  'kiro-cli': 'kiro', 'vibe-acp': 'vibe', 'ollama-cli': 'ollama', 'devin-agent': 'devin',
  'amazonq-code': 'amazonq', 'qwen-acp-cli': 'qwen', 'zed-acp-agent-code': 'zed',
  'minimax-cli-agent-acp': 'minimax', 'grok-cli': 'grok'
})) {
  assert.equal(iconForEngine(input), ICONS[target], `${input} 应剥离尾缀命中 ${target}`);
}

assert.match(ICONS.qoder, /stroke="#059669"/i, 'qoder 应使用青绿色专属图标');
assert.match(ICONS.qoder, /style="stroke:#059669;stroke-width:2"/i, 'qoder 内联样式应在侧栏 currentColor 规则下保持翠绿色');
assertInlineStrokeStyle(iconForEngine('ext:qoder'), 'ext:qoder');
assert.match(ICONS.qoder, /<circle[^>]*r="7"/, 'qoder 应包含几何 Q 环');
assert.match(ICONS.qoder, /5\.4 5\.4/, 'qoder 应包含斜尾造型');
assert.equal(iconForEngine('qoder'), ICONS.qoder);
assert.equal(iconForEngine('ext:qoder'), iconForEngine('qoder'), 'ext:qoder 必须与 qoder 命中完全相同的专属图标');
assert.notEqual(iconForEngine('ext:qoder'), ICONS.custom, 'ext:qoder 不得落入默认图标');

// 未收录未来引擎、虚构引擎及自定义渠道均获得稳定且不与任何手绘图标撞脸的专属徽标。
const futureEngines = ['ext:nova-ai', 'acp:stakpak', 'bob', 'vtcode', 'spark_ai', 'new_cli', 'custom_my_provider'];
const futureIcons = new Map();
const handDrawnIcons = Object.values(ENGINE_ICONS);
for (const eid of futureEngines) {
  const svg = iconForEngine(eid);
  assertSvgContract(svg, eid);
  assert.notEqual(svg, ICONS.custom, `${eid} 不应回退为静态 custom 图标`);
  assert.notEqual(svg, ICONS.agy, `${eid} 不应回退为 AGY 图标`);
  assert.ok(!handDrawnIcons.includes(svg), `${eid} 不应与任何手绘引擎图标相同`);
  assert.match(svg, /stroke="#[0-9a-f]{6}"[^>]*stroke-width="1\.9"/i, `${eid} 应有专属配色和几何外框`);
  assert.match(svg, /stroke="none"/i, `${eid} 的文字必须显式清除描边`);
  assert.match(svg, /dominant-baseline="central"/i, `${eid} 的文字应垂直居中`);
  assert.equal(svg, iconForEngine(`EXT:${eid.toUpperCase()}`), `${eid} 的命名空间/大小写变体应确定性一致`);
  assert.equal(svg, iconForEngine(eid), `${eid} 重复调用应确定性一致`);
  assert.ok(![...futureIcons.values()].includes(svg), `${eid} 不应与其他未知引擎撞脸`);
  futureIcons.set(eid, svg);
}
const initialsOf = svg => /<text[^>]*>([^<]+)<\/text>/.exec(svg)?.[1];
assert.equal(initialsOf(iconForEngine('bob')), 'B');
assert.equal(initialsOf(iconForEngine('ext:nova-ai')), 'NA');
assert.equal(initialsOf(iconForEngine('my_bot')), 'MB');
assert.equal(initialsOf(iconForEngine('vtcode')), 'V');
assert.equal(initialsOf(iconForEngine('acp:stakpak')), 'S');

// 四种动态外框都必须实际覆盖，并验证几何居中、闭合且不会挤占中心文字。
const frameMarkers = [
  '<rect x="3.5" y="3.5" width="17" height="17" rx="4"/>',
  '<circle cx="12" cy="12" r="9"/>',
  '<path d="m12 2.8 8 4.6v9.2l-8 4.6-8-4.6V7.4z"/>',
  '<polygon points="8 3 16 3 21 8 21 16 16 21 8 21 3 16 3 8"/>'
];
const probesByFrame = new Map();
for (let i = 0; i < 256 && probesByFrame.size < frameMarkers.length; i++) {
  const id = `shape-probe-${i}`;
  const svg = iconForEngine(id);
  const frame = frameMarkers.findIndex(marker => svg.includes(marker));
  assert.ok(frame >= 0, `${id} 应使用四种对称外框之一`);
  if (!probesByFrame.has(frame)) probesByFrame.set(frame, { id, svg });
}
assert.deepEqual([...probesByFrame.keys()].sort(), [0, 1, 2, 3], '四种动态外框均应有样本');
for (const [frame, { id, svg }] of probesByFrame) {
  assertSvgContract(svg, id);
  if (frame === 0) {
    const values = /<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/.exec(svg).slice(1).map(Number);
    const [x, y, width, height] = values;
    assert.equal(x, y, `${id} 圆角矩形应居中`);
    assert.equal(width, height, `${id} 圆角矩形应保持正方形`);
  } else if (frame === 1) {
    assert.match(svg, /<circle cx="12" cy="12" r="9"\/>/, `${id} 圆形应居中`);
  } else if (frame === 2) {
    assert.match(svg, /d="m12 2\.8 8 4\.6v9\.2l-8 4\.6-8-4\.6V7\.4z"/, `${id} 六边形应闭合且中心对称`);
  } else {
    const points = /<polygon points="([^"]+)"/.exec(svg)[1].split(' ').map(Number);
    assert.equal(points.length, 16, `${id} 切角八边形应有 8 个顶点`);
    const vertices = Array.from({ length: 8 }, (_, i) => [points[i * 2], points[i * 2 + 1]]);
    for (let i = 0; i < 8; i++) {
      assert.equal(vertices[i][0] + vertices[(i + 4) % 8][0], 24, `${id} 八边形左右对称`);
      assert.equal(vertices[i][1] + vertices[(i + 4) % 8][1], 24, `${id} 八边形上下对称`);
    }
    assert.doesNotMatch(svg, /M8 3\.5h8/, `${id} 不得恢复遮挡文字的非对称外框`);
  }
  assert.match(svg, /<text x="12" y="12\.4"[^>]*text-anchor="middle"/, `${id} 文字应严格居中`);
}
assert.equal(iconForEngine('nova-cli-acp'), iconForEngine('nova-cli-acp'), '未知组合尾缀也应确定性生成');

// UI 图标名称不会被误当成引擎专属图标，而应获得独立动态徽标。
for (const uiName of ['plus', 'trash', 'bell']) {
  const svg = iconForEngine(uiName);
  assertSvgContract(svg, uiName);
  assert.notEqual(svg, ICONS[uiName], `${uiName} 是 UI 图标，不应作为引擎专属图标返回`);
}

// 恶意/异常 ID 不进入 SVG 文本，仅保留安全缩写，杜绝 XSS。
const maliciousIds = [
  '<script>alert(1)</script>',
  'ext:<img src=x onerror=alert(1)>',
  '"><svg onload="alert(1)',
  'foo&bar" autofocus="on',
  '中文引擎'
];
for (const eid of maliciousIds) {
  const svg = iconForEngine(eid);
  assertSvgContract(svg, eid);
  assert.doesNotMatch(svg, /<script|<img|<svg onload|autofocus|javascript:/i, `${eid} 不应注入 HTML`);
  assert.doesNotMatch(initialsOf(svg), /[<>&"]/, `${eid} 的徽标文字必须安全`);
  assert.match(initialsOf(svg), /^[A-Z0-9?]{1,2}$/, `${eid} 的缩写仅允许安全 ASCII 字符`);
  assert.equal(svg, iconForEngine(eid), `${eid} 异常输入也应确定性生成`);
}

// 仅空值、非字符串与空白字符串回退到中性 custom，且不抛异常。
for (const empty of ['', '   ', null, undefined, 0, 42, {}, []]) {
  const svg = iconForEngine(empty);
  assert.equal(svg, ICONS.custom, `${String(empty)} 应回退为 ICONS.custom`);
  assert.notEqual(svg, ICONS.agy, `${String(empty)} 不应回退为 AGY 四角星`);
}

console.log(`engine icons ok: ${allDedicated.length} hand-drawn, ${Object.keys(expectedAliases).length} aliases; ${futureEngines.length} dynamic badges, 4 symmetric frames`);
