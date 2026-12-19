"""cli_discovery 探测结果指纹持久缓存与后台单飞探测测试。"""

from __future__ import annotations

import os
import stat
import subprocess
import time
from pathlib import Path

import pytest

from modules import cli_discovery as cd
from modules.db import HubDatabase


@pytest.fixture()
def db(tmp_path):
    return HubDatabase(tmp_path / "hub.db")


@pytest.fixture()
def fake_bin_dir(tmp_path):
    d = tmp_path / "bin"
    d.mkdir()
    return d


@pytest.fixture(autouse=True)
def _clear_caches():
    with cd._PROBE_CACHE_LOCK:
        cd._PROBE_CACHE.clear()
        cd._PROBE_INFLIGHT.clear()
    cd._SCAN_CACHE.clear()
    yield
    with cd._PROBE_CACHE_LOCK:
        cd._PROBE_CACHE.clear()
        cd._PROBE_INFLIGHT.clear()
    cd._SCAN_CACHE.clear()


def _make_exec(path: Path, content: str) -> str:
    path.write_text(content, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)
    return str(path)


def _gemini_row(result: dict) -> dict:
    return next(row for row in result["items"] if row["id"] == "gemini")


def _isolate_resolver(monkeypatch, mapping: dict[str, str]) -> None:
    def fake_resolve(name, dirs):
        text = str(name or "").strip()
        return mapping.get(text, "")
    monkeypatch.setattr(cd, "_resolve_binary", fake_resolve)


def _wait_for(predicate, timeout: float = 3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.02)
    return predicate()


def test_same_fingerprint_second_scan_and_restart_no_subprocess(db, fake_bin_dir, monkeypatch):
    binary = _make_exec(fake_bin_dir / "gemini", "#!/bin/sh\necho 1.0.0\n")
    _isolate_resolver(monkeypatch, {"gemini": binary})
    calls: list[list[str]] = []

    def fake_run(cmd, *args, **kwargs):
        calls.append(list(cmd))
        return subprocess.CompletedProcess(cmd, 0, stdout="1.0.0\n", stderr="")

    monkeypatch.setattr(cd.subprocess, "run", fake_run)

    first = cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
    row = _wait_for(lambda: (
        _gemini_row(cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)]))
        if _gemini_row(first)["version"] == "" else _gemini_row(first)
    ))
    assert row["version"] == "1.0.0"
    assert calls

    calls.clear()
    second = cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
    assert _gemini_row(second)["version"] == "1.0.0"
    assert calls == []

    # 模拟进程重启：清空内存缓存后从 db setting 恢复，仍零子进程调用。
    with cd._PROBE_CACHE_LOCK:
        cd._PROBE_CACHE.clear()
    cd._SCAN_CACHE.clear()
    restarted = cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
    assert _gemini_row(restarted)["version"] == "1.0.0"
    assert calls == []
    persisted = db.get_setting(cd.PROBE_CACHE_SETTING_KEY)
    assert isinstance(persisted, dict) and persisted.get("entries")


def test_nonforce_new_fingerprint_nonblocking_and_single_flight(db, fake_bin_dir, monkeypatch):
    binary = _make_exec(fake_bin_dir / "gemini", "#!/bin/sh\necho 1.0.0\n")
    _isolate_resolver(monkeypatch, {"gemini": binary})
    probe_calls: list[str] = []

    def slow_probe(target):
        probe_calls.append(target)
        time.sleep(0.4)
        return {"version": "9.9.9", "acp": True}

    monkeypatch.setattr(cd, "_probe", slow_probe)

    started = time.monotonic()
    first = cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
    elapsed = time.monotonic() - started
    assert elapsed < 0.35
    assert _gemini_row(first)["version"] == ""
    assert _gemini_row(first)["installed"] is True

    # 探测仍在后台执行时再次扫描，不重复启动子进程/线程。
    second = cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
    assert _gemini_row(second)["version"] == ""
    assert len(probe_calls) == 1

    def _done():
        if not cd._PROBE_INFLIGHT and cd._PROBE_CACHE:
            return cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
        return None

    done = _wait_for(_done)
    assert done is not None
    assert _gemini_row(done)["version"] == "9.9.9"
    assert _gemini_row(done)["acp"] is True
    assert len(probe_calls) == 1


