"""宿主机指标采集（host_metrics）单测：/proc 采样、阈值判定、缓存与负载提示。"""

from __future__ import annotations

import pytest

from modules import host_metrics


class _FakeUsage:
    """模拟 shutil.disk_usage 返回的用量三元组。"""

    def __init__(self, total: int, used: int, free: int) -> None:
        self.total = total
        self.used = used
        self.free = free


def _patch_sources(
    monkeypatch: pytest.MonkeyPatch,
    *,
    loadavg: tuple[float, float, float] | None,
    meminfo: tuple[float, float] | None,
    disk_path: str = "/",
    disk: _FakeUsage | None = None,
    cpu_count: int = 4,
    fail_disk: bool = False,
) -> None:
    """把 host_metrics 的底层采集源全部替换为可控桩。"""
    monkeypatch.setattr(host_metrics, "_read_loadavg", lambda: loadavg)
    monkeypatch.setattr(host_metrics, "_read_meminfo_mb", lambda: meminfo)
    monkeypatch.setattr(host_metrics, "_pick_disk_path", lambda: disk_path)
    monkeypatch.setattr(host_metrics, "_cpu_count", lambda: cpu_count)
    if fail_disk:
        def _raise(path: str) -> _FakeUsage:
            raise OSError("模拟磁盘读取失败")
        monkeypatch.setattr(host_metrics, "disk_usage", _raise)
    else:
        monkeypatch.setattr(host_metrics, "disk_usage", lambda path: disk)


REQUIRED_KEYS = {
    "ts", "cpu_count", "load_1m", "load_5m", "load_15m", "load_ratio",
    "mem_total_mb", "mem_avail_mb", "mem_used_pct",
    "disk_path", "disk_total_gb", "disk_free_gb", "disk_used_pct",
    "status", "warnings",
}


def test_host_metrics_normal_status_and_notice_empty(monkeypatch: pytest.MonkeyPatch) -> None:
    """资源充裕时应判定为 ok，warnings 为空，负载提示为零 token 空串。"""
    _patch_sources(
        monkeypatch,
        loadavg=(1.0, 2.0, 3.0),
        meminfo=(16384.0, 12288.0),  # 已用 25%
        disk=_FakeUsage(100 * 2**30, 40 * 2**30, 60 * 2**30),  # 已用 40%
        cpu_count=4,
    )
    metrics = host_metrics.get_host_metrics(cache_ttl=60.0, force=True)
    assert REQUIRED_KEYS.issubset(metrics.keys())
    assert metrics["status"] == "ok"
    assert metrics["warnings"] == []
    assert metrics["cpu_count"] == 4
    assert metrics["load_1m"] == 1.0 and metrics["load_5m"] == 2.0 and metrics["load_15m"] == 3.0
    assert metrics["load_ratio"] == 0.5  # 2.0 / 4
    assert metrics["mem_total_mb"] == 16384.0 and metrics["mem_avail_mb"] == 12288.0
    assert metrics["mem_used_pct"] == 25.0
    assert metrics["disk_path"] == "/" and metrics["disk_used_pct"] == 40.0
    assert metrics["disk_total_gb"] == 100.0 and metrics["disk_free_gb"] == 60.0
    # ok 状态：提示词零开销
    assert host_metrics.build_agent_load_notice(metrics) == ""


def test_host_metrics_warn_status_and_notice(monkeypatch: pytest.MonkeyPatch) -> None:
    """内存/磁盘/负载同时越过预警阈值时判定为 warn，提示包含关键数字。"""
    _patch_sources(
        monkeypatch,
        loadavg=(1.6, 1.6, 1.6),
        meminfo=(8192.0, 1310.72),  # 已用 84% >= 82，可用约 1.28 GiB
        disk=_FakeUsage(100 * 2**30, 86 * 2**30, 14 * 2**30),  # 已用 86% >= 85
        cpu_count=1,
    )
    metrics = host_metrics.get_host_metrics(cache_ttl=60.0, force=True)
    assert metrics["status"] == "warn"
    assert metrics["load_ratio"] == 1.6
    assert metrics["mem_used_pct"] == 84.0
    assert metrics["disk_used_pct"] == 86.0
    # 命中的每项阈值都应写入 warnings
    assert len(metrics["warnings"]) >= 3
    notice = host_metrics.build_agent_load_notice(metrics)
    assert notice.startswith("[宿主机资源提示]")
    assert "内存已用 84%" in notice
    assert "请控制并发构建/测试规模" in notice


