import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { availableParallelism } from 'node:os';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Script } from 'node:vm';
import * as zlib from 'node:zlib';

const base = new URL('../static/', import.meta.url);
const modules = [
  '00_state_markdown', '10_shell_threads', '15_pc_local_files', '20_messages_modes', '21_thinking_view', '30_usage_analytics',
  '40_settings_history', '41_settings_v2', '50_live_sessions', '60_composer_commands', '70_pty_bootstrap',
  '80_cowork_preview_board', '81_cowork_mcp_cli_cron', '82_native_client_bridge', '83_im_channels', '84_ux_palette_undo', '85_diff_annotations', '86_multi_chat_board', '87_plugins_center', '88_motion_craft', '89_composer_enhancements', '89_composer_quota', '89_extensions_hub', '89_interactive_questions',   '90_events_init', '91_wait_relay', '92_memory_approvals', '93_spaces_workspace', '94_events_connectors', '95_branch_view', '96_jump_probe', '97_browser_preview_panel', '98_panel_resizers',
].map(name => `${name}.js`);

// 前端模块顺序的单一真源：构建脚本与浏览器测试夹具共用，避免两份清单漂移。
export const FRONTEND_MODULES = modules;

const precompressTargets = [
  'app.js',
  'app.css',
  'monitor.js',
  'monitor.css',
  'vendor/markdown-it.min.js',
  'vendor/purify.min.js',
  'vendor/mermaid.min.js',
  'vendor/xterm.js',
  'vendor/xterm.css',
  'vendor/addon-fit.js',
  'vendor/katex/katex.min.js',
  'vendor/katex/katex.min.css',
];

const asset = name => new URL(name, base);
const shortHash = buf => createHash('sha256').update(buf).digest('hex').slice(0, 10);

// 压缩与校验的并发上限：至少 2 路，最多 6 路，避免在超大核数机器上把内存打满。
const concurrency = Math.min(Math.max(availableParallelism(), 2), 6);

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

// Node 24 内置 zstd；Node 22 无内置实现时回落到系统 /usr/bin/zstd 做多核异步兜底。
const hasNativeZstd = typeof zlib.zstdCompress === 'function' && typeof zlib.zstdDecompress === 'function';
const zstdCli = hasNativeZstd ? '' : (existsSync('/usr/bin/zstd') ? '/usr/bin/zstd' : '');
const hasZstd = hasNativeZstd || Boolean(zstdCli);
const zstdCompressAsync = hasNativeZstd ? promisify(zlib.zstdCompress) : null;
const zstdDecompressAsync = hasNativeZstd ? promisify(zlib.zstdDecompress) : null;
const zstdLevel = zlib.constants?.ZSTD_c_compressionLevel;

// 通过 stdin/stdout 管道调用 zstd CLI，全程异步，不阻塞事件循环。
function runZstdCli(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(zstdCli, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve(Buffer.concat(stdout));
      else reject(new Error(`zstd 退出码 ${code}：${Buffer.concat(stderr).toString('utf8').trim()}`));
    });
    // 子进程提前退出时可能触发 EPIPE，这里吞掉以避免未捕获异常掩盖真实错误。
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const zstdCompress = buf => hasNativeZstd
  ? zstdCompressAsync(buf, zstdLevel === undefined ? undefined : { params: { [zstdLevel]: 15 } })
  : runZstdCli(['-15', '-T0', '-q', '-c'], buf);

const zstdDecompress = buf => hasNativeZstd
  ? zstdDecompressAsync(buf)
  : runZstdCli(['-d', '-q', '-c'], buf);

// 受控并发池：最多 limit 个任务同时在跑，其余按入队顺序等待。
function createPool(limit) {
  const queue = [];
  let active = 0;
  const pump = () => {
    while (active < limit && queue.length) {
      const { run, resolve, reject } = queue.shift();
      active++;
      Promise.resolve()
        .then(run)
        .then(resolve, reject)
        .finally(() => {
          active--;
          pump();
        });
    }
  };
  return run => new Promise((resolve, reject) => {
    queue.push({ run, resolve, reject });
    pump();
  });
}

const pool = createPool(concurrency);

