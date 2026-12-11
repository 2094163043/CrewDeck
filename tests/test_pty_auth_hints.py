import pytest

from modules import pty_manager
from modules.pty_manager import InteractivePtySession


@pytest.fixture
def feed():
    return InteractivePtySession(None).extract_auth_hints


@pytest.fixture
def extra_domains(monkeypatch):
    """隔离运行时扩展域名集合与环境变量，避免用例互相影响。"""
    monkeypatch.setattr(pty_manager, '_EXTRA_AUTH_DOMAINS', set())
    monkeypatch.delenv('HUB_AUTH_URL_DOMAINS', raising=False)
    return pty_manager


BASE = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&redirect_uri=http%3A%2F%2Flocalhost&response_type=code&state='
URL = BASE.ljust(704, 'x')


def test_plain_google_url_split_at_dot(feed):
    prefix = BASE + 'demo&scope=https%3A%2F%2Fwww.googleapis.'
    suffix = 'com%2Fauth%2Faicode'
    assert feed(prefix) is None
    assert feed(suffix + '\r\n') == {'url': prefix + suffix}


@pytest.mark.parametrize('end', ['\x07', '\x1b\\'])
def test_osc_target_not_label(feed, end):
    assert feed('\x1b]8;id=1;' + URL + end + 'Click here to authenticate\x1b]8;;' + end) == {'url': URL}


def test_agy_read_boundary(feed):
    screen = ' ' * 3800 + '\x1b]8;;' + URL + '\x07Click here to authenticate\x1b]8;;\x07' + ' ' * 3000
    assert len(screen[:4095].encode()) == 4095 and len(URL) == 704
    assert feed(screen[:4095]) is None
    assert feed(screen[4095:]) == {'url': URL}


def test_resize_and_changes(feed):
    assert feed('\x1b]8;;' + URL + '\x07Click\x1b]8;;\x07') == {'url': URL}
    assert feed('\x1b[2J\r\n' + URL[:-100] + '\r\n') is None
    assert feed('\x1b]8;;' + URL[:-100] + '\x07Click\x1b]8;;\x07') is None
    assert feed('\x1b') is None
    assert feed(']8;;' + URL + '\x1b') is None
    assert feed('\\Click\x1b]8;;\x07') is None
    assert feed('Code: ABCD-9876\n') == {'url': URL, 'code': 'ABCD-9876'}
    new = URL.replace('client_id=test', 'client_id=new')
    assert feed(new + '\n') == {'url': new, 'code': 'ABCD-9876'}


@pytest.mark.parametrize('query', [
    'client_id=exa\r\nmple&redirect_uri=local&response_type=code',
    'client_id=test&redirect_uri=local&scope=ope\n nid&state=random&response_type=code',
])
def test_wrapped_google_url(feed, query):
    assert feed('Open https://accounts.google.com/o/oauth2/v2/auth?' + query + '\n') is None


@pytest.mark.parametrize('host', ['login.kimi.com', 'auth.openai.com', 'claude.ai', 'workbuddy.cn', 'meta.com', 'wps.cn'])
def test_plain_url_waits_for_boundary(feed, host):
    url = 'https://' + host + '/device?key=abcdef'
    assert feed(url[:-3]) is None
    assert feed(url[-3:]) is None
    assert feed('\r\n') == {'url': url}
    assert feed(url + '\r\n') is None


def test_builtin_domains_stay_compatible(extra_domains):
    """核心内置域名、OAuth 参数校验与 blocked_substrings 防护保持不变。"""
    for host in ('auth.openai.com', 'claude.ai', 'accounts.google.com', 'login.kimi.com',
                 'www.kdocs.cn', 'copilot.tencent.com'):
        assert InteractivePtySession._valid_auth_url('https://' + host + '/device?key=abcdef')
    assert InteractivePtySession._valid_auth_url('https://github.com/login/device')
    assert not InteractivePtySession._valid_auth_url('https://www.kimi.com/docs/guide')
    assert not InteractivePtySession._valid_auth_url('https://moonshotai.github.io/setup')
    assert not InteractivePtySession._valid_auth_url('https://example.org/device')
    assert not InteractivePtySession._valid_auth_url('https://accounts.google.com/o/oauth2/v2/auth?client_id=x')
    assert InteractivePtySession._valid_auth_url(
        'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=y&response_type=code')


def test_extra_auth_domains_from_env(extra_domains, monkeypatch):
    """环境变量可追加授权域名，非法条目被忽略且不影响合法条目。"""
    url = 'https://login.example-tools.net/device?key=abcdef'
    assert not InteractivePtySession._valid_auth_url(url)
    monkeypatch.setenv('HUB_AUTH_URL_DOMAINS',
                       'example-tools.net, *.wild.cn, http://x.cn, white space.cn, example.c, -bad.cn')
    assert pty_manager.get_extra_auth_domains() == ('example-tools.net',)
    assert InteractivePtySession._valid_auth_url(url)
    assert InteractivePtySession._valid_auth_url('https://auth.login.example-tools.net/device')
    # 只接受域名本身或真实子域，拒绝后缀拼接伪装
    assert not InteractivePtySession._valid_auth_url('https://example-tools.net.evil.io/device')


def test_extra_auth_domains_runtime(extra_domains):
    """运行时注册支持列表与逗号分隔字符串，非法格式整体拒绝且保留原有域名。"""
    assert pty_manager.set_extra_auth_domains(['Login.Example.COM']) == ('login.example.com',)
    assert InteractivePtySession._valid_auth_url('https://sso.login.example.com/oauth?x=1')
    assert pty_manager.set_extra_auth_domains('a.example.org, b.example.org') == ('a.example.org', 'b.example.org')
    assert pty_manager.get_extra_auth_domains() == ('a.example.org', 'b.example.org')
    for bad in (['*.example.com'], ['example.com/path'], ['https://example.com'], ['-bad.example.com'],
                ['example..com'], ['localhost'], ['example.c'], [123]):
        with pytest.raises(ValueError):
            pty_manager.set_extra_auth_domains(bad)
    assert pty_manager.get_extra_auth_domains() == ('a.example.org', 'b.example.org')


def test_extra_domain_hint_extraction(extra_domains):
    """扩展域名同样参与终端登录链接的跨分片识别。"""
    pty_manager.set_extra_auth_domains(['example-tools.net'])
    url = 'https://login.example-tools.net/device?key=abcdef'
    feed = InteractivePtySession(None).extract_auth_hints
    assert feed(url[:-3]) is None
    assert feed(url[-3:] + '\r\n') == {'url': url}
