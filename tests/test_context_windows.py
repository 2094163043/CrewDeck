import json

from modules.cli_runners import StreamTurnAccumulator
from modules.db import HubDatabase
from modules.usage_core import (AGY_DEFAULT_AUTO_COMPACT_TOKENS, AGY_MIN_AUTO_COMPACT_TOKENS,
                                  AGY_THEORETICAL_MAX_TOKENS, MODEL_CONTEXT_WINDOWS,
                                  build_agy_auto_compact_override_env, context_catalog,
                                  get_agy_auto_compact_tokens, parse_agy_auto_compact_tokens)


def test_only_exact_selected_model_reports():
    acc = StreamTurnAccumulator('claude', model='A')
    def feed(acc, rows):
        acc.feed_line(json.dumps({'modelUsage': {k: {'contextWindow': v} for k, v in rows.items()}}))
    feed(acc, {'B': 8000})
    assert acc.context_window == 0
    feed(acc, {'A': '24000', 'B': 8000})
    for bad in [True, -1, 0, 2.5, 'n/a', 2**60]:
        feed(acc, {'A': bad})
    assert acc.context_window == 24000
    unnamed = StreamTurnAccumulator('claude')
    feed(unnamed, {'A': 10000, '': 999})
    assert unnamed.context_window == 0


def test_catalog_is_scoped_and_persistent(tmp_path, monkeypatch):
    path = tmp_path / 'test.db'
    db = HubDatabase(path)
    monkeypatch.setitem(MODEL_CONTEXT_WINDOWS, 'custom_1', {'A': 14000, 'B': 16000})
    db.save_reported_window('custom_1', 'A', 24000)
    db.save_reported_window('custom_2', 'A', 8000)
    db.close()
    data = context_catalog(HubDatabase(path))
    assert data['models']['custom_1'] == {'A': dict(tokens=24000, source='reported'), 'B': dict(tokens=16000, source='configured')}
    assert data['models']['custom_2'] == {'A': dict(tokens=8000, source='reported')}
    assert data['fallback'] == 200000 and data['defaults']['codex'] == 272000


def test_workbuddy_window_sources(tmp_path, monkeypatch):
    from modules import usage_core, workbuddy_models

    binary = tmp_path / 'bin' / 'cli'
    cache = tmp_path / workbuddy_models.CACHE
    cache.parent.mkdir(parents=True)
    def rows(**sizes):
        return {'models': [dict(id=model, maxInputTokens=size) for model, size in sizes.items()]}
    (tmp_path / 'product.json').write_text(json.dumps(rows(A=100, B=200, C=300, D=400)))
    account = {'data': rows(A=101, B=True, E=0, F=2.5, G='123')}
    cache.write_text(json.dumps([account, account]))
    assert workbuddy_models.catalog_windows(tmp_path, binary)['A'] == 100
    cache.write_text(json.dumps([account]))
    monkeypatch.setattr(usage_core, 'HOME_DIR', tmp_path)
    monkeypatch.setitem(usage_core.ENGINE_SPECS, 'workbuddy', {'binary': str(binary)})
    monkeypatch.setitem(MODEL_CONTEXT_WINDOWS, 'workbuddy', {'C': 301, 'D': 401, 'E': 501})
    db = HubDatabase(tmp_path / 'windows.db')
    try:
        db.save_reported_window('workbuddy', 'D', 402)
        # 原生目录覆盖静态表，运行时上报再覆盖全部；仅静态表存在的项保留 configured。
        assert context_catalog(db)['models']['workbuddy'] == {
            'A': dict(tokens=101, source='catalog'), 'B': dict(tokens=200, source='catalog'),
            'C': dict(tokens=300, source='catalog'), 'D': dict(tokens=402, source='reported'),
            'E': dict(tokens=501, source='configured')}
    finally:
        db.close()