def test_fingerprint_invalidates_on_mtime_and_size_change(db, fake_bin_dir, monkeypatch):
    binary = _make_exec(fake_bin_dir / "gemini", "#!/bin/sh\necho 1.0.0\n")
    _isolate_resolver(monkeypatch, {"gemini": binary})
    versions = iter(["1.0.0", "2.0.0"])
    probe_calls: list[str] = []

    def fake_probe(target):
        probe_calls.append(target)
        return {"version": next(versions), "acp": False}

    monkeypatch.setattr(cd, "_probe", fake_probe)

    cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
    done = _wait_for(lambda: (
        cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
        if not cd._PROBE_INFLIGHT and cd._PROBE_CACHE else None
    ))
    assert _gemini_row(done)["version"] == "1.0.0"
    first_calls = len(probe_calls)

    # 修改文件内容（size 与 mtime_ns 均变化）后指纹失效，重新探测。
    Path(binary).write_text("#!/bin/sh\necho 2.0.0 changed content\n", encoding="utf-8")
    st = os.stat(binary)
    os.utime(binary, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
    cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
    refreshed = _wait_for(lambda: (
        cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
        if not cd._PROBE_INFLIGHT and len(probe_calls) > first_calls else None
    ))
    assert _gemini_row(refreshed)["version"] == "2.0.0"
    assert len(probe_calls) == first_calls + 1


def test_force_true_sync_probes_and_refreshes_persistent_cache(db, fake_bin_dir, monkeypatch):
    binary = _make_exec(fake_bin_dir / "gemini", "#!/bin/sh\necho 1.0.0\n")
    _isolate_resolver(monkeypatch, {"gemini": binary})
    counter = {"n": 0}

    def fake_probe(target):
        counter["n"] += 1
        return {"version": f"v{counter['n']}", "acp": counter["n"] > 1}

    monkeypatch.setattr(cd, "_probe", fake_probe)

    first = cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)], force=True)
    assert _gemini_row(first)["version"] == "v1"
    assert counter["n"] == 1
    persisted = db.get_setting(cd.PROBE_CACHE_SETTING_KEY)
    assert any(v["version"] == "v1" for v in persisted["entries"].values())

    Path(binary).write_text("#!/bin/sh\necho changed size\n", encoding="utf-8")
    st = os.stat(binary)
    os.utime(binary, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
    second = cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)], force=True)
    assert _gemini_row(second)["version"] == "v2"
    assert _gemini_row(second)["acp"] is True
    assert counter["n"] == 2
    persisted = db.get_setting(cd.PROBE_CACHE_SETTING_KEY)
    assert any(v["version"] == "v2" for v in persisted["entries"].values())


def test_persisted_entry_strict_schema_truncates_version_and_drops_extra_fields(
    db, fake_bin_dir, monkeypatch,
):
    binary = _make_exec(fake_bin_dir / "gemini", "#!/bin/sh\necho 1.0.0\n")
    _isolate_resolver(monkeypatch, {"gemini": binary})
    long_version = "v" * 200

    def fake_probe(target):
        return {"version": long_version, "acp": True,
                "help": "SECRET_HELP_TEXT", "env": {"SECRET": "1"}}

    monkeypatch.setattr(cd, "_probe", fake_probe)
    cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)], force=True)

    persisted = db.get_setting(cd.PROBE_CACHE_SETTING_KEY)
    assert isinstance(persisted, dict)
    entries = persisted.get("entries")
    assert isinstance(entries, dict) and entries
    fp = cd._fingerprint(binary)
    assert fp is not None
    entry = entries[cd._probe_cache_key(fp)]
    assert set(entry.keys()) == {"realpath", "mtime_ns", "size", "version", "acp"}
    assert entry["realpath"] == fp[0]
    assert entry["mtime_ns"] == fp[1]
    assert entry["size"] == fp[2]
    assert entry["version"] == long_version[:120]
    assert len(entry["version"]) == 120
    assert entry["acp"] is True
    serialized = str(persisted)
    assert "SECRET_HELP_TEXT" not in serialized
    assert "SECRET" not in serialized


