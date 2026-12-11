import json
from modules import workbuddy_models as wb


def test_catalog(tmp_path):
    cache = tmp_path / wb.CACHE
    cache.parent.mkdir(parents=True)
    cache.write_text(json.dumps([{'data': {'models': [{'id': 'a', 'credits': 'x0.69 credits'}]}}]))
    cli = tmp_path / 'bin/workbuddy'
    (tmp_path / 'product.json').write_text(json.dumps({'models': [{'id': 'a', 'credits': 'x0.79 credits'}, {'id': 'b', 'credits': 'x1.25 credits'}]}))
    rows = wb.catalog(tmp_path, cli, '--model <model>   Currently supported: (a, b, c, a)')
    assert [m['id'] for m in rows] == ['', 'a', 'b', 'c']
    assert [m['tag'] for m in rows[1:]] == ['目录倍率 0.69×', '参考倍率 1.25×', '倍率未返回']


def test_catalog_site_bundled_fallback(tmp_path):
    cli = tmp_path / 'bin/workbuddy'
    public = {'models': [
        {'id': 'a', 'name': '公共 A', 'credits': 'x0.79 credits', 'maxInputTokens': 200},
        {'id': 'b', 'credits': 'x1.25 credits', 'maxInputTokens': 300},
    ]}
    internal = {'models': [
        {'id': 'a', 'name': '内部 A', 'credits': 'x0.69 credits', 'maxInputTokens': 100},
    ]}
    (tmp_path / 'product.json').write_text(json.dumps(public))
    (tmp_path / 'product.internal.json').write_text(json.dumps(internal))
    help_text = '--model <model>   Currently supported: (a, b)'
    china = wb.catalog(tmp_path, cli, help_text, site='China', domain='copilot.tencent.com')
    international = wb.catalog(tmp_path, cli, help_text, site='International', domain='www.workbuddy.ai')
    assert [m['tag'] for m in china[1:]] == ['参考倍率 0.69×', '参考倍率 1.25×']
    assert china[1]['label'] == '内部 A'
    assert [m['tag'] for m in international[1:]] == ['参考倍率 0.79×', '参考倍率 1.25×']
    assert international[1]['label'] == '公共 A'
    assert wb.catalog_windows(tmp_path, cli, site='China', domain='copilot.tencent.com') == {'a': 100, 'b': 300}
    assert wb.catalog_windows(tmp_path, cli, site='International', domain='www.workbuddy.ai') == {'a': 200, 'b': 300}


def test_international_site_detected_from_local_auth(tmp_path):
    cli = tmp_path / 'bin/workbuddy'
    auth = tmp_path / '.codebuddy/auth.json'
    auth.parent.mkdir(parents=True)
    auth.write_text(json.dumps({'accessToken': 'intl-test-token', 'domain': 'www.workbuddy.ai'}))
    (tmp_path / 'product.json').write_text(json.dumps({'models': [{'id': 'public', 'maxInputTokens': 200}]}))
    (tmp_path / 'product.internal.json').write_text(json.dumps({'models': [{'id': 'internal', 'maxInputTokens': 100}]}))
    assert wb.catalog_windows(tmp_path, cli) == {'public': 200}
    assert wb.catalog_model_ids(tmp_path, cli) == {'public'}
    assert wb.catalog(tmp_path, cli) == [wb.DEFAULT]


def test_catalog_model_ids_site_fallback(tmp_path):
    cli = tmp_path / 'bin/workbuddy'
    (tmp_path / 'product.json').write_text(json.dumps({'models': [{'id': 'gpt-6-astra'}, {'id': 'shared'}]}))
    (tmp_path / 'product.internal.json').write_text(json.dumps({'models': [{'id': 'internal'}]}))
    assert wb.catalog_model_ids(tmp_path, cli, site='China', domain='copilot.tencent.com') == {'internal'}
    assert wb.catalog_model_ids(tmp_path, cli, site='International', domain='www.workbuddy.ai') == {'gpt-6-astra', 'shared'}
    # 内部表无有效模型时，中国站回退到公共参考表。
    (tmp_path / 'product.internal.json').write_text(json.dumps({'models': []}))
    assert wb.catalog_model_ids(tmp_path, cli, site='China', domain='copilot.tencent.com') == {'gpt-6-astra', 'shared'}
    cache = tmp_path / wb.CACHE
    cache.parent.mkdir(parents=True)
    cache.write_text(json.dumps([{'data': {'agents': [{'name': 'cli', 'models': ['account', 'account', 'bad/id']}]}}]))
    assert wb.catalog_model_ids(tmp_path, cli, site='International', domain='www.workbuddy.ai') == {'account'}
    assert wb.catalog_model_ids(tmp_path, cli, '--model <model> Currently supported: (help-model)', site='International', domain='www.workbuddy.ai') == {'help-model'}


