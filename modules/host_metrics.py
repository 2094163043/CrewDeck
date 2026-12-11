"""宿主机资源指标零第三方依赖采集：/proc 负载与内存、磁盘用量、阈值状态判定与代理负载提示。

仅使用 Python 标准库（os / shutil / threading / time / copy），
非 Linux 或 /proc 不可读环境一律优雅降级（对应字段置 None 并记录 warnings），绝不抛错。
"""

from __future__ import annotations

import copy
import os
import threading
import time
from shutil import disk_usage

# /proc 采样文件路径（非 Linux 环境通常不存在，读取失败时按降级处理）
PROC_LOADAVG_PATH = "/proc/loadavg"
PROC_MEMINFO_PATH = "/proc/meminfo"

# ---- 预警（warn）阈值 ----
WARN_MEM_USED_PCT = 82.0    # 内存使用率百分比下限
WARN_MEM_AVAIL_MB = 1536.0  # 可用内存下限（MiB）
WARN_DISK_USED_PCT = 85.0   # 磁盘使用率百分比下限
WARN_DISK_FREE_GB = 5.0     # 磁盘剩余空间下限（GiB）
WARN_LOAD_RATIO = 1.5       # 负载比（5 分钟平均负载 / CPU 核数）下限

# ---- 危急（critical）阈值 ----
CRIT_MEM_USED_PCT = 90.0    # 内存使用率危急下限
CRIT_MEM_AVAIL_MB = 768.0   # 可用内存危急下限（MiB）
CRIT_DISK_USED_PCT = 93.0   # 磁盘使用率危急下限
CRIT_DISK_FREE_GB = 2.0     # 磁盘剩余空间危急下限（GiB）
CRIT_LOAD_RATIO = 2.5       # 负载比危急下限

# 模块级采集缓存：短 TTL 内复用同一次采样结果，避免子代理批量启动时重复读 /proc
_METRICS_CACHE: dict | None = None
_METRICS_CACHE_TS: float = 0.0
_METRICS_CACHE_LOCK = threading.Lock()


def _read_loadavg() -> tuple[float, float, float] | None:
    """读取 /proc/loadavg 的 1/5/15 分钟平均负载；不可用时返回 None。"""
    try:
        with open(PROC_LOADAVG_PATH, "r", encoding="utf-8") as fh:
            parts = fh.read().split()
        if len(parts) < 3:
            return None
        return float(parts[0]), float(parts[1]), float(parts[2])
    except (OSError, ValueError, IndexError):
        return None


def _read_meminfo_mb() -> tuple[float, float] | None:
    """读取 /proc/meminfo，返回 (总内存 MiB, 可用内存 MiB)；不可用时返回 None。"""
    try:
        fields: dict[str, float] = {}
        with open(PROC_MEMINFO_PATH, "r", encoding="utf-8") as fh:
            for line in fh:
                key, sep, rest = line.partition(":")
                if not sep:
                    continue
                tokens = rest.split()
                if not tokens:
                    continue
                try:
                    fields[key.strip()] = float(tokens[0])
                except ValueError:
                    continue
        total_kb = fields.get("MemTotal")
        avail_kb = fields.get("MemAvailable")
        if avail_kb is None:
            # 老内核无 MemAvailable 时，用 MemFree + Buffers + Cached 近似估算
            free_kb = fields.get("MemFree")
            if free_kb is not None:
                avail_kb = free_kb + fields.get("Buffers", 0.0) + fields.get("Cached", 0.0)
        if total_kb is None or avail_kb is None:
            return None
        # /proc/meminfo 数值单位为 kB，换算为 MiB
        return total_kb / 1024.0, avail_kb / 1024.0
    except OSError:
        return None


def _cpu_count() -> int:
    """逻辑 CPU 核数；读取异常时回退 1，避免负载比除零。"""
    try:
        return max(1, int(os.cpu_count() or 1))
    except Exception:
        return 1


def _pick_disk_path() -> str:
    """优先统计 /data 数据盘用量；该目录不存在时回退根分区。"""
    return "/data" if os.path.isdir("/data") else "/"