def test_pi_reported_128k_not_dropped(tmp_path, monkeypatch):
    """上游实报的 128k 必须以 reported 覆盖目录值，不再按旧缺省特判丢弃。"""
    from modules import usage_core

    monkeypatch.setattr(usage_core.gb, 'pi_catalog_windows', lambda db: {'pi-3': 200_000})
    db = HubDatabase(tmp_path / 'pi.db')
    try:
        db.save_reported_window('pi', 'pi-3', 128_000)
        assert context_catalog(db)['models']['pi']['pi-3'] == dict(tokens=128_000, source='reported')
    finally:
        db.close()


def test_parse_agy_auto_compact_tokens():
    for value, expected in (
        (None, 512_000), ('', 512_000), (0, 512_000), ('0', 512_000), ('default', 512_000),
        ('256k', 256_000), ('1.05M', 1_048_576), (640, 640_000), ('640', 640_000),
        (1, 64_000), (0.5, 64_000), (2_000_000, 1_048_576), (64_000, 64_000),
    ):
        assert parse_agy_auto_compact_tokens(value) == expected, value
    assert AGY_DEFAULT_AUTO_COMPACT_TOKENS == 512_000
    assert AGY_MIN_AUTO_COMPACT_TOKENS == 64_000
    assert AGY_THEORETICAL_MAX_TOKENS == 1_048_576
    for value in (True, False, {}, [], '乱码', -1, float('nan'), float('inf'), '0k', '-1m'):
        assert parse_agy_auto_compact_tokens(value) is None, value


def test_agy_catalog_keeps_theoretical_reported_window(tmp_path):
    db = HubDatabase(tmp_path / 'agy-window.db')
    try:
        model = 'gemini-4-neon-xhigh'
        db.save_reported_window('agy', model, 1_048_576)
        data = context_catalog(db)
        assert data['defaults']['agy'] == data['agy_auto_compact_tokens'] == 512_000
        assert data['agy_theoretical_tokens'] == 1_048_576
        assert data['models']['agy'][model] == dict(
            tokens=512_000, theoretical_tokens=1_048_576, source='reported')
        # 数据库原表始终忠实保存上游理论容量，不随压缩档位变化。
        assert dict(db.reported_windows()[0])['tokens'] == 1_048_576
        db.set_setting('ui_prefs', {'agy_auto_compact_tokens': 900_000})
        assert get_agy_auto_compact_tokens(db) == 900_000
        assert context_catalog(db)['models']['agy'][model] == dict(
            tokens=900_000, theoretical_tokens=1_048_576, source='reported')
        db.set_setting('ui_prefs', {'agy_auto_compact_tokens': 1_048_576})
        assert context_catalog(db)['models']['agy'][model]['tokens'] == 1_048_576
        db.set_setting('ui_prefs', {})
        db.save_reported_window('agy', 'gemini-small-high', 200_000)
        assert context_catalog(db)['models']['agy']['gemini-small-high']['tokens'] == 200_000
        db.set_setting('model_metadata_overrides', {'agy': {model: {'context_window': 300_000}}})
        assert context_catalog(db)['models']['agy'][model] == dict(
            tokens=300_000, theoretical_tokens=1_048_576, source='override')
    finally:
        db.close()


def test_agy_auto_compact_override_env(tmp_path):
    db = HubDatabase(tmp_path / 'agy-env.db')
    try:
        assert build_agy_auto_compact_override_env(None) is None
        assert build_agy_auto_compact_override_env(db, 'gemini-small-high') is None
        db.set_setting('ui_prefs', {'agy_auto_compact_tokens': 768_000})
        assert build_agy_auto_compact_override_env(db, 'unknown') == '768000'
        db.save_reported_window('agy', 'gemini-small-high', 200_000)
        assert build_agy_auto_compact_override_env(db, 'gemini-small-xhigh') == '200000'
        assert build_agy_auto_compact_override_env(db, 'Gemini-Small-XHigh') == '200000'
        db.set_setting('ui_prefs', {'agy_auto_compact_tokens': True})
        assert build_agy_auto_compact_override_env(db) is None
    finally:
        db.close()
