"""P2 正向提速专项回归：orjson 快速 JSON 响应与 WAL PASSIVE 检查点。"""
from __future__ import annotations

import asyncio
import json
import platform
import sqlite3
import time
from pathlib import Path

import pytest

from modules import fast_json
from modules.db import HubDatabase
from modules.fast_json import FastORJSONResponse, fast_dumps_bytes, fast_dumps_str


def test_orjson_installed_as_native_aarch64_extension():
    """orjson 必须真实安装，且为原生 aarch64 扩展而非纯 Python 替身。"""
    orjson = pytest.importorskip("orjson")
    assert fast_json.orjson is orjson
    major, minor = (int(part) for part in orjson.__version__.split(".")[:2])
    assert (major, minor) >= (3, 10)
    # 新版 orjson 以包形式分发，原生扩展位于包内的 orjson*.so。
    import orjson.orjson as native_module

    so_path = Path(native_module.__file__)
    assert so_path.suffix == ".so"
    assert so_path.read_bytes()[:4] == b"\x7fELF"
    if platform.machine() == "aarch64":
        assert "aarch64" in so_path.name


def test_fast_response_serializes_chinese_nested_and_int_keys():
    """中文、嵌套结构与数字 key 均可正确编码，状态码与响应头保持不变。"""
    payload = {
        "标题": "中文内容",
        "嵌套": {"列表": [1, 2.5, None, True], "对象": {"k": "值"}},
        7: "数字键",
    }
    response = FastORJSONResponse(payload, status_code=201, headers={"X-Trace": "abc123"})
    assert response.status_code == 201
    assert response.headers["x-trace"] == "abc123"
    assert response.headers["content-type"].startswith("application/json")
    assert isinstance(response.body, bytes)
    # 中文应以 UTF-8 原样输出，而不是 \uXXXX 转义。
    assert "中文内容".encode("utf-8") in response.body
    assert b"\\u4e2d" not in response.body
    decoded = json.loads(response.body)
    assert decoded == {
        "标题": "中文内容",
        "嵌套": {"列表": [1, 2.5, None, True], "对象": {"k": "值"}},
        "7": "数字键",
    }


def test_fast_dumps_nan_infinity_encoded_as_null():
    """NaN/Infinity 由 orjson 编码为 RFC 8259 合法的 null，可正常解码。"""
    payload = {"nan": float("nan"), "inf": float("inf"), "neg": float("-inf")}
    text = fast_dumps_str(payload)
    assert "null" in text
    assert "NaN" not in text
    assert "Infinity" not in text
    assert json.loads(text) == {"nan": None, "inf": None, "neg": None}

    response = FastORJSONResponse(payload)
    assert json.loads(response.body) == {"nan": None, "inf": None, "neg": None}

    huge = 10 ** 30
    assert json.loads(fast_dumps_str({"n": huge}))["n"] == huge

    with pytest.raises(TypeError):
        fast_dumps_bytes({"bad": object()})


def test_fast_dumps_faster_than_stdlib_for_large_payload():
    """典型 2000 条中文列表字典：orjson 热路径需显著快于标准库。"""
    payload = [
        {
            "id": index,
            "标题": f"中文标题-{index}",
            "描述": "这是用于性能基准的中文描述文本",
            "数值": index * 1.5,
            "启用": index % 2 == 0,
        }
        for index in range(2000)
    ]

    def stdlib_encode(value):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    # 预热，避免首次导入与内存分配影响计时。
    fast_dumps_bytes(payload)
    stdlib_encode(payload)

    def measure(encoder, rounds=7):
        samples = []
        for _ in range(rounds):
            started = time.perf_counter()
            encoder(payload)
            samples.append(time.perf_counter() - started)
        return min(samples)

    fast_elapsed = measure(fast_dumps_bytes)
    stdlib_elapsed = measure(stdlib_encode)
    speedup = stdlib_elapsed / fast_elapsed
    print(
        f"\n[性能基准] 2000 条中文记录：orjson={fast_elapsed * 1000:.3f}ms, "
        f"stdlib={stdlib_elapsed * 1000:.3f}ms, 加速比={speedup:.2f}x"
    )
    assert json.loads(fast_dumps_bytes(payload)) == payload
    assert speedup >= 1.5, f"orjson 加速不足：{speedup:.2f}x"


def test_fast_dumps_bytes_and_str_types():
    """两个编码入口分别返回 bytes 与 str，且内容一致。"""
    payload = {"中文": [1, {"n": 2}]}
    raw = fast_dumps_bytes(payload)
    text = fast_dumps_str(payload)
    assert isinstance(raw, bytes)
    assert isinstance(text, str)
    assert raw == text.encode("utf-8")
    assert json.loads(raw) == payload


@pytest.fixture
def api_client(tmp_path, monkeypatch):
    """构建完整 API 应用，验证默认响应类已切换为 FastORJSONResponse。"""
    from modules import http_routes
    from modules.cli_runners import ThreadRunManager
    from modules.exit_proxy import LocalExitProxyRouter

    db = HubDatabase(tmp_path / "orjson-api.db")
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)

    async def empty(**kwargs):
        return []

    monkeypatch.setattr(runner, "inspect_engines_status", empty)
    monkeypatch.setattr(router, "list_exits_with_status", empty)
    app = http_routes.build_api_app(db, router, runner)
    assert app.router.default_response_class is FastORJSONResponse
    from fastapi.testclient import TestClient

    try:
        with TestClient(
            app,
            client=("127.0.0.1", 50000),
            headers={"x-tailai-admin-node": "1"},
        ) as client:
            yield client, db
    finally:
        db.close()