@pytest.mark.parametrize("corruption", [
    "bad_acp_type",
    "bad_mtime_type",
    "bool_mtime_type",
    "bad_version_type",
    "nul_realpath",
    "extra_field",
    "missing_field",
    "stat_mismatch",
    "missing_file",
])
def test_corrupted_or_stale_persisted_entry_is_rejected_and_reprobed(
    db, fake_bin_dir, monkeypatch, corruption,
):
    binary = _make_exec(fake_bin_dir / "gemini", "#!/bin/sh\necho 1.0.0\n")
    _isolate_resolver(monkeypatch, {"gemini": binary})
    fp = cd._fingerprint(binary)
    assert fp is not None
    entry = {"realpath": fp[0], "mtime_ns": fp[1], "size": fp[2],
             "version": "stale-version", "acp": False}
    if corruption == "bad_acp_type":
        entry["acp"] = "yes"
    elif corruption == "bad_mtime_type":
        entry["mtime_ns"] = str(fp[1])
    elif corruption == "bool_mtime_type":
        entry["mtime_ns"] = True
    elif corruption == "bad_version_type":
        entry["version"] = 123
    elif corruption == "nul_realpath":
        entry["realpath"] = "\x00"
    elif corruption == "extra_field":
        entry["help"] = "SECRET_HELP_TEXT"
    elif corruption == "missing_field":
        entry.pop("version")
    elif corruption == "stat_mismatch":
        entry["mtime_ns"] = fp[1] + 1
    elif corruption == "missing_file":
        entry["realpath"] = str(fake_bin_dir / "does-not-exist")
        entry["mtime_ns"] = 1
        entry["size"] = 1
    key_fp = (entry["realpath"], entry["mtime_ns"], entry["size"])
    db.set_setting(cd.PROBE_CACHE_SETTING_KEY, {
        "entries": {cd._probe_cache_key(key_fp): entry},
    })
    probe_calls: list[str] = []

    def fresh_probe(target):
        probe_calls.append(target)
        return {"version": "fresh-version", "acp": True}

    monkeypatch.setattr(cd, "_probe", fresh_probe)
    first = cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
    # 损坏/失效条目绝不能被采信为缓存命中。
    assert _gemini_row(first)["version"] != "stale-version"
    done = _wait_for(lambda: (
        cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
        if not cd._PROBE_INFLIGHT and probe_calls else None
    ))
    assert done is not None
    assert _gemini_row(done)["version"] == "fresh-version"
    assert _gemini_row(done)["acp"] is True
    assert len(probe_calls) == 1


def test_cache_hit_and_unchanged_probe_never_rewrite_setting(db, fake_bin_dir, monkeypatch):
    binary = _make_exec(fake_bin_dir / "gemini", "#!/bin/sh\necho 1.0.0\n")
    _isolate_resolver(monkeypatch, {"gemini": binary})
    monkeypatch.setattr(cd, "_probe", lambda target: {"version": "1.0.0", "acp": False})
    writes: list[str] = []
    original_set = db.set_setting

    def counting_set(key, value):
        writes.append(key)
        return original_set(key, value)

    monkeypatch.setattr(db, "set_setting", counting_set)

    cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)], force=True)
    assert writes.count(cd.PROBE_CACHE_SETTING_KEY) == 1

    # 同指纹同结果强制探测：不重复写库。
    writes.clear()
    cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)], force=True)
    assert writes == []

    # 缓存命中扫描：不重复写库。
    writes.clear()
    cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
    assert writes == []

    # 清空内存后从持久缓存恢复的命中扫描：同样不写库。
    writes.clear()
    with cd._PROBE_CACHE_LOCK:
        cd._PROBE_CACHE.clear()
    cd._SCAN_CACHE.clear()
    result = cd.scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
    assert _gemini_row(result)["version"] == "1.0.0"
    assert writes == []


def test_probe_text_uses_devnull_stdin_and_short_timeout(monkeypatch):
    captured: dict = {}

    def fake_run(cmd, *args, **kwargs):
        captured.update(kwargs)
        return subprocess.CompletedProcess(cmd, 0, stdout="1.0.0\n", stderr="")

    monkeypatch.setattr(cd.subprocess, "run", fake_run)
    assert cd._probe_text("/bin/echo", "--version") == "1.0.0"
    assert captured.get("stdin") is subprocess.DEVNULL
    assert captured.get("timeout") == cd._PROBE_TIMEOUT
    assert cd._PROBE_TIMEOUT <= 2.0