def test_host_metrics_critical_status_and_notice(monkeypatch: pytest.MonkeyPatch) -> None:
    """任一指标越过危急阈值即判定为 critical，提示升级为「立即」措辞。"""
    _patch_sources(
        monkeypatch,
        loadavg=(2.6, 2.6, 2.6),
        meminfo=(8192.0, 737.28),  # 已用 91% >= 90 且可用 737.28 MiB <= 768
        disk=_FakeUsage(100 * 2**30, 94 * 2**30, 6 * 2**30),  # 已用 94% >= 93
        cpu_count=1,
    )
    metrics = host_metrics.get_host_metrics(cache_ttl=60.0, force=True)
    assert metrics["status"] == "critical"
    notice = host_metrics.build_agent_load_notice(metrics)
    assert notice.startswith("[宿主机资源提示]")
    assert "请立即降低并发" in notice
    assert "避免大内存操作" in notice


def test_host_metrics_warn_threshold_mem_avail_only(monkeypatch: pytest.MonkeyPatch) -> None:
    """使用率未达 82% 但可用内存 <= 1536 MiB 时也应触发 warn。"""
    _patch_sources(
        monkeypatch,
        loadavg=(0.2, 0.2, 0.2),
        meminfo=(8000.0, 1500.0),  # 已用约 81.25% < 82，但可用 1500 MiB <= 1536
        disk=_FakeUsage(100 * 2**30, 10 * 2**30, 90 * 2**30),
        cpu_count=8,
    )
    metrics = host_metrics.get_host_metrics(cache_ttl=60.0, force=True)
    assert metrics["status"] == "warn"
    assert metrics["mem_used_pct"] == pytest.approx(81.25, abs=0.1)
    assert any("可用内存" in w for w in metrics["warnings"])


def test_host_metrics_degrades_gracefully_without_proc(monkeypatch: pytest.MonkeyPatch) -> None:
    """非 Linux / /proc 不可读 / 磁盘读取失败时优雅降级不报错。"""
    _patch_sources(monkeypatch, loadavg=None, meminfo=None, fail_disk=True)
    metrics = host_metrics.get_host_metrics(cache_ttl=60.0, force=True)
    assert metrics["status"] == "ok"  # 无任何可判定数据时不误报
    assert metrics["load_1m"] is None and metrics["load_ratio"] is None
    assert metrics["mem_total_mb"] is None and metrics["mem_used_pct"] is None
    assert metrics["disk_total_gb"] is None
    assert len(metrics["warnings"]) == 3  # loadavg / meminfo / disk 三条降级说明
    assert host_metrics.build_agent_load_notice(metrics) == ""


def test_host_metrics_cache_ttl_and_force(monkeypatch: pytest.MonkeyPatch) -> None:
    """缓存 TTL 内复用采样结果；force=True 跳过缓存；返回值为深拷贝。"""
    calls = {"n": 0}

    def _loadavg() -> tuple[float, float, float]:
        calls["n"] += 1
        return (0.1, 0.1, 0.1)

    _patch_sources(
        monkeypatch,
        loadavg=None,
        meminfo=(16384.0, 12288.0),
        disk=_FakeUsage(100 * 2**30, 40 * 2**30, 60 * 2**30),
    )
    monkeypatch.setattr(host_metrics, "_read_loadavg", _loadavg)

    first = host_metrics.get_host_metrics(cache_ttl=60.0, force=True)
    assert calls["n"] == 1
    # TTL 内命中缓存，不再触发采集
    second = host_metrics.get_host_metrics(cache_ttl=60.0)
    assert calls["n"] == 1
    assert second == first
    # force=True 强制重新采样（ts 时间戳会更新，其余指标应一致）
    third = host_metrics.get_host_metrics(cache_ttl=60.0, force=True)
    assert calls["n"] == 2
    assert {k: v for k, v in third.items() if k != "ts"} == {k: v for k, v in first.items() if k != "ts"}
    assert third["ts"] >= first["ts"]
    # 缓存命中返回副本，外部修改不会污染缓存
    second["status"] = "critical"
    fourth = host_metrics.get_host_metrics(cache_ttl=60.0)
    assert fourth["status"] == "ok"


def test_build_agent_load_notice_pulls_metrics_when_absent(monkeypatch: pytest.MonkeyPatch) -> None:
    """metrics 缺省时自动采集；warn 提示遵循约定格式并给出内存剩余 GiB。"""
    monkeypatch.setattr(
        host_metrics,
        "get_host_metrics",
        lambda: {
            "status": "warn",
            "mem_used_pct": 88.0,
            "mem_avail_mb": 1126.4,  # 1.1 GiB
            "disk_used_pct": None,
            "disk_free_gb": None,
            "load_ratio": None,
        },
    )
    notice = host_metrics.build_agent_load_notice()
    assert notice.startswith("[宿主机资源提示]")
    assert "内存已用 88%" in notice
    assert "剩余 1.1 GiB" in notice
    assert notice.endswith("避免大内存操作。")
