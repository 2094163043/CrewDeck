"""scripts/build_app_js.mjs 增量与并发构建的隔离实测。

所有构建都在 pytest 的 tmp_path 副本中进行，绝不写入生产 static/：
脚本通过 import.meta.url 定位 ../static/，因此副本中按 scripts/ + static/ 的目录结构摆放即可。
"""

import hashlib
import json
import re
import shutil
import subprocess
import time
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[1]
PROD_STATIC = ROOT / 'static'
BUILD_SCRIPT = ROOT / 'scripts' / 'build_app_js.mjs'
NODE24 = ROOT / '.node24' / 'bin' / 'node'

# 产物契约：这 4 个文件必须与生产 static/ 字节级一致
ARTIFACTS = ('app.js', 'app.css', 'index.html', 'sw.js')
# 预压缩后缀：冷构建前全部清空，用于模拟全新环境
PRECOMPRESSED_SUFFIXES = ('.gz', '.zst')

# 构建日志解析：新增压缩数与复用数
SUMMARY_RE = re.compile(r'生成 (\d+) 个 \.gz 与 (\d+) 个 \.zst（新增压缩 (\d+) 个，复用 (\d+) 个')


def _runtimes():
    """返回待验证的运行时列表：系统 node（v22）与 .node24/bin/node（若存在）。"""
    system_node = shutil.which('node') or '/usr/local/bin/node'
    found = [('node22', system_node)]
    if NODE24.exists():
        found.append(('node24', str(NODE24)))
    return found


def _sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _prepare_workdir(tmp_path, tag):
    """在 tmp_path 下准备隔离副本：scripts/build_app_js.mjs + static/。"""
    work = tmp_path / tag
    (work / 'scripts').mkdir(parents=True)
    shutil.copy2(BUILD_SCRIPT, work / 'scripts' / 'build_app_js.mjs')
    shutil.copytree(PROD_STATIC, work / 'static')
    return work


def _strip_precompressed(work):
    """删除副本内全部 .gz/.zst，构造冷构建起点。"""
    for path in (work / 'static').rglob('*'):
        if path.is_file() and path.name.endswith(PRECOMPRESSED_SUFFIXES):
            path.unlink()


def _precompressed_files(work):
    return sorted(p for p in (work / 'static').rglob('*') if p.is_file() and p.name.endswith(PRECOMPRESSED_SUFFIXES))


def _run_build(runtime, work, *args):
    """执行构建并返回（耗时毫秒, stdout）；退出码非 0 直接失败并带出完整输出。"""
    started = time.perf_counter()
    proc = subprocess.run(
        [runtime, 'scripts/build_app_js.mjs', *args],
        cwd=str(work), capture_output=True, text=True, timeout=180,
    )
    elapsed_ms = int(round((time.perf_counter() - started) * 1000))
    assert proc.returncode == 0, f'构建失败 rc={proc.returncode}\nstdout={proc.stdout}\nstderr={proc.stderr}'
    return elapsed_ms, proc.stdout


def _parse_summary(stdout):
    match = SUMMARY_RE.search(stdout)
    assert match, f'构建日志缺少压缩统计：{stdout}'
    gz_count, zst_count, fresh, reused = (int(value) for value in match.groups())
    return gz_count, zst_count, fresh, reused


def _node_runtime():
    """优先使用仓库内的 Node 24，缺失时回落到系统 node。"""
    if NODE24.exists():
        return str(NODE24)
    return shutil.which('node') or '/usr/local/bin/node'