def test_multi_entry_cache_matches_account_domain(tmp_path):
    cli = tmp_path / 'bin/workbuddy'
    auth = tmp_path / '.codebuddy/auth.json'
    auth.parent.mkdir(parents=True)
    auth.write_text(json.dumps({'accessToken': 'intl-test-token', 'domain': 'www.workbuddy.ai'}))
    (tmp_path / 'product.json').write_text(json.dumps({'models': [{'id': 'a', 'credits': 'x0.79 credits', 'maxInputTokens': 200}]}))
    cache = tmp_path / wb.CACHE
    cache.parent.mkdir(parents=True)
    cache.write_text(json.dumps([
        {'endpoint': 'https://copilot.tencent.com', 'data': {'models': [{'id': 'a', 'credits': 'x0.11 credits', 'maxInputTokens': 110}]}},
        {'data': {'url': 'https://www.workbuddy.ai/api', 'models': [{'id': 'a', 'credits': 'x0.22 credits', 'maxInputTokens': 220}]}},
        {'domain': 'api.codebuddy.ai', 'data': {'models': [{'id': 'a', 'credits': 'x0.33 credits', 'maxInputTokens': 330}]}},
    ]))
    assert [m['tag'] for m in wb.catalog(tmp_path, cli, '--model <model> Currently supported: (a)')[1:]] == ['目录倍率 0.22×']
    assert wb.catalog_windows(tmp_path, cli) == {'a': 220}
    # 同一站点出现多条记录时仍不猜测当前账户。
    cache.write_text(json.dumps([
        {'domain': 'www.workbuddy.ai', 'data': {'models': [{'id': 'a', 'maxInputTokens': 221}]}},
        {'key': 'api.codebuddy.ai', 'data': {'models': [{'id': 'a', 'maxInputTokens': 222}]}},
    ]))
    assert wb.catalog_windows(tmp_path, cli, site='International', domain='other.workbuddy.ai') == {'a': 200}


def test_multi_entry_cache_matches_unique_site(tmp_path):
    cli = tmp_path / 'bin/workbuddy'
    (tmp_path / 'product.json').write_text(json.dumps({'models': []}))
    cache = tmp_path / wb.CACHE
    cache.parent.mkdir(parents=True)
    cache.write_text(json.dumps([
        {'domain': 'www.workbuddy.ai', 'data': {'models': [{'id': 'a', 'maxInputTokens': 100}]}},
        {'endpoint': 'https://copilot.tencent.com', 'data': {'models': [{'id': 'a', 'maxInputTokens': 200}]}},
    ]))
    assert wb.catalog_windows(tmp_path, cli, site='International', domain='account.example.com') == {'a': 100}
    assert wb.catalog_windows(tmp_path, cli, site='China', domain='account.example.com') == {'a': 200}


def test_credit_isolation(tmp_path):
    p = tmp_path / 'session.jsonl'
    def row(role, **pd):
        with p.open('a') as f:
            print(json.dumps(dict(type='message', sessionId=p.stem, timestamp=100, role=role, providerData=dict(conversationRequestId='r', **pd))), file=f)
    row('user'); row('assistant', messageId='old', rawUsage={'credit': 20})
    mark = wb.checkpoint(p)
    row('user'); row('assistant', messageId='new')
    assert wb.turn_credits(p, mark, 100) is None
    row('assistant', messageId='new', rawUsage={'credit': 0})
    assert wb.turn_credits(p, mark, 100) == 0
    for _ in range(2):
        row('assistant', messageId='tool', rawUsage={'credit': 1.37})
    assert wb.turn_credits(p, mark, 100) == 1.37
    assert wb.turn_credits(p, mark, 101) is None
    assert wb.transcript(tmp_path, '/', '../wrong') is None
