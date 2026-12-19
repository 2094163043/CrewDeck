// 主题色板守卫：仅解析本项目原生 CSS，校验六组预设的语义变量与 WCAG 对比度。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const cssPath = fileURLToPath(new URL('../static/app.css', import.meta.url));
const css = readFileSync(cssPath, 'utf8');
const requiredVariables = [
  'bg', 'bg-side', 'surface', 'surface-soft', 'topbar-bg', 'meta-theme-color',
  'hover', 'active', 'line', 'line-strong', 'specular',
  'ink', 'ink-2', 'ink-3', 'orb-bg', 'orb-fg', 'user-bg',
  'accent', 'accent-soft', 'accent-ink', 'accent-ring',
  'ok', 'warn', 'err', 'meter', 'ambient',
  'island-shadow', 'card-shadow', 'sheet-shadow', 'menu-shadow',
  'code-bg', 'code-head-bg', 'code-border', 'code-ink', 'code-muted',
];
const contrastChecks = [
  ['ink', 'bg', 4.5, '正文/页面'],
  ['ink', 'surface', 4.5, '正文/卡片'],
  ['ink', 'bg-side', 4.5, '正文/侧栏'],
  ['ink-2', 'surface', 3.0, '次级文字/卡片'],
  ['ink-3', 'surface', 3.0, '辅助文字/卡片'],
  ['code-ink', 'code-bg', 4.5, '代码正文'],
  ['code-muted', 'code-bg', 3.0, '代码次级文字'],
  ['accent-ink', 'accent', 4.5, '强调底色文字'],
  ['orb-fg', 'orb-bg', 4.5, '主按钮文字'],
];

function parseAttributes(text) {
  const attrs = {};
  const pattern = /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]+))/g;
  let match;
  while ((match = pattern.exec(text))) attrs[match[1]] = (match[2] ?? match[3] ?? match[4]).trim();
  return attrs;
}

function parsePalettes(source) {
  const palettes = new Map();
  const blockPattern = /:root((?:\s*\[[^\]]+\])+)\s*\{([^}]*)\}/g;
  let match;
  while ((match = blockPattern.exec(source))) {
    const attrs = parseAttributes(match[1]);
    if (!attrs['data-theme']) continue;
    const theme = attrs['data-theme'];
    if (theme !== 'light' && theme !== 'dark') continue;
    const preset = attrs['data-theme-preset'] || 'default';
    const variables = {};
    for (const declaration of match[2].split(';')) {
      const colon = declaration.indexOf(':');
      if (colon <= 0) continue;
      const name = declaration.slice(0, colon).trim();
      if (name.startsWith('--')) variables[name.slice(2)] = declaration.slice(colon + 1).trim();
    }
    const key = `${preset}/${theme}`;
    // 后续同名根块只补充组件变量，绝不覆盖文件顶部的核心主题色板。
    palettes.set(key, {...variables, ...(palettes.get(key) || {})});
  }
  return palettes;
}

function channels(hex) {
  return [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255);
}
function luminance(hex) {
  const linear = channels(hex).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}
function contrast(first, second) {
  const a = luminance(first), b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const palettes = parsePalettes(css);
const expected = ['default', 'linear', 'paper'].flatMap(preset => [`${preset}/light`, `${preset}/dark`]);
const errors = [];
const summaries = [];
for (const key of expected) {
  const variables = palettes.get(key);
  if (!variables) {
    errors.push(`缺少主题色板：${key}`);
    continue;
  }
  for (const name of requiredVariables) {
    if (!variables[name]) errors.push(`${key} 缺少语义变量 --${name}`);
  }
  let minimum = Infinity;
  for (const [foreground, background, threshold, label] of contrastChecks) {
    const fg = variables[foreground], bg = variables[background];
    if (!/^#[0-9a-f]{6}$/i.test(fg || '') || !/^#[0-9a-f]{6}$/i.test(bg || '')) {
      errors.push(`${key} 的 ${label} 不是可计算的六位色值：--${foreground}=${fg || '缺失'} / --${background}=${bg || '缺失'}`);
      continue;
    }
    const ratio = contrast(fg, bg);
    minimum = Math.min(minimum, ratio);
    if (ratio + 1e-9 < threshold) {
      errors.push(`${key} ${label} 对比度 ${ratio.toFixed(2)} 低于 ${threshold.toFixed(1)}（--${foreground} on --${background}）`);
    }
  }
  if (Number.isFinite(minimum)) summaries.push(`${key}: 最小关键对比度 ${minimum.toFixed(2)}:1`);
}

// 字面量统计只报告、不阻断存量；核心回退由上面的六色板与必备语义变量守卫拦截。
const hexLiteralCount = (css.match(/#[0-9a-f]{6}\b/gi) || []).length;
const rgbaLiteralCount = (css.match(/rgba?\([^)]*\)/gi) || []).length;
const paletteVariableCount = [...palettes.values()].reduce((sum, variables) => sum + Object.keys(variables).length, 0);
console.log(`CSS 主题色板：${palettes.size}/6，语义变量：${paletteVariableCount}`);
for (const line of summaries) console.log(line);
console.log(`硬编码色值基线：六位十六进制 ${hexLiteralCount} 处，rgb/rgba ${rgbaLiteralCount} 处（仅统计，不阻断存量）`);
if (errors.length) {
  for (const error of errors) console.error(`[lint_css] ${error}`);
  process.exitCode = 1;
} else {
  console.log('[lint_css] 六组主题色板完整，关键前景/背景组合均通过 WCAG 对比度守卫。');
}