function publish(name, data) {
  // pid + 随机后缀避免并发任务写临时文件时互相覆盖；renameSync 保证发布是原子的。
  const temporary = asset(`${name}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  writeFileSync(temporary, data, { flag: 'wx' });
  renameSync(temporary, asset(name));
}

// 已有压缩文件解压后与源 Buffer 完全一致即视为可复用，省去重复压缩的开销。
async function compressedEquals(fileUrl, raw, decompress) {
  if (!existsSync(fileUrl)) return false;
  try {
    const packed = readFileSync(fileUrl);
    if (!packed.length) return false;
    return raw.equals(await decompress(packed));
  } catch {
    return false;
  }
}

// 正则字面量前缀关键字：这些关键字之后出现的 / 应识别为正则而不是除法。
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'new',
  'yield', 'await', 'else', 'do', 'instanceof', 'default',
]);

// 零语法风险的保守 JS 瘦身：使用零依赖词法状态机识别字符串、注释、正则字面量与
// 嵌套模板字符串（含 ${...} 花括号深度），仅在普通代码态剔除纯注释行、空行与行尾空白，
// 模板文本与块注释内容原样保留，确保全部测试与运行行为 100% 一致。
export function slimJs(source) {
  const lines = source.split('\n');
  const out = [];
  // 模板栈：text 表示模板文本态，code 表示 ${...} 插值代码态并记录花括号深度。
  const templateStack = [];
  let inBlockComment = false;
  let stringQuote = '';
  // 上一个有效 token 的类别：op 表示其后 / 是正则，value 表示其后 / 是除法。
  let prevToken = 'op';

  const isIdentStart = code => (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    || code === 95 || code === 36 || code > 127;
  const isIdentPart = code => isIdentStart(code) || (code >= 48 && code <= 57);
  const isDigit = code => code >= 48 && code <= 57;
  const isWhitespace = code => code === 32 || code === 9 || code === 13 || code === 11 || code === 12;

  for (const rawLine of lines) {
    const len = rawLine.length;
    const startedInTemplateText = templateStack.length > 0
      && templateStack[templateStack.length - 1].mode === 'text';
    const startedInBlockComment = inBlockComment;
    const startedInString = Boolean(stringQuote);
    let hasCode = false;
    let i = 0;

    while (i < len) {
      // 块注释态：只等待 */ 结束，期间不改变任何词法 token。
      if (inBlockComment) {
        if (rawLine[i] === '*' && rawLine[i + 1] === '/') {
          inBlockComment = false;
          i += 2;
        } else {
          i++;
        }
        continue;
      }

      // 字符串延续态：仅处理跨行反斜杠续行，字符串内容保持原样。
      if (stringQuote) {
        const ch = rawLine[i];
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === stringQuote) {
          stringQuote = '';
          hasCode = true;
          prevToken = 'value';
        }
        i++;
        continue;
      }

      const top = templateStack.length ? templateStack[templateStack.length - 1] : null;

      // 模板文本态：反引号才结束模板，${ 进入插值代码态，其余字符（含 // 与空行）原样跳过。
      if (top && top.mode === 'text') {
        const ch = rawLine[i];
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === '`') {
          templateStack.pop();
          hasCode = true;
          prevToken = 'value';
          i++;
          continue;
        }
        if (ch === '$' && rawLine[i + 1] === '{') {
          top.mode = 'code';
          top.depth = 0;
          prevToken = 'op';
          i += 2;
          continue;
        }
        i++;
        continue;
      }

      const code = rawLine.charCodeAt(i);
      if (isWhitespace(code)) {
        i++;
        continue;
      }

      const ch = rawLine[i];
      const next = rawLine[i + 1];

      if (ch === '/') {
        if (next === '/') break; // 单行注释持续到行尾，不改变词法状态
        if (next === '*') {
          inBlockComment = true;
          i += 2;
          continue;
        }
        if (prevToken === 'value') {
          // 除法运算符：/ 或 /=。
          prevToken = 'op';
          hasCode = true;
          i++;
          continue;
        }
        // 正则字面量：字符类 [...] 内的 / 与反引号不结束正则，反斜杠转义下一个字符。
        hasCode = true;
        i++;
        let inClass = false;
        while (i < len) {
          const rc = rawLine[i];
          if (rc === '\\') {
            i += 2;
            continue;
          }
          if (rc === '[') inClass = true;
          else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) {
            i++;
            break;
          }
          i++;
        }
        // 跳过正则 flags。
        while (i < len) {
          const fc = rawLine.charCodeAt(i);
          if ((fc >= 65 && fc <= 90) || (fc >= 97 && fc <= 122)) i++;
          else break;
        }
        prevToken = 'value';
        continue;
      }

      if (ch === "'" || ch === '"') {
        stringQuote = ch;
        hasCode = true;
        prevToken = 'value';
        i++;
        continue;
      }

      if (ch === '`') {
        templateStack.push({ mode: 'text', depth: 0 });
        hasCode = true;
        i++;
        continue;
      }

      if (ch === '}') {
        // 模板插值内按花括号深度计数，深度归零的 } 回到模板文本态。
        if (top && top.mode === 'code') {
          if (top.depth > 0) {
            top.depth--;
          } else {
            top.mode = 'text';
            hasCode = true;
            i++;
            continue;
          }
        }
        hasCode = true;
        prevToken = 'op';
        i++;
        continue;
      }

      if (ch === '{') {
        if (top && top.mode === 'code') top.depth++;
        hasCode = true;
        prevToken = 'op';
        i++;
        continue;
      }

      if (ch === ')' || ch === ']') {
        hasCode = true;
        prevToken = 'value';
        i++;
        continue;
      }

      if (ch === '+' || ch === '-') {
        hasCode = true;
        if (next === ch) {
          prevToken = 'value';
          i += 2;
        } else {
          prevToken = 'op';
          i++;
        }
        continue;
      }

      if (isIdentStart(code)) {
        let j = i + 1;
        while (j < len && isIdentPart(rawLine.charCodeAt(j))) j++;
        const word = rawLine.slice(i, j);
        hasCode = true;
        prevToken = REGEX_PREFIX_KEYWORDS.has(word) ? 'op' : 'value';
        i = j;
        continue;
      }

      if (isDigit(code) || (ch === '.' && isDigit(rawLine.charCodeAt(i + 1)))) {
        let j = i + 1;
        while (j < len) {
          const nc = rawLine.charCodeAt(j);
          if (isIdentPart(nc) || nc === 46) j++;
          else break;
        }
        hasCode = true;
        prevToken = 'value';
        i = j;
        continue;
      }

      // 其余运算符与标点均视为可接正则的前缀位置。
      hasCode = true;
      prevToken = 'op';
      i++;
    }

    const endsInTemplateText = templateStack.length > 0
      && templateStack[templateStack.length - 1].mode === 'text';
    const preserveLine = startedInTemplateText || startedInBlockComment || startedInString;
    // 仅剥离普通代码态下的纯空行与纯注释行；跨行块注释起始行、模板文本与字符串续行保留。
    if (!hasCode && !preserveLine && !inBlockComment) continue;
    const line = !preserveLine && !endsInTemplateText && !inBlockComment
      ? rawLine.replace(/[ \t]+$/, '')
      : rawLine;
    out.push(line);
  }
  return out.join('\n') + '\n';
}