def test_api_default_response_uses_fast_json(api_client):
    """真实路由返回 dict 时走快速编码，中文不转义且解析结果不变。"""
    client, db = api_client
    db.create_thread("中文线程标题")
    response = client.get("/api/threads")
    assert response.status_code == 200
    assert "中文线程标题".encode("utf-8") in response.content
    assert b"\\u4e2d" not in response.content
    titles = [item["title"] for item in response.json()["threads"]]
    assert "中文线程标题" in titles


def test_wal_checkpoint_skips_without_wal(tmp_path):
    """只读实例与 WAL 不存在的场景零开销跳过。"""
    absent = HubDatabase(tmp_path / "absent.db", initialize=False)
    assert absent.wal_checkpoint_passive() == {
        "skipped": True,
        "reason": "no_wal",
        "wal_bytes": 0,
    }

    db = HubDatabase(tmp_path / "readonly.db")
    try:
        db.create_thread("只读跳过")
        ro = HubDatabase(tmp_path / "readonly.db", read_only=True, initialize=False)
        try:
            assert ro.wal_checkpoint_passive(min_wal_bytes=1) == {
                "skipped": True,
                "reason": "no_wal",
                "wal_bytes": 0,
            }
        finally:
            ro.close()
    finally:
        db.close()


def test_wal_checkpoint_below_threshold_skips(tmp_path):
    """WAL 小于阈值时不执行任何 checkpoint。"""
    db = HubDatabase(tmp_path / "threshold.db")
    try:
        db.create_thread("低于阈值")
        wal_path = Path(f"{db.db_path}-wal")
        assert wal_path.exists()
        size = wal_path.stat().st_size
        result = db.wal_checkpoint_passive()
        assert result == {"skipped": True, "reason": "below_threshold", "wal_bytes": size}
    finally:
        db.close()


def test_wal_checkpoint_passive_success_and_fields(tmp_path):
    """超过阈值后成功执行 PASSIVE checkpoint，返回字段完整。"""
    db = HubDatabase(tmp_path / "checkpoint.db")
    try:
        for index in range(200):
            db.create_thread(f"线程 {index} " + "x" * 200)
        wal_path = Path(f"{db.db_path}-wal")
        assert wal_path.exists()

        result = db.wal_checkpoint_passive(min_wal_bytes=1)
        assert result["skipped"] is False
        for key in ("wal_bytes_before", "wal_bytes_after", "busy",
                    "log_frames", "checkpointed_frames"):
            assert key in result
        assert result["busy"] == 0
        assert result["wal_bytes_before"] >= 1
        assert result["wal_bytes_after"] >= 0
        assert result["checkpointed_frames"] <= result["log_frames"]
    finally:
        db.close()


def test_wal_checkpoint_does_not_block_reader_or_change_data_version(tmp_path):
    """并发只读事务下 PASSIVE 不阻塞、不抛错，也不改变 data_version 观测语义。"""
    db = HubDatabase(tmp_path / "reader.db")
    ro_conn = None
    try:
        db.create_thread("并发读事务 " + "y" * 500)
        db.poll_peer_state()
        version_before = db._observer_data_version_locked()

        ro_conn = sqlite3.connect(str(db.db_path), timeout=1.0)
        ro_conn.execute("BEGIN")
        assert ro_conn.execute("SELECT COUNT(*) FROM threads").fetchone()[0] >= 1

        started = time.monotonic()
        result = db.wal_checkpoint_passive(min_wal_bytes=1)
        elapsed = time.monotonic() - started
        assert result["skipped"] is False
        assert elapsed < 2.0, f"PASSIVE checkpoint 阻塞了 {elapsed:.3f}s"
        # 只读事务仍可继续查询，说明检查点未阻塞或破坏读连接。
        assert ro_conn.execute("SELECT COUNT(*) FROM threads").fetchone()[0] >= 1

        version_after = db._observer_data_version_locked()
        assert version_before == version_after
    finally:
        if ro_conn is not None:
            ro_conn.rollback()
            ro_conn.close()
        db.close()


def test_wal_checkpoint_interval_env(monkeypatch):
    """环境变量可配置间隔，非法值回退默认，<=0 表示关闭。"""
    from app import WAL_CHECKPOINT_DEFAULT_INTERVAL_SEC, _wal_checkpoint_interval_sec

    monkeypatch.delenv("HUB_WAL_CHECKPOINT_INTERVAL_SEC", raising=False)
    assert _wal_checkpoint_interval_sec() == WAL_CHECKPOINT_DEFAULT_INTERVAL_SEC
    monkeypatch.setenv("HUB_WAL_CHECKPOINT_INTERVAL_SEC", "30")
    assert _wal_checkpoint_interval_sec() == 30.0
    monkeypatch.setenv("HUB_WAL_CHECKPOINT_INTERVAL_SEC", "0")
    assert _wal_checkpoint_interval_sec() == 0.0
    monkeypatch.setenv("HUB_WAL_CHECKPOINT_INTERVAL_SEC", "not-a-number")
    assert _wal_checkpoint_interval_sec() == WAL_CHECKPOINT_DEFAULT_INTERVAL_SEC


def test_app_wal_checkpoint_loop_starts_and_cancels_cleanly():
    """后台 WAL 检查点循环可正常启动，取消时干净退出且不抛异常。"""
    from app import _wal_checkpoint_loop

    class FakeDB:
        def __init__(self):
            self.calls = 0

        def wal_checkpoint_passive(self):
            self.calls += 1
            return {"skipped": True, "reason": "below_threshold", "wal_bytes": 0}

    async def scenario():
        fake = FakeDB()
        task = asyncio.create_task(_wal_checkpoint_loop(fake, 0.02))
        await asyncio.sleep(0.08)
        assert fake.calls >= 1
        assert not task.done()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert task.cancelled()

    asyncio.run(scenario())
