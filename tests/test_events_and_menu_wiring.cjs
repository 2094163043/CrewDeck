'use strict';
// W3-F5 前端事件与菜单接线静态验收：
//   1) 两个接线文件语法合法（node --check）；
//   2) 禁用 backdrop-filter 与原生 <select>；
//   3) 90_events_init.js 末尾两格缩进 init(); 锚点必须精确出现 1 次；
//   4) 关键接线锚点完整：暂搁/取消暂搁菜单、粘贴大文本拦截、草稿暂存控件挂载、
//      侧栏取消暂搁点击、文件胶囊直达预览与目录/Shift 降级复制分支。
const fs = require('node:fs'), path = require('node:path'), { spawnSync } = require('node:child_process');
const rootDir = path.join(__dirname, '..');
const files = {
  state: path.join(rootDir, 'static/src/00_state_markdown.js'),
  events: path.join(rootDir, 'static/src/90_events_init.js'),
};
const src = { state: fs.readFileSync(files.state, 'utf8'), events: fs.readFileSync(files.events, 'utf8') };
const failures = [];
const check = (ok, label) => { console.log((ok ? 'PASS' : 'FAIL') + '  ' + label); if (!ok) failures.push(label); };
const has = (file, needle) => src[file].includes(needle);

// 1) 语法检查
for (const file of Object.values(files)) {
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  const base = path.basename(file);
  check(r.status === 0, base + ' 语法合法（node --check）' + (r.status === 0 ? '' : '：' + String(r.stderr).trim()));
}

// 2) 禁用项：backdrop-filter 与原生 <select>
for (const [key, file] of Object.entries(files)) {
  const base = path.basename(file);
  check(!/backdrop-filter/i.test(src[key]), base + ' 不含 backdrop-filter');
  check(!/<select[\s>]/i.test(src[key]), base + ' 不含原生 <select>');
}

// 3) 两格缩进 init(); 锚点精确出现 1 次（整行仅两格缩进，排除更深缩进的误配）
const initCount = (src.events.match(/^ {2}init\(\);\s*$/gm) || []).length;
check(initCount === 1, '90_events_init.js 两格缩进 init(); 精确出现 1 次（实际 ' + initCount + '）');

// 4) 关键接线锚点
check(has('state', 'snoozeThread'), '00_state_markdown.js 右键菜单接入 snoozeThread');
check(has('state', 'isThreadSnoozed') && has('state', 'data-snooze-mode') && has('state', "'clear'"),
  '00_state_markdown.js 暂搁（1h/tomorrow/indefinite）与取消暂搁双态菜单');
check(has('events', 'handleComposerPasteEnhancement'), '90_events_init.js 粘贴大文本拦截接入增强钩子');
check(has('events', 'syncComposerStashControls'), '90_events_init.js 草稿暂存控件挂载');
check(has('events', 'data-unsnooze-tid') && has('events', 'stopPropagation') && has('events', 'preventDefault'),
  '90_events_init.js 侧栏暂搁徽标点击取消（stopPropagation + preventDefault）');
check(has('events', 'openPreviewByPath'), '90_events_init.js 文件胶囊直达右侧单标签预览');
check(has('events', "contains('is-dir')") && has('events', 'e.shiftKey') && has('events', 'e.altKey') && has('events', 'copyTextSafe'),
  '90_events_init.js 目录/Shift 降级复制分支完整');

if (failures.length) {
  console.error('\n未通过 ' + failures.length + ' 项：\n- ' + failures.join('\n- '));
  process.exit(1);
}
console.log('\n全部通过：W3-F5 事件与菜单接线静态验收 OK');