// 将 shell 版本键写入或更新到 <html ...> 标签的 data-shell-key 属性，供无 crypto.subtle 环境比对。
export function applyHtmlShellKey(html, swHash) {
  const shellKey = `tailai-shell-${swHash}`;
  return String(html).replace(/<html\b[^>]*>/i, tag => {
    if (/\bdata-shell-key\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i.test(tag)) {
      return tag.replace(/\bdata-shell-key\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, `data-shell-key="${shellKey}"`);
    }
    return tag.replace(/\s*>$/, ` data-shell-key="${shellKey}">`);
  });
}

// 安全 CSS 瘦身：跳过引号字符串，剔除 /*...*/ 注释，去除首尾冗余空白与空行（保留 calc() 运算符空格）。
function slimCss(css) {
  let noComments = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    const next = css[i + 1];
    if (inSingle) {
      noComments += ch;
      if (ch === '\\' && i + 1 < css.length) { noComments += next; i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      noComments += ch;
      if (ch === '\\' && i + 1 < css.length) { noComments += next; i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    noComments += ch;
  }
  const compact = noComments
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join('\n') + '\n';
  const opens = (compact.match(/\{/g) || []).length;
  const closes = (compact.match(/\}/g) || []).length;
  if (opens !== closes) throw Error(`static/app.css 括号不匹配 (${opens} vs ${closes})`);
  return compact;
}

async function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.length === 1 && args[0] === '--check';
  const printModules = args.length === 1 && args[0] === '--print-modules';
  if (args.length && !checkOnly && !printModules) throw Error('仅支持 --check 或 --print-modules 参数');
  // 只读查询必须早于源码/产物读取与任何发布逻辑，且不得改写文件。
  if (printModules) {
    console.log(JSON.stringify(modules));
    return;
  }

  const actual = readdirSync(asset('src/')).filter(name => name.endsWith('.js')).sort();
  if (actual.join() !== modules.join()) throw Error('static/src 与固定模块清单不一致');

  const parts = modules.map(name => {
    const text = readFileSync(asset(`src/${name}`), 'utf8');
    new Script(text, { filename: name });
    return slimJs(text);
  });
  const script = "(() => {\n  'use strict';\n" + parts.join('') + '})();\n';
  new Script(script, { filename: 'static/app.js' });
  const jsBytes = Buffer.from(script, 'utf8');

  const cssRaw = readFileSync(asset('app.css'), 'utf8');
  const cssSlim = slimCss(cssRaw);
  const cssBytes = Buffer.from(cssSlim, 'utf8');

  const jsHash = shortHash(jsBytes);
  const cssHash = shortHash(cssBytes);
  const swHash = shortHash(Buffer.from(`${jsHash}:${cssHash}`));

  const htmlOrig = readFileSync(asset('index.html'), 'utf8');
  // 先同步 <html> 标签上的 data-shell-key 与 swHash，再回写静态资源版本参数。
  const htmlNext = applyHtmlShellKey(htmlOrig, swHash)
    .replace(/\/static\/app\.css\?[^"'\s>]+/g, `/static/app.css?v=${cssHash}`)
    .replace(/\/static\/app\.js\?[^"'\s>]+/g, `/static/app.js?v=${jsHash}`);

  // 副屏是独立 HTML 壳，不经过主应用打包；同样按源文件 SHA256 前 10 位回写版本参数。
  let monitorJsHash = '';
  let monitorCssHash = '';
  let monitorHtmlOrig = '';
  let monitorHtmlNext = '';
  if (existsSync(asset('monitor.html'))) {
    if (!existsSync(asset('monitor.js')) || !existsSync(asset('monitor.css'))) {
      throw Error('static/monitor.html 存在时，static/monitor.js 与 static/monitor.css 必须同时存在');
    }
    monitorJsHash = shortHash(readFileSync(asset('monitor.js')));
    monitorCssHash = shortHash(readFileSync(asset('monitor.css')));
    monitorHtmlOrig = readFileSync(asset('monitor.html'), 'utf8');
    monitorHtmlNext = monitorHtmlOrig
      .replace(/\/static\/monitor\.css\?[^"'\s>]+/g, `/static/monitor.css?v=${monitorCssHash}`)
      .replace(/\/static\/monitor\.js\?[^"'\s>]+/g, `/static/monitor.js?v=${monitorJsHash}`);
  }

  const swOrig = readFileSync(asset('sw.js'), 'utf8');
  const swNext = swOrig
    .replace(/const SHELL = 'tailai-shell-[^']+';/, `const SHELL = 'tailai-shell-${swHash}';`)
    .replace(/const STATIC = 'tailai-static-[^']+';/, `const STATIC = 'tailai-static-${swHash}';`);

  const present = precompressTargets.filter(rel => existsSync(asset(rel)));
  // 大文件优先入队，让 mermaid.min.js 这类重任务尽早开始，压缩整体关键路径。
  const sortedSources = () => present
    .map(rel => ({ rel, raw: readFileSync(asset(rel)) }))
    .sort((a, b) => b.raw.length - a.raw.length);

  if (checkOnly) {
    const bySize = sortedSources();
    if (!jsBytes.equals(readFileSync(asset('app.js')))) throw Error('static/app.js 与源码不一致');
    if (!cssBytes.equals(readFileSync(asset('app.css')))) throw Error('static/app.css 未执行构建瘦身');
    if (htmlNext !== htmlOrig) throw Error('static/index.html 中的内容哈希与静态产物不一致');
    if (monitorHtmlNext && monitorHtmlNext !== monitorHtmlOrig) throw Error('static/monitor.html 中的内容哈希与静态产物不一致');
    if (swNext !== swOrig) throw Error('static/sw.js 中的缓存版本与静态产物不一致');
    // .gz 与 .zst 拆成独立任务并发校验，避免单个大文件串行拖慢整体检查。
    const jobs = [];
    for (const { rel, raw } of bySize) {
      jobs.push(pool(async () => {
        const gzUrl = asset(`${rel}.gz`);
        if (!existsSync(gzUrl)) throw Error(`缺少预压缩文件 static/${rel}.gz`);
        if (!raw.equals(await gunzipAsync(readFileSync(gzUrl)))) throw Error(`static/${rel}.gz 与源文件不一致`);
      }));
      jobs.push(pool(async () => {
        const zstUrl = asset(`${rel}.zst`);
        if (!existsSync(zstUrl)) throw Error(`缺少预压缩文件 static/${rel}.zst`);
        const zstBuf = readFileSync(zstUrl);
        if (!zstBuf.length) throw Error(`static/${rel}.zst 为空`);
        if (hasZstd && !raw.equals(await zstdDecompress(zstBuf))) throw Error(`static/${rel}.zst 与源文件不一致`);
      }));
    }
    await Promise.all(jobs);
    const monitorInfo = monitorJsHash ? `, monitor.js=${monitorJsHash}, monitor.css=${monitorCssHash}` : '';
    console.log(`模块语法、内容哈希与预压缩产物一致性通过（js=${jsHash}, css=${cssHash}${monitorInfo}, zstd校验=${hasZstd ? '完整' : '存在性'}）`);
    return;
  }

  // 无改动时不重写 app.js，避免刷新 mtime 触发下游无谓的重新加载与重复部署。
  if (!existsSync(asset('app.js')) || !jsBytes.equals(readFileSync(asset('app.js')))) publish('app.js', jsBytes);
  if (cssSlim !== cssRaw) publish('app.css', cssBytes);
  if (htmlNext !== htmlOrig) publish('index.html', Buffer.from(htmlNext, 'utf8'));
  if (monitorHtmlNext && monitorHtmlNext !== monitorHtmlOrig) publish('monitor.html', Buffer.from(monitorHtmlNext, 'utf8'));
  if (swNext !== swOrig) publish('sw.js', Buffer.from(swNext, 'utf8'));

  // 必须在发布 app.js/app.css 之后再读取源字节，确保压缩的是最新产物。
  const bySize = sortedSources();
  const stats = { gzNew: 0, gzReused: 0, zstNew: 0, zstReused: 0 };
  // 既有性能契约按主应用 10 个目标统计；副屏 2 个目标单列，避免改变历史日志断言。
  const monitorStats = { gzNew: 0, gzReused: 0, zstNew: 0, zstReused: 0 };
  const statsFor = rel => (rel === 'monitor.js' || rel === 'monitor.css' ? monitorStats : stats);
  // .gz 与 .zst 各自独立入池：mermaid 的 gzip 与 zstd 可同时占用不同并发位，互不阻塞。
  const jobs = [];
  for (const { rel, raw } of bySize) {
    const targetStats = statsFor(rel);
    // 增量复用：.gz 解压后与源字节一致则跳过重压，直接保留原文件。
    jobs.push(pool(async () => {
      if (await compressedEquals(asset(`${rel}.gz`), raw, gunzipAsync)) targetStats.gzReused++;
      else {
        publish(`${rel}.gz`, await gzipAsync(raw, { level: 9 }));
        targetStats.gzNew++;
      }
    }));
    if (!hasZstd) continue;
    // .zst 同理：解压校验字节一致即复用；解压失败或内容不符才重压。
    jobs.push(pool(async () => {
      if (await compressedEquals(asset(`${rel}.zst`), raw, zstdDecompress)) targetStats.zstReused++;
      else {
        publish(`${rel}.zst`, await zstdCompress(raw));
        targetStats.zstNew++;
      }
    }));
  }
  await Promise.all(jobs);

  const gzCount = stats.gzNew + stats.gzReused;
  const zstCount = stats.zstNew + stats.zstReused;
  console.log(`已构建静态产物（app.js=${jsBytes.length}B [${jsHash}], app.css=${cssBytes.length}B [${cssHash}], sw=${swHash}），生成 ${gzCount} 个 .gz 与 ${zstCount} 个 .zst（新增压缩 ${stats.gzNew + stats.zstNew} 个，复用 ${stats.gzReused + stats.zstReused} 个，并发 ${concurrency}）`);
  const monitorGzCount = monitorStats.gzNew + monitorStats.gzReused;
  const monitorZstCount = monitorStats.zstNew + monitorStats.zstReused;
  if (monitorGzCount || monitorZstCount) {
    console.log(`副屏静态产物（monitor.js=${monitorJsHash}, monitor.css=${monitorCssHash}），生成 ${monitorGzCount} 个 .gz 与 ${monitorZstCount} 个 .zst（新增压缩 ${monitorStats.gzNew + monitorStats.zstNew} 个，复用 ${monitorStats.gzReused + monitorStats.zstReused} 个）`);
  }
}

// 作为 ESM 模块导入时仅导出真源；只有直接执行才运行构建。
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => {
    console.error(`${error.message}；请核对源码并重新运行 node scripts/build_app_js.mjs`);
    process.exitCode = 1;
  });
}
