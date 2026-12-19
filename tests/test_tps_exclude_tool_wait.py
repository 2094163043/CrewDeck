import modules.cli_runners as cli_runners
from modules.cli_runners import StreamTurnAccumulator


class FakeClock:
    def __init__(self, start=1000.0):
        self.now = start

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


def _telemetry_tps(acc):
    metrics = acc.build_telemetry(
        model='test-model', user_prompt='u', final_prompt='f', duration_ms=1,
        finished=True,
    )
    return metrics.get('estimated_body_tps')


def _stream_ascii(acc, clock, chunks, step=0.2):
    for index in range(chunks):
        if index:
            clock.advance(step)
        acc.content += 'abcdefghij'


def test_continuous_stream_tps_accurate(monkeypatch):
    clock = FakeClock()
    monkeypatch.setattr(cli_runners.time, 'perf_counter', clock)
    acc = StreamTurnAccumulator('custom_test')
    _stream_ascii(acc, clock, 10)
    tps = _telemetry_tps(acc)
    # 9 个间隔 * 0.2s，每片 10 个 ASCII 字符权重 10/3.8
    expected = round((9 * 10 / 3.8) / (9 * 0.2), 1)
    assert tps == expected
    assert tps > 10


def test_tool_execution_time_excluded_from_tps(monkeypatch):
    clock = FakeClock()
    monkeypatch.setattr(cli_runners.time, 'perf_counter', clock)
    acc = StreamTurnAccumulator('custom_test')
    _stream_ascii(acc, clock, 10)
    clock.advance(0.2)
    acc.upsert_tool('tool-1', 'Shell: sleep 600', status='running')
    clock.advance(600)
    acc.upsert_tool('tool-1', '', status='done', output='ok')
    clock.advance(0.2)
    _stream_ascii(acc, clock, 10)
    tps = _telemetry_tps(acc)
    # 两段各 9 个有效间隔，共 18*0.2s；工具 600s 不计入
    expected = round((18 * 10 / 3.8) / (18 * 0.2), 1)
    assert tps == expected
    assert tps > 10


def test_thinking_time_excluded_from_tps(monkeypatch):
    clock = FakeClock()
    monkeypatch.setattr(cli_runners.time, 'perf_counter', clock)
    acc = StreamTurnAccumulator('custom_test')
    _stream_ascii(acc, clock, 10)
    clock.advance(0.2)
    acc.append_thinking('先分析一下这个问题')
    clock.advance(120)
    acc.append_thinking('继续分析')
    clock.advance(0.2)
    _stream_ascii(acc, clock, 10)
    tps = _telemetry_tps(acc)
    expected = round((18 * 10 / 3.8) / (18 * 0.2), 1)
    assert tps == expected
    assert tps > 10


def test_long_body_gap_without_tool_event_excluded(monkeypatch):
    clock = FakeClock()
    monkeypatch.setattr(cli_runners.time, 'perf_counter', clock)
    acc = StreamTurnAccumulator('custom_test')
    _stream_ascii(acc, clock, 5)
    # 模拟等待用户审批/外部回调：无工具事件但正文流中断 30s
    clock.advance(30)
    _stream_ascii(acc, clock, 5)
    tps = _telemetry_tps(acc)
    # 4 + 4 个有效间隔，30s 空白不计入
    expected = round((8 * 10 / 3.8) / (8 * 0.2), 1)
    assert tps == expected
    assert tps > 10