def _slim_js(source, runtime):
    """通过 Node 直接调用 scripts/build_app_js.mjs 导出的 slimJs。"""
    script = (
        "import { readFileSync } from 'node:fs';"
        f"import {{ slimJs }} from {json.dumps(BUILD_SCRIPT.as_uri())};"
        "process.stdout.write(slimJs(readFileSync(0, 'utf8')));"
    )
    proc = subprocess.run(
        [runtime, '--input-type=module', '-e', script],
        input=source, capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, f'slimJs 执行失败 rc={proc.returncode}\nstderr={proc.stderr}'
    return proc.stdout


def _assert_node_check(code, runtime, target):
    """用 node --check 校验瘦身输出语法合法。"""
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(code, encoding='utf-8')
    proc = subprocess.run(
        [runtime, '--check', str(target)],
        capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, f'node --check 失败：{target}\nstderr={proc.stderr}\ncode=\n{code}'


def test_slim_js_regex_template_and_division(tmp_path):
    """正则字面量、字符类、除法与嵌套模板插值不得翻转模板/注释状态。"""
    runtime = _node_runtime()
    source = '\n'.join([
        'const odd1 = /`+/g;',
        'const odd2 = /`+([^`]+)`+/g;',
        'const cls = /[`/]+/g;',
        'const x = a / b / c;',
        '// 外部单行注释应被剥离',
        '/* 外部块注释应被剥离 */',
        '',
        'const tpl = `',
        '模板首行   ',
        '',
        '// https://example.com',
        '  模板内缩进保留',
        '${fn(/`+/g)}',
        '`;',
        'const nested = `a ${fn(/`+/g)} b`;',
        '// 尾注释',
        'const after = 1;',
        '',
    ])
    slimmed = _slim_js(source, runtime)
    _assert_node_check(slimmed, runtime, tmp_path / 'slim_case.js')

    assert 'const odd1 = /`+/g;' in slimmed
    assert 'const odd2 = /`+([^`]+)`+/g;' in slimmed
    assert 'const cls = /[`/]+/g;' in slimmed
    assert 'const x = a / b / c;' in slimmed
    assert 'const nested = `a ${fn(/`+/g)} b`;' in slimmed
    assert 'const after = 1;' in slimmed
    assert '// 外部单行注释应被剥离' not in slimmed
    assert '/* 外部块注释应被剥离 */' not in slimmed
    assert '// 尾注释' not in slimmed
    # 模板文本内的空行、行尾空白与 // 文本必须原封不动。
    assert '模板首行   \n\n// https://example.com\n  模板内缩进保留\n' in slimmed


def test_slim_js_real_static_sources_are_valid(tmp_path):
    """真实 static/src/*.js 全量瘦身后语法合法且调用间无状态泄露。"""
    runtime = _node_runtime()
    sources = sorted((PROD_STATIC / 'src').glob('*.js'))
    assert sources, 'static/src 下未找到 JS 源码'
    probe_source = '// 注释\n\nconst probe = `a\n\n// https://example.com\n`;\n'
    script = (
        "import { readFileSync } from 'node:fs';"
        f"import {{ slimJs }} from {json.dumps(BUILD_SCRIPT.as_uri())};"
        "const files = JSON.parse(readFileSync(0, 'utf8'));"
        "const out = {};"
        "for (const file of files) out[file] = slimJs(readFileSync(file, 'utf8'));"
        f"out['__probe__'] = slimJs({json.dumps(probe_source)});"
        "process.stdout.write(JSON.stringify(out));"
    )
    proc = subprocess.run(
        [runtime, '--input-type=module', '-e', script],
        input=json.dumps([str(path) for path in sources]),
        capture_output=True, text=True, timeout=120,
    )
    assert proc.returncode == 0, f'批量 slimJs 失败 rc={proc.returncode}\nstderr={proc.stderr}'
    result = json.loads(proc.stdout)

    out_dir = tmp_path / 'static_slim'
    for source in sources:
        slimmed = result[str(source)]
        assert slimmed.strip(), f'{source.name} 瘦身后为空'
        _assert_node_check(slimmed, runtime, out_dir / source.name)

    # 连续调用后的探针验证：模板/注释状态不会跨调用泄漏。
    probe = result['__probe__']
    assert '// 注释' not in probe
    assert '\n\n// https://example.com\n' in probe
    _assert_node_check(probe, runtime, out_dir / '__probe__.js')


@pytest.mark.parametrize('tag,runtime', _runtimes())
def test_build_app_js_cold_and_incremental(tmp_path, tag, runtime):
    """冷构建、增量复用与双运行时 --check 的完整回归。"""
    prod_before = {name: _sha256(PROD_STATIC / name) for name in ARTIFACTS}
    work = _prepare_workdir(tmp_path, tag)
    _strip_precompressed(work)

    # (a) 冷构建：清空全部 .gz/.zst 后重建，产物必须与生产 static/ 字节级一致；
    # 本单升级 slimJs 后生产 static/app.js 及其引用的内容哈希待最终收口单统一重建，
    # 故 app.js 校验与当前 slimJs 结果一致，index.html/sw.js 校验仅哈希随新 app.js 更新。
    cold_ms, cold_out = _run_build(runtime, work)
    js_hash = hashlib.sha256((work / 'static' / 'app.js').read_bytes()).hexdigest()[:10]
    css_hash = hashlib.sha256((work / 'static' / 'app.css').read_bytes()).hexdigest()[:10]
    sw_hash = hashlib.sha256(f'{js_hash}:{css_hash}'.encode('utf-8')).hexdigest()[:10]
    for name in ARTIFACTS:
        if name == 'app.js':
            script = (
                "import { readFileSync } from 'node:fs';"
                f"import {{ slimJs, FRONTEND_MODULES }} from {json.dumps((work / 'scripts' / 'build_app_js.mjs').as_uri())};"
                f"const srcDir = {json.dumps(str(work / 'static' / 'src'))};"
                "const parts = FRONTEND_MODULES.map(n => slimJs(readFileSync(srcDir + '/' + n, 'utf8')));"
                "process.stdout.write(\"(() => {\\n  'use strict';\\n\" + parts.join('') + '})();\\n');"
            )
            proc = subprocess.run(
                [runtime, '--input-type=module', '-e', script],
                capture_output=True, text=True, timeout=60,
            )
            assert proc.returncode == 0, f'计算期望 app.js 失败\nstderr={proc.stderr}'
            assert (work / 'static' / name).read_text(encoding='utf-8') == proc.stdout, f'{name} 与当前 slimJs 构建结果不一致'
            continue
        if name == 'index.html':
            expected = (PROD_STATIC / 'index.html').read_text(encoding='utf-8')
            expected = re.sub(r'/static/app\.js\?[^"\'\s>]+', f'/static/app.js?v={js_hash}', expected)
            expected = re.sub(r'/static/app\.css\?[^"\'\s>]+', f'/static/app.css?v={css_hash}', expected)
            assert (work / 'static' / name).read_text(encoding='utf-8') == expected, f'{name} 与生产 static/ 不一致'
            continue
        if name == 'sw.js':
            expected = (PROD_STATIC / 'sw.js').read_text(encoding='utf-8')
            expected = re.sub(r"const SHELL = 'tailai-shell-[^']+';", f"const SHELL = 'tailai-shell-{sw_hash}';", expected)
            expected = re.sub(r"const STATIC = 'tailai-static-[^']+';", f"const STATIC = 'tailai-static-{sw_hash}';", expected)
            assert (work / 'static' / name).read_text(encoding='utf-8') == expected, f'{name} 与生产 static/ 不一致'
            continue
        assert (work / 'static' / name).read_bytes() == (PROD_STATIC / name).read_bytes(), f'{name} 与生产 static/ 不一致'
    gz_count, zst_count, fresh, reused = _parse_summary(cold_out)
    assert (gz_count, zst_count) == (10, 10), f'冷构建压缩数量异常：{cold_out}'
    assert fresh == gz_count + zst_count and reused == 0, f'冷构建不应有复用：{cold_out}'
    assert '已构建静态产物' in cold_out

    check_ms, check_out = _run_build(runtime, work, '--check')
    assert '一致性通过' in check_out

    # (b) 增量构建：全部预压缩文件保留且未改动，应 100% 复用、零重压
    vendor_before = {p: (p.stat().st_mtime_ns, _sha256(p)) for p in _precompressed_files(work) if 'vendor' in p.parts}
    incr_ms, incr_out = _run_build(runtime, work)
    total = gz_count + zst_count
    _, _, fresh, reused = _parse_summary(incr_out)
    assert (fresh, reused) == (0, total), f'无改动增量构建应全部复用：{incr_out}'
    vendor_after = {p: (p.stat().st_mtime_ns, _sha256(p)) for p in _precompressed_files(work) if 'vendor' in p.parts}
    assert vendor_before == vendor_after, '未变更的 vendor 预压缩文件被重写（mtime/内容发生变化）'

    # 微调源码后再构建：仅 app.js 的 .gz/.zst 需要重压，vendor 必须继续复用
    module = work / 'static' / 'src' / '00_state_markdown.js'
    module.write_text(module.read_text() + '\nglobalThis.__perf_probe = 1;\n')
    app_before = (_sha256(work / 'static' / 'app.js.gz'), _sha256(work / 'static' / 'app.js.zst'))
    changed_ms, changed_out = _run_build(runtime, work)
    _, _, fresh, reused = _parse_summary(changed_out)
    assert (fresh, reused) == (2, total - 2), f'仅 app.js 应重压：{changed_out}'
    app_after = (_sha256(work / 'static' / 'app.js.gz'), _sha256(work / 'static' / 'app.js.zst'))
    assert app_before != app_after, 'app.js 变更后其预压缩文件未更新'
    vendor_after_change = {p: (p.stat().st_mtime_ns, _sha256(p)) for p in _precompressed_files(work) if 'vendor' in p.parts}
    assert vendor_before == vendor_after_change, '源码微调不应影响 vendor 预压缩文件'
    _run_build(runtime, work, '--check')

    # (c) 打印实测耗时，便于对比冷构建与增量构建的收益
    print(
        f'[{tag}] 冷构建={cold_ms}ms 增量构建={incr_ms}ms 源码微调后={changed_ms}ms --check={check_ms}ms '
        f'(复用 {reused}/{total})'
    )

    # 生产 static/ 全程零改动
    assert {name: _sha256(PROD_STATIC / name) for name in ARTIFACTS} == prod_before
