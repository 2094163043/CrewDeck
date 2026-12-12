import hashlib
import json
import re
import shutil
import struct
import subprocess
from collections import Counter
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
STATIC = ROOT / 'static'


def test_crewdeck_web_brand_contract():
    html = (STATIC / 'index.html').read_text()
    manifest = json.loads((STATIC / 'manifest.webmanifest').read_text())
    sw = (STATIC / 'sw.js').read_text()
    composer = (STATIC / 'src/60_composer_commands.js').read_text()
    monitor = (STATIC / 'monitor.html').read_text()
    assert '<title>CrewDeck</title>' in html
    assert '<meta name="apple-mobile-web-app-title" content="CrewDeck" />' in html
    assert '<span class="brand-name">CrewDeck</span>' in html
    assert '<h3 id="unlockTitle">登录 CrewDeck</h3>' in html
    assert manifest['name'] == 'CrewDeck 远程 AI 工作台'
    assert manifest['short_name'] == 'CrewDeck'
    assert "payload.title || 'CrewDeck 提醒'" in sw
    assert 'link.download=safeMarkdownFilename(title);' in composer
    assert "if(!name) return 'CrewDeck-.md';" in composer
    assert monitor.count('/static/icon.svg?v=20261211-m4') == 2
    assert monitor.count('/static/apple-touch-icon.png?v=20261211-m4') == 1
    assert '?v=20261206-perf' not in monitor
    assert 'X-TailAI-Monitor-Readonly: 1' in monitor


def test_frontend_shell_contract():
    html, js, css, sw = [(STATIC / file).read_text() for file in ('index.html', 'app.js', 'app.css', 'sw.js')]
    declarations = set(re.findall(r'id="([\w-]+)"', html + js)) | set(re.findall(r"\.id\s*=\s*['\"]([\w-]+)['\"]", js))
    # 动态历史操作按钮由 historyActionButton 生成，静态扫描需保留这些 ID。
    dynamic_history_ids = set(re.findall(r"historyActionButton\(\d+,'([\w-]+)'", js))
    declarations |= dynamic_history_ids
    required = set(re.findall(r"(?:\$|document\.getElementById)\('([\w-]+)'\)", js))
    assert not required - declarations
    static_ids = re.findall(r'id="([\w-]+)"', html)
    # 开源紧凑布局保留顶栏与编辑器两处助手入口，查询按首项兼容；其余 ID 必须唯一。
    duplicate_ids = {name for name, count in Counter(static_ids).items() if count > 1}
    assert duplicate_ids <= {'coworkChipBtn', 'coworkChipText'}
    assert css.count('{') == css.count('}')
    js_hash = hashlib.sha256((STATIC / 'app.js').read_bytes()).hexdigest()[:10]
    css_hash = hashlib.sha256((STATIC / 'app.css').read_bytes()).hexdigest()[:10]
    sw_hash = hashlib.sha256(f'{js_hash}:{css_hash}'.encode()).hexdigest()[:10]
    # 校验 index.html 已收口为单一内容哈希参数，不再堆叠历史 query 参数
    assert f'href="/static/app.css?v={css_hash}"' in html
    assert f'src="/static/app.js?v={js_hash}"' in html
    assert f"const SHELL = 'tailai-shell-{sw_hash}';" in sw
    assert f"const STATIC = 'tailai-static-{sw_hash}';" in sw
    assert 'caches.delete' in sw
    assert not re.search(r'<select\b', html, re.I)
    # 允许非阻塞 <link rel="preload"> 预加载 vendor，仍禁止同步 <script src> 或 <link rel="stylesheet"> 阻塞首屏
    assert not re.search(r'<script\b[^>]*src="[^"]*/vendor/', html, re.I)
    assert not re.search(r'<link\b[^>]*rel="stylesheet"[^>]*href="[^"]*/vendor/', html, re.I)
    assert 'rel="preload" href="/static/vendor/markdown-it.min.js?' in html
    assert 'rel="preload" href="/static/vendor/purify.min.js?' in html
    assert '/static/vendor/' not in sw
    assert re.search(r'rel="apple-touch-icon" href="/static/apple-touch-icon\.png\?v=[\w-]+"', html)
    image = (STATIC / 'apple-touch-icon.png').read_bytes()
    assert image.startswith(b'\x89PNG\r\n\x1a\n') and struct.unpack('>II', image[16:24]) == (180, 180)


def test_frontend_message_contract():
    subprocess.run([shutil.which('node') or '/usr/local/bin/node', str(ROOT / 'tests/wave2_frontend.cjs')], check=True)


def test_frontend_build_contract():
    subprocess.run(['node', 'scripts/build_app_js.mjs', '--check'], cwd=ROOT, check=True, timeout=30)