def _collect_metrics() -> dict:
    """执行一次真实采集并完成阈值判定，返回标准指标字典（不含缓存层）。"""
    now = time.time()
    cpu_count = _cpu_count()
    warnings: list[str] = []

    # 1) 系统负载
    loads = _read_loadavg()
    if loads is None:
        warnings.append("无法读取 /proc/loadavg（非 Linux 或权限受限）")
        load_1m = load_5m = load_15m = None
        load_ratio = None
    else:
        load_1m, load_5m, load_15m = loads
        # 负载比取 5 分钟平均负载，比 1 分钟更能反映持续性压力
        load_ratio = round(load_5m / max(1, cpu_count), 2)

    # 2) 内存
    mem = _read_meminfo_mb()
    if mem is None:
        warnings.append("无法读取 /proc/meminfo（非 Linux 或权限受限）")
        mem_total_mb = mem_avail_mb = mem_used_pct = None
    else:
        mem_total_mb = round(mem[0], 1)
        mem_avail_mb = round(mem[1], 1)
        mem_used_pct = round((mem[0] - mem[1]) / mem[0] * 100.0, 1) if mem[0] > 0 else None

    # 3) 磁盘（/data 优先，回退根分区）
    disk_path = _pick_disk_path()
    try:
        usage = disk_usage(disk_path)
        disk_total_gb = round(usage.total / 2**30, 2)
        disk_free_gb = round(usage.free / 2**30, 2)
        disk_used_pct = round(usage.used / usage.total * 100.0, 1) if usage.total > 0 else None
    except OSError:
        warnings.append(f"无法读取磁盘用量：{disk_path}")
        disk_total_gb = disk_free_gb = disk_used_pct = None

    # 4) 阈值判定：critical 优先于 warn，命中项写入 warnings
    checks: list[tuple[bool, bool, str]] = []
    if mem_used_pct is not None:
        checks.append((
            mem_used_pct >= CRIT_MEM_USED_PCT,
            mem_used_pct >= WARN_MEM_USED_PCT,
            f"内存已用 {mem_used_pct:.0f}%",
        ))
    if mem_avail_mb is not None:
        checks.append((
            mem_avail_mb <= CRIT_MEM_AVAIL_MB,
            mem_avail_mb <= WARN_MEM_AVAIL_MB,
            f"可用内存 {mem_avail_mb:.0f} MiB",
        ))
    if disk_used_pct is not None:
        checks.append((
            disk_used_pct >= CRIT_DISK_USED_PCT,
            disk_used_pct >= WARN_DISK_USED_PCT,
            f"磁盘已用 {disk_used_pct:.0f}%",
        ))
    if disk_free_gb is not None:
        checks.append((
            disk_free_gb <= CRIT_DISK_FREE_GB,
            disk_free_gb <= WARN_DISK_FREE_GB,
            f"磁盘剩余 {disk_free_gb:.1f} GiB",
        ))
    if load_ratio is not None:
        checks.append((
            load_ratio >= CRIT_LOAD_RATIO,
            load_ratio >= WARN_LOAD_RATIO,
            f"负载比 {load_ratio:.2f}",
        ))

    status = "ok"
    for is_critical, is_warn, label in checks:
        if is_critical:
            warnings.append(f"{label}，已达危急阈值")
            status = "critical"
        elif is_warn and status != "critical":
            warnings.append(f"{label}，超过预警阈值")
            if status == "ok":
                status = "warn"

    return {
        "ts": now,
        "cpu_count": cpu_count,
        "load_1m": load_1m,
        "load_5m": load_5m,
        "load_15m": load_15m,
        "load_ratio": load_ratio,
        "mem_total_mb": mem_total_mb,
        "mem_avail_mb": mem_avail_mb,
        "mem_used_pct": mem_used_pct,
        "disk_path": disk_path,
        "disk_total_gb": disk_total_gb,
        "disk_free_gb": disk_free_gb,
        "disk_used_pct": disk_used_pct,
        "status": status,
        "warnings": warnings,
    }


def get_host_metrics(cache_ttl: float = 5.0, force: bool = False) -> dict:
    """获取宿主机指标（带短 TTL 缓存）。

    Args:
        cache_ttl: 缓存有效期（秒），<=0 时每次都重新采样。
        force: 为 True 时跳过缓存强制重新采样并刷新缓存。

    Returns:
        含 ts/cpu_count/load_*/load_ratio/mem_*/disk_*/status/warnings 的指标字典。
    """
    global _METRICS_CACHE, _METRICS_CACHE_TS
    now = time.time()
    with _METRICS_CACHE_LOCK:
        if (
            not force
            and _METRICS_CACHE is not None
            and (now - _METRICS_CACHE_TS) < max(0.0, float(cache_ttl))
        ):
            # 返回深拷贝，避免调用方修改污染缓存
            return copy.deepcopy(_METRICS_CACHE)
        metrics = _collect_metrics()
        _METRICS_CACHE = metrics
        _METRICS_CACHE_TS = now
        return copy.deepcopy(metrics)


def build_agent_load_notice(metrics: dict | None = None) -> str:
    """构造注入子代理提示词的一行宿主机负载提示。

    status 为 'ok' 时返回空字符串（零 token 开销）；
    warn/critical 时返回一行极短中文提示，提醒控制并发与内存用量。
    """
    data = metrics if isinstance(metrics, dict) else None
    if data is None:
        data = get_host_metrics()
    status = str(data.get("status") or "ok")
    if status == "ok":
        return ""

    fragments: list[str] = []
    mem_used = data.get("mem_used_pct")
    mem_avail = data.get("mem_avail_mb")
    if mem_used is not None:
        text = f"内存已用 {float(mem_used):.0f}%"
        if mem_avail is not None:
            text += f"（剩余 {float(mem_avail) / 1024.0:.1f} GiB）"
        fragments.append(text)
    disk_used = data.get("disk_used_pct")
    disk_free = data.get("disk_free_gb")
    if disk_used is not None:
        text = f"磁盘已用 {float(disk_used):.0f}%"
        if disk_free is not None:
            text += f"（剩余 {float(disk_free):.1f} GiB）"
        fragments.append(text)
    load_ratio = data.get("load_ratio")
    if load_ratio is not None:
        fragments.append(f"负载比 {float(load_ratio):.2f}")

    detail = "、".join(fragments) or "宿主机资源紧张"
    if status == "critical":
        return f"[宿主机资源提示] 当前{detail}，请立即降低并发与构建/测试规模，避免大内存操作。"
    return f"[宿主机资源提示] 当前{detail}，请控制并发构建/测试规模，避免大内存操作。"
