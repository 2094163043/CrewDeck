"""scripts/build_app_js.mjs 增量与并发构建的隔离实测。

所有构建都在 pytest 的 tmp_path 副本中进行，绝不写入生产 static/：
脚本通过 import.meta.url 定位 ../static/，因此副本中按 scripts/ + static/ 的目录结构摆放即可。
"""

import hashlib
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


@pytest.mark.parametrize('tag,runtime', _runtimes())
def test_build_app_js_cold_and_incremental(tmp_path, tag, runtime):
    """冷构建、增量复用与双运行时 --check 的完整回归。"""
    prod_before = {name: _sha256(PROD_STATIC / name) for name in ARTIFACTS}
    work = _prepare_workdir(tmp_path, tag)
    _strip_precompressed(work)

    # (a) 冷构建：清空全部 .gz/.zst 后重建，产物必须与生产 static/ 字节级一致
    cold_ms, cold_out = _run_build(runtime, work)
    for name in ARTIFACTS:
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
